// /assign 分发作业（I-09）：publish / status / close。
// publish 即冻结：题目快照与判据版本定格进作业记录，事后改题库/判据
// 不影响已发布作业；收件人逐人绑定分层变体与支持；同一草稿不可重复发布。
// 变体语义：variant_key='base' 的题为全员共有，其余变体的题只发给绑该
// 变体的收件人——学生的卷面 = base 题 + 自己变体的题。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import { isClassTeacher } from './accounts.mjs';
import { validateFrozenDraftItems } from './build.mjs';
import { notifyUsers } from './notifications.mjs';
import {publishableVariants} from './variants.mjs';
import {draftScopeIssue} from './criteria.mjs';
import {restrictDraftRoster} from './draft-recipient-scope.mjs';

const now = () => new Date().toISOString();

// 截止时间（I-29）：due_at 为空表示无截止；到时即过期。
export function assignmentExpired(a, nowMs = Date.now()) {
  return !!a?.due_at && Number.isFinite(Date.parse(a.due_at)) && Date.parse(a.due_at) <= nowMs;
}

export function parseDueAt(value) {
  if (value === undefined || value === null || value === '') return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new ToolError('invalid_params', '截止时间格式不正确');
  return new Date(ms).toISOString();
}

function loadOwnedAssignment({db,actor,classId}, assignmentId) {
  const a = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
  if (!a) throw new ToolError('not_found', '作业不存在');
  if (a.teacher_id !== actor.id || !isClassTeacher(db,a.class_id,actor.id) || (classId&&a.class_id!==classId)) throw new ToolError('forbidden', '无权操作该班作业');
  return a;
}

// One authoritative valid-student roster for preview and publish.
export function publicationRoster(db, classId) {
  return db.prepare("SELECT m.user_id,u.display_name,u.username FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND u.role='student' ORDER BY m.user_id").all(classId);
}

function publish(ctx, { draftId, recipients, dueAt }) {
  const db = ctx.db;
  const due = parseDueAt(dueAt);
  db.exec('BEGIN IMMEDIATE');
  try {
    const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
    if (!draft) throw new ToolError('not_found', '草稿不存在');
    if (draft.teacher_id !== ctx.actor.id || !isClassTeacher(db,draft.class_id,ctx.actor.id) || (ctx.classId&&draft.class_id!==ctx.classId)) throw new ToolError('forbidden', '无权发布他人草稿');
    if (draft.status !== 'draft') throw new ToolError('invalid_state', '该草稿已发布，不可重复发布');

    const items = db.prepare('SELECT * FROM draft_items WHERE draft_id = ? ORDER BY ordinal').all(draftId);
    if (!items.length) throw new ToolError('invalid_state', '草稿没有题目');
    const scopeIssue=draftScopeIssue(db,draft,items,ctx.actor.id);
    if(scopeIssue)throw new ToolError('invalid_params',scopeIssue);
    const variantKeys = [...new Set(items.map((i) => i.variant_key))];
    const quotas=JSON.parse(draft.quotas);
    const errors=validateFrozenDraftItems(items,quotas);
    if(errors.length) throw new ToolError('invalid_draft','草稿校验未通过：'+errors.join('；'));
    const validKeys=publishableVariants(items,quotas).map(x=>x.variant);
    if(!validKeys.length) throw new ToolError('invalid_state','没有满足冻结配额的完整卷面');
    const named=variantKeys.some(k=>k!=='base');
    const members=restrictDraftRoster(db,draft,publicationRoster(db,draft.class_id));
    const eligible=new Set(members.map(m=>m.user_id));
    if(!eligible.size) throw new ToolError('invalid_params','班级没有有效学生，不能发布空收件人作业');

    let targets;
    if(recipients!==undefined&&(!Array.isArray(recipients)||!recipients.length))
      throw new ToolError('invalid_params','显式收件人列表不得为空');
    if (recipients?.length) {
      const ids=new Set();
      for(const r of recipients) {
        if(!r||typeof r.studentId!=='string'||!r.studentId||ids.has(r.studentId))
          throw new ToolError('invalid_params','收件人无效或重复');
        ids.add(r.studentId);
      }
      if(named&&recipients.some(r=>typeof r?.variantKey!=='string'))
        throw new ToolError('invalid_params','有命名变体时必须显式指定每人的完整卷面');
      targets = recipients.map((r) => ({
        studentId: r.studentId,
        variantKey: r.variantKey ?? 'base',
        support: r.support ?? {},
      }));
    } else {
      if (variantKeys.length > 1) {
        throw new ToolError('invalid_params', '草稿有多个分层变体，发布时须显式给出每名收件人的变体');
      }
      targets = members.map((m) => ({ studentId: m.user_id, variantKey: variantKeys[0] ?? 'base', support: {} }));
    }
    for (const t of targets) {
      if (!eligible.has(t.studentId)) {
        throw new ToolError('invalid_params', `收件人 ${t.studentId} 不是该班成员`);
      }
      if (!validKeys.includes(t.variantKey)) {
        throw new ToolError('invalid_params', `变体 ${t.variantKey} 不在草稿中或不是满足冻结配额的完整卷面`);
      }
    }

    const assignment = { id: randomUUID() };
    const t = now();
    db.prepare(
      `INSERT INTO assignments (id, class_id, teacher_id, draft_id, title, unit, status, criteria_version_id, due_at, created_at, published_at)
       VALUES (?,?,?,?,?,?, 'published', ?, ?, ?, ?)`,
    ).run(assignment.id, draft.class_id, draft.teacher_id, draft.id, draft.title, draft.unit,
      draft.criteria_version_id, due, t, t);
    const insertItem = db.prepare(
      `INSERT INTO assignment_items (id, assignment_id, ordinal, variant_key, prompt, item_type, difficulty, exam_method, hint, reference_answer, goal_id, original_classification, final_classification)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const it of items) {
      insertItem.run(randomUUID(), assignment.id, it.ordinal, it.variant_key, it.prompt,
        it.item_type, it.difficulty, it.exam_method, it.hint ?? '', it.reference_answer ?? '', it.goal_id,
        it.original_classification, it.final_classification);
    }
    const insertRecipient = db.prepare(
      'INSERT INTO assignment_recipients (id, assignment_id, student_id, variant_key, support) VALUES (?,?,?,?,?)',
    );
    for (const target of targets) {
      insertRecipient.run(randomUUID(), assignment.id, target.studentId, target.variantKey,
        JSON.stringify(target.support));
    }
    db.prepare("UPDATE drafts SET status = 'published', updated_at = ? WHERE id = ?").run(t, draftId);
    // Frozen assignment, recipient rows, draft status and local notices form
    // one outcome: notification failure must not leave a published draft.
    notifyUsers(db, targets.map((x) => x.studentId), {
      type: 'assignment_published',
      title: `新作业：${draft.title}`,
      body: draft.unit ? `单元：${draft.unit}，去完成吧` : '老师发布了新作业，去完成吧',
      assignmentId: assignment.id,
    });
    db.exec('COMMIT');
    return { assignmentId: assignment.id, recipientCount: targets.length, itemCount: items.length, dueAt: due, frozenCriteriaVersionId: draft.criteria_version_id };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function status(ctx, { assignmentId }) {
  const db = ctx.db;
  const a = loadOwnedAssignment(ctx, assignmentId);
  const recipients = db.prepare(
    `SELECT r.student_id, r.variant_key, u.display_name FROM assignment_recipients r
     JOIN users u ON u.id = r.student_id WHERE r.assignment_id = ?`,
  ).all(assignmentId);
  const submitted = new Set(db.prepare(
    "SELECT DISTINCT student_id FROM submissions WHERE assignment_id = ? AND kind = 'initial'",
  ).all(assignmentId).map((r) => r.student_id));
  return {
    assignmentId, status: a.status, title: a.title, dueAt: a.due_at ?? null, expired: assignmentExpired(a),
    recipientCount: recipients.length,
    submittedCount: recipients.filter((r) => submitted.has(r.student_id)).length,
    pending: recipients.filter((r) => !submitted.has(r.student_id))
      .map((r) => ({ studentId: r.student_id, displayName: r.display_name, variantKey: r.variant_key })),
  };
}

function close(ctx, { assignmentId }) {
  const db = ctx.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    const assignment = loadOwnedAssignment(ctx, assignmentId);
    if (assignment.status === 'published') {
      const result = db.prepare("UPDATE assignments SET status = 'closed' WHERE id = ? AND status = 'published'").run(assignmentId);
      if (result.changes !== 1) throw new ToolError('invalid_state', '作业状态已变更');
    }
    db.exec('COMMIT');
    return { assignmentId, status: 'closed' };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function assignHandlers() {
  return { homework_assign: { publish, status, close } };
}
