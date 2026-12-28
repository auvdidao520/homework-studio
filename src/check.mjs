// /check 检查批改（I-11）：review_summary / submissions / student_detail /
// correct / learning。讲评口径 = 每人最近一次提交；学情口径 = 首次正式
// 作答（见 learning.mjs），两种粒度不混用。
import { ToolError } from './tools/dispatch.mjs';
import { assignmentExpired } from './assign.mjs';
import { getEffectiveJudgment, applyTeacherCorrection } from './grading.mjs';
import { learningForStudent } from './learning.mjs';
import { isClassTeacher } from './accounts.mjs';

const normText = (s) => String(s).normalize('NFKC').replace(/\s+/g, '').trim();

function resolveAssignment(ctx, assignmentId) {
  const db = ctx.db;
  let a = null;
  if (assignmentId) {
    a = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
  } else if (ctx.classId) {
    a = db.prepare('SELECT * FROM assignments WHERE class_id = ? ORDER BY published_at DESC LIMIT 1').get(ctx.classId);
  } else {
    a = db.prepare('SELECT * FROM assignments WHERE teacher_id = ? ORDER BY published_at DESC LIMIT 1').get(ctx.actor.id);
  }
  if (!a) throw new ToolError('not_found', '作业不存在');
  if (a.teacher_id !== ctx.actor.id||!isClassTeacher(db,a.class_id,ctx.actor.id)||(ctx.classId&&ctx.classId!==a.class_id)) throw new ToolError('forbidden', '无权查看该班级作业');
  return a;
}

// 每名学生最近一次提交（讲评粒度）
function latestSubmissionByStudent(db, assignmentId) {
  const rows = db.prepare(
    'SELECT * FROM submissions WHERE assignment_id = ? ORDER BY received_at DESC, rowid DESC',
  ).all(assignmentId);
  const map = new Map();
  for (const r of rows) if (!map.has(r.student_id)) map.set(r.student_id, r);
  return map;
}

function reviewSummary(ctx, { assignmentId } = {}) {
  const db = ctx.db;
  const a = resolveAssignment(ctx, assignmentId);
  const recipients = db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id = ?').all(a.id);
  const latest = latestSubmissionByStudent(db, a.id);
  const items = db.prepare('SELECT * FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(a.id);

  const itemSummaries = items.map((item) => {
    const answers = [];
    for (const sub of latest.values()) {
      const ans = db.prepare('SELECT * FROM answers WHERE submission_id = ? AND assignment_item_id = ?')
        .get(sub.id, item.id);
      if (ans) answers.push({ studentId: sub.student_id, answer: ans, judgment: getEffectiveJudgment(db, ans.id) });
    }
    const blank = answers.filter((x) => !x.answer.text.trim()).length;
    const pending = answers.filter((x) => x.answer.text.trim() && !x.judgment).length;
    const unjudgeable = answers.filter((x) => x.judgment?.verdict === 'unjudgeable').length;
    // 错答分组：错因说明一致成组；无错因时按原答相同成组；至少 2 人
    const groups = new Map();
    for (const x of answers) {
      if (!x.judgment || !['wrong', 'partial'].includes(x.judgment.verdict)) continue;
      const key = x.judgment.cause?.trim() ? `cause:${x.judgment.cause.trim()}` : `text:${normText(x.answer.text)}`;
      if (!groups.has(key)) groups.set(key, { cause: x.judgment.cause?.trim() || null, answerText: x.answer.text, members: [] });
      groups.get(key).members.push(x);
    }
    const topGroups = [...groups.values()]
      .filter((g) => g.members.length >= 2)
      .sort((g1, g2) => g2.members.length - g1.members.length)
      .slice(0, 3)
      .map((g) => ({
        cause: g.cause, count: g.members.length,
        representatives: g.members.slice(0, 2).map((m) => ({
          studentId: m.studentId, answerId: m.answer.id, text: m.answer.text,
        })),
      }));
    return {
      itemId: item.id, ordinal: item.ordinal, prompt: item.prompt, goalId:item.goal_id,
      wrongCount:answers.filter(x=>x.judgment?.verdict==='wrong').length,
      partialCount:answers.filter(x=>x.judgment?.verdict==='partial').length,
      answeredCount: answers.length, blank, pending, unjudgeable, groups: topGroups,
    };
  });

  // 优先核对：暂无法判断且未被教师改判的作答，最多 5 条
  const priority = [];
  for (const item of items) {
    for (const sub of latest.values()) {
      const ans = db.prepare('SELECT * FROM answers WHERE submission_id = ? AND assignment_item_id = ?')
        .get(sub.id, item.id);
      if (!ans) continue;
      const j = getEffectiveJudgment(db, ans.id);
      const corrected = db.prepare('SELECT id FROM corrections WHERE answer_id = ? LIMIT 1').get(ans.id);
      if (j?.verdict === 'unjudgeable' && !corrected) {
        priority.push({ answerId: ans.id, itemId: item.id, studentId: sub.student_id, text: ans.text });
      }
      if (priority.length >= 5) break;
    }
    if (priority.length >= 5) break;
  }

  return {
    assignmentId: a.id, title: a.title, status: a.status, unit:a.unit,
    dueAt: a.due_at ?? null, expired: assignmentExpired(a),
    recipientCount: recipients.length, submittedCount: latest.size,
    items: itemSummaries, priorityReview: priority,
  };
}

function submissions(ctx, { assignmentId }) {
  const db = ctx.db;
  const a = resolveAssignment(ctx, assignmentId);
  const recipients = db.prepare(
    `SELECT r.student_id, r.variant_key, u.display_name FROM assignment_recipients r
     JOIN users u ON u.id = r.student_id WHERE r.assignment_id = ?`,
  ).all(a.id);
  return {
    assignmentId: a.id,
    students: recipients.map((r) => {
      const subs = db.prepare(
        'SELECT * FROM submissions WHERE assignment_id = ? AND student_id = ? ORDER BY received_at,rowid',
      ).all(a.id, r.student_id);
      const initial = subs.find((s) => s.kind === 'initial');
      const latest = subs.at(-1);
      const answers = latest ? db.prepare('SELECT id,text FROM answers WHERE submission_id=?').all(latest.id) : [];
      let pendingCount=0, reviewCount=0, judgedCount=0;
      for(const ans of answers) {
        if(!ans.text.trim()) continue;
        const judgment=getEffectiveJudgment(db,ans.id);
        if(!judgment) pendingCount++;
        else if(judgment.verdict==='unjudgeable') reviewCount++;
        else judgedCount++;
      }
      return {
        studentId: r.student_id, displayName: r.display_name, variantKey: r.variant_key,
        status: initial ? 'received' : 'not_submitted',
        rounds: subs.length, pendingCount, reviewCount, judgedCount,
        latestReceivedAt: subs.at(-1)?.received_at ?? null,
      };
    }),
  };
}

function studentDetail(ctx, { studentId, assignmentId }) {
  const db = ctx.db;
  const a = resolveAssignment(ctx, assignmentId);
  const rec = db.prepare(
    'SELECT * FROM assignment_recipients WHERE assignment_id = ? AND student_id = ?',
  ).get(a.id, studentId);
  if (!rec) throw new ToolError('not_found', '该学生不是这份作业的收件人');
  const subs = db.prepare(
    'SELECT * FROM submissions WHERE assignment_id = ? AND student_id = ? ORDER BY received_at,rowid',
  ).all(a.id, studentId);
  const items = db.prepare("SELECT * FROM assignment_items WHERE assignment_id=? AND (variant_key='base' OR variant_key=?) ORDER BY ordinal").all(a.id,rec.variant_key);
  const detailItems = items.map((item,index) => {
    const rounds = subs.map((sub) => {
      const ans = db.prepare('SELECT * FROM answers WHERE submission_id = ? AND assignment_item_id = ?')
        .get(sub.id, item.id);
      if (!ans) return null;
      const j = getEffectiveJudgment(db, ans.id);
      const corrections = db.prepare('SELECT * FROM corrections WHERE answer_id = ? ORDER BY created_at').all(ans.id);
      return {
        submissionId:sub.id, kind: sub.kind, receivedAt: sub.received_at, answerId: ans.id, text: ans.text,
        judgment: j ? { verdict: j.verdict, cause: j.cause, source: j.source, evidenceQuote: j.evidence_quote } : null,
        corrections: corrections.map((c) => ({ verdict: c.verdict, reason: c.reason, at: c.created_at })),
      };
    }).filter(Boolean);
    return { itemId: item.id, ordinal:item.ordinal,paperOrdinal:index+1,prompt: item.prompt, referenceAnswer:item.reference_answer??'', variantKey: item.variant_key,currentRound:rounds.find(r=>r.submissionId===subs.at(-1)?.id)??null, rounds };
  });
  return { assignmentId: a.id, studentId, variantKey: rec.variant_key, items: detailItems };
}

function correct(ctx, { answerId, verdict, reason = '' }) {
  return applyTeacherCorrection(ctx.db, { teacherId: ctx.actor.id, answerId, verdict, reason });
}

function learning(ctx, { studentId, goalId } = {}) {
  const db = ctx.db;
  if (studentId) {
    const teaches = db.prepare(
      `SELECT 1 FROM class_members m JOIN classes c ON c.id = m.class_id
       WHERE m.user_id = ? AND c.teacher_id = ? LIMIT 1`,
    ).get(studentId, ctx.actor.id);
    if (!teaches) throw new ToolError('forbidden', '无权查看该学生学情');
    return { studentId, goals: learningForStudent(db, studentId, { goalId }) };
  }
  if (!ctx.classId || !isClassTeacher(db, ctx.classId, ctx.actor.id)) {
    throw new ToolError('invalid_params', '全班学情须给出本人班级范围');
  }
  const students = db.prepare('SELECT user_id FROM class_members WHERE class_id = ?').all(ctx.classId);
  return {
    classId: ctx.classId,
    students: students.map((s) => ({ studentId: s.user_id, goals: learningForStudent(db, s.user_id, { goalId }) })),
  };
}

export function checkHandlers() {
  return {
    homework_check: {
      review_summary: reviewSummary,
      submissions,
      student_detail: studentDetail,
      correct,
      learning,
    },
  };
}
