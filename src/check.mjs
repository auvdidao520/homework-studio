// /check 检查批改（I-11）：review_summary / submissions / student_detail /
// correct / learning。讲评口径 = 每人最近一次提交；学情口径 = 首次正式
// 作答（见 learning.mjs），两种粒度不混用。
import { ToolError } from './tools/dispatch.mjs';
import { assignmentExpired } from './assign.mjs';
import { getEffectiveJudgment, applyTeacherCorrection } from './grading.mjs';
import { learningForClass, learningForStudent } from './learning.mjs';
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
export function latestSubmissionByStudent(db, assignmentId) {
  const rows = db.prepare(
    'SELECT * FROM submissions WHERE assignment_id = ? ORDER BY received_at DESC, rowid DESC',
  ).all(assignmentId);
  const map = new Map();
  for (const r of rows) if (!map.has(r.student_id)) map.set(r.student_id, r);
  return map;
}

// Load the current submission's answers and effective judgments once for all
// students. Teacher judgments always win; otherwise latest non-superseded auto.
export function latestEvidenceBySubmission(db,assignmentId) {
  const rows=db.prepare(`
    WITH latest AS (
      SELECT id,ROW_NUMBER() OVER(PARTITION BY student_id ORDER BY received_at DESC,rowid DESC) AS rn
      FROM submissions WHERE assignment_id=?
    )
    SELECT an.id,an.submission_id,an.assignment_item_id,an.text,
           j.id AS judgment_id,j.verdict,j.cause,
           CASE WHEN j.verdict='unjudgeable' THEN EXISTS(
             SELECT 1 FROM corrections c WHERE c.answer_id=an.id
           ) ELSE 0 END AS corrected
    FROM latest l JOIN answers an ON an.submission_id=l.id
    LEFT JOIN judgments j ON j.id=(
      SELECT je.id FROM judgments je WHERE je.answer_id=an.id AND
      (je.source='teacher' OR (je.source='auto' AND je.superseded=0))
      ORDER BY (je.source='teacher') DESC,je.created_at DESC,je.rowid DESC LIMIT 1
    )
    WHERE l.rn=1
  `).all(assignmentId);
  const bySubmission=new Map();
  for(const answer of rows){
    if(!bySubmission.has(answer.submission_id))bySubmission.set(answer.submission_id,new Map());
    bySubmission.get(answer.submission_id).set(answer.assignment_item_id,{
      answer,judgment:answer.judgment_id?{verdict:answer.verdict,cause:answer.cause}:null,
      corrected:!!answer.corrected
    });
  }
  return bySubmission;
}

function reviewSummary(ctx, { assignmentId } = {}) {
  const db = ctx.db;
  const a = resolveAssignment(ctx, assignmentId);
  const recipients = db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id = ?').all(a.id);
  const latest = latestSubmissionByStudent(db, a.id);
  const evidenceBySubmission=latestEvidenceBySubmission(db,a.id);
  const items = db.prepare('SELECT * FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(a.id);

  const itemSummaries = items.map((item) => {
    const answers = [];
    for (const sub of latest.values()) {
      const evidence=evidenceBySubmission.get(sub.id)?.get(item.id);
      if(evidence)answers.push({studentId:sub.student_id,...evidence});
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
      const evidence=evidenceBySubmission.get(sub.id)?.get(item.id);
      if(evidence?.judgment?.verdict==='unjudgeable'&&!evidence.corrected){
        priority.push({answerId:evidence.answer.id,itemId:item.id,studentId:sub.student_id,text:evidence.answer.text});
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
  const submissionRows=db.prepare('SELECT id,student_id,kind,received_at FROM submissions WHERE assignment_id=? ORDER BY received_at,rowid').all(a.id);
  const byStudent=new Map();
  for(const sub of submissionRows){
    if(!byStudent.has(sub.student_id))byStudent.set(sub.student_id,[]);
    byStudent.get(sub.student_id).push(sub);
  }
  const evidenceBySubmission=latestEvidenceBySubmission(db,a.id);
  return {
    assignmentId:a.id,
    students:recipients.map(r=>{
      const subs=byStudent.get(r.student_id)??[];
      const initial=subs.find(s=>s.kind==='initial');
      const latest=subs.at(-1);
      const answers=evidenceBySubmission.get(latest?.id)?.values()??[];
      let pendingCount=0,reviewCount=0,judgedCount=0;
      for(const evidence of answers){
        if(!evidence.answer.text.trim())continue;
        const judgment=evidence.judgment;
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
        judgment: j ? { id:j.id, verdict: j.verdict, cause: j.cause, source: j.source, evidenceQuote: j.evidence_quote } : null,
        corrections: corrections.map((c) => ({ verdict: c.verdict, reason: c.reason, at: c.created_at })),
      };
    }).filter(Boolean);
    return { itemId: item.id, ordinal:item.ordinal,paperOrdinal:index+1,prompt: item.prompt, referenceAnswer:item.reference_answer??'', variantKey: item.variant_key,currentRound:rounds.find(r=>r.submissionId===subs.at(-1)?.id)??null, rounds };
  });
  return { assignmentId: a.id, studentId, variantKey: rec.variant_key, items: detailItems };
}

function correct(ctx, { answerId, verdict, reason = '',expectedJudgmentId }) {
  return applyTeacherCorrection(ctx.db, { teacherId: ctx.actor.id,classId:ctx.classId, answerId, verdict, reason,expectedJudgmentId });
}

function learning(ctx, { studentId, goalId } = {}) {
  const db = ctx.db;
  if (!ctx.classId || !isClassTeacher(db, ctx.classId, ctx.actor.id)) {
    throw new ToolError('invalid_params', '学情查询须给出本人班级范围');
  }
  const scope={goalId,teacherId:ctx.actor.id,classId:ctx.classId};
  if (studentId) {
    const teaches=db.prepare('SELECT 1 FROM class_members WHERE class_id=? AND user_id=?').get(ctx.classId,studentId);
    if(!teaches)throw new ToolError('forbidden','该学生不属于当前班级');
    return {studentId,goals:learningForStudent(db,studentId,scope)};
  }
  return {
    classId:ctx.classId,
    students:learningForClass(db,scope),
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
