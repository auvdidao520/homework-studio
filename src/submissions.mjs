// 收答（I-10）：学生提交先落库并回执，批改异步进行——模型不可用
// 不挡收答。空白题照常记录，但不进批改管线。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import { assignmentExpired } from './assign.mjs';
import { notify, notifyUsers } from './notifications.mjs';

const now = () => new Date().toISOString();

// 学生的卷面：base 题（全员共有）+ 自己变体的题
export function getStudentPaper(db, studentId, assignmentId) {
  const rec = db.prepare(
    'SELECT * FROM assignment_recipients WHERE assignment_id = ? AND student_id = ?',
  ).get(assignmentId, studentId);
  if (!rec) throw new ToolError('forbidden', '该作业未分发给此学生');
  const items = db.prepare(
    `SELECT * FROM assignment_items WHERE assignment_id = ?
     AND (variant_key = 'base' OR variant_key = ?) ORDER BY ordinal`,
  ).all(assignmentId, rec.variant_key);
  return { recipient: rec, items };
}

export function lookupSubmissionReceipt(db,studentId,assignmentId,requestKey){
  if(typeof requestKey!=='string'||!/^[-_A-Za-z0-9]{16,128}$/.test(requestKey))throw new ToolError('invalid_params','提交编号无效');
  getStudentPaper(db,studentId,assignmentId);
  const row=db.prepare('SELECT id,kind,received_at FROM submissions WHERE assignment_id=? AND student_id=? AND request_key=?').get(assignmentId,studentId,requestKey);
  if(!row)return null;
  const queuedCount=db.prepare("SELECT text FROM answers WHERE submission_id=?").all(row.id).filter(x=>x.text.trim()).length;
  return {submissionId:row.id,kind:row.kind,receivedAt:row.received_at,queuedCount,replayed:true};
}

export function submitAnswers(db, studentId, assignmentId, answersByItemId, { kind = 'initial', hintSeen = false, requestKey=null } = {}) {
  const assignment = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
  if (!assignment) throw new ToolError('not_found', '作业不存在');
  if (!['initial','revision'].includes(kind)||!answersByItemId||typeof answersByItemId!=='object'||Array.isArray(answersByItemId)||Object.values(answersByItemId).some(t=>typeof t!=='string'||t.length>20000))throw new ToolError('invalid_params','作答或提交类型无效');
  if(requestKey!==null&&(typeof requestKey!=='string'||!/^[-_A-Za-z0-9]{16,128}$/.test(requestKey)))throw new ToolError('invalid_params','提交编号无效');
  const { items }=getStudentPaper(db,studentId,assignmentId);
  const itemIds=new Set(items.map(i=>i.id));
  for(const id of Object.keys(answersByItemId))if(!itemIds.has(id))throw new ToolError('invalid_params','题目不在该学生的卷面上');
  const prior=requestKey?db.prepare('SELECT * FROM submissions WHERE assignment_id=? AND student_id=? AND request_key=?').get(assignmentId,studentId,requestKey):null;
  if(prior){
    const stored=db.prepare('SELECT assignment_item_id,text FROM answers WHERE submission_id=?').all(prior.id);
    if(prior.kind!==kind||!!prior.hint_seen!==!!hintSeen||stored.length!==Object.keys(answersByItemId).length||stored.some(x=>answersByItemId[x.assignment_item_id]!==x.text))throw new ToolError('invalid_params','该提交编号已经用于不同的作答，请刷新后确认记录');
    return {submissionId:prior.id,receivedAt:prior.received_at,queuedCount:stored.filter(x=>x.text.trim()).length,replayed:true};
  }
  const initial=db.prepare("SELECT id FROM submissions WHERE assignment_id=? AND student_id=? AND kind='initial' LIMIT 1").get(assignmentId,studentId);
  if(kind==='initial'&&initial)throw new ToolError('invalid_state','已有首次提交，请查看提交记录，教师开放后可订正');
  if(kind==='revision'&&!initial)throw new ToolError('invalid_state','必须先完成首次作答');
  if (kind === 'initial' && assignment.status !== 'published') {
    throw new ToolError('invalid_state', '作业已截止');
  }
  // 截止时间（I-29）：到期后不再接受首次提交；订正只看 revision_open，不在此拦。
  if (kind === 'initial' && assignmentExpired(assignment)) {
    throw new ToolError('invalid_state', '作业已过截止时间，不再接受首次提交');
  }
  if (kind === 'revision' && !assignment.revision_open) {
    throw new ToolError('invalid_state', '教师尚未开放订正');
  }
  const submission = { id: randomUUID(), receivedAt: now() };
  let queued = 0;
  db.exec('BEGIN');
  try {
    db.prepare(
      'INSERT INTO submissions (id, assignment_id, student_id, kind, hint_seen, received_at,request_key) VALUES (?,?,?,?,?,?,?)',
    ).run(submission.id, assignmentId, studentId, kind, hintSeen ? 1 : 0, submission.receivedAt,requestKey);
    const insertAnswer = db.prepare(
      'INSERT INTO answers (id, submission_id, assignment_item_id, text, created_at) VALUES (?,?,?,?,?)',
    );
    const insertTask = db.prepare(
      `INSERT INTO ai_tasks (id, answer_id, kind, status, created_at, updated_at)
       VALUES (?, ?, 'grade', 'pending', ?, ?)`,
    );
    for (const [itemId, text] of Object.entries(answersByItemId ?? {})) {
      if (!itemIds.has(itemId)) throw new ToolError('invalid_params', `题目 ${itemId} 不在该学生的卷面上`);
      const answerId = randomUUID();
      const t = now();
      insertAnswer.run(answerId, submission.id, itemId, String(text ?? ''), t);
      if (String(text ?? '').trim()) {
        insertTask.run(randomUUID(), answerId, t, t);
        queued += 1;
      }
    }
    // The receipt, grading tasks and persistent in-app notification commit together.
    const student = db.prepare('SELECT display_name FROM users WHERE id = ?').get(studentId);
    notify(db, assignment.teacher_id, {
      type:'submission_received',title:'新的提交：'+assignment.title,
      body:(student?.display_name??'学生')+(kind==='revision'?'提交了订正':'提交了作业'),assignmentId,
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { submissionId: submission.id, receivedAt: submission.receivedAt, queuedCount: queued };
}

export function setRevisionOpen(db, teacherId, assignmentId, open) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const a = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
    if (!a) throw new ToolError('not_found', '作业不存在');
    if (a.teacher_id !== teacherId) throw new ToolError('forbidden', '无权操作他人作业');
    const revisionOpen = !!open;
    if (!!a.revision_open !== revisionOpen) {
      db.prepare('UPDATE assignments SET revision_open = ? WHERE id = ?').run(revisionOpen ? 1 : 0, assignmentId);
      // Notify only a closed-to-open transition. State and notices commit
      // together, so repeated requests do not duplicate notifications.
      if (revisionOpen) {
        const recipients = db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id = ?').all(assignmentId);
        notifyUsers(db, recipients.map(r => r.student_id), {
          type: 'revision_open',
          title: '订正已开放：'+a.title,
          body: '老师开放了这份作业的订正，去看看要改的地方',
          assignmentId,
        });
      }
    }
    db.exec('COMMIT');
    return { assignmentId, revisionOpen };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
