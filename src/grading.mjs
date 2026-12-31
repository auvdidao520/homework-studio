// 批改管线（I-10）：fetch_pending 取待批（附冻结判据），record_judgment
// 回写自动判断——工具内做证据校验：引文须与原答逐字匹配、结论枚举、
// 错因说明长度受限。校验不过则该题进「暂无法判断」，伪造判断不落库。
// 教师改判优先：已有教师更正的作答，迟到的自动判断不得覆盖。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import { notify } from './notifications.mjs';

const now = () => new Date().toISOString();
export const AUTO_VERDICTS = ['correct', 'wrong', 'partial'];
export const MAX_CAUSE_LENGTH = 200;

export function getEffectiveJudgment(db, answerId) {
  const teacher = db.prepare(
    "SELECT * FROM judgments WHERE answer_id = ? AND source = 'teacher' ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(answerId);
  if (teacher) return teacher;
  return db.prepare(
    "SELECT * FROM judgments WHERE answer_id = ? AND source = 'auto' AND superseded = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(answerId) ?? null;
}

function fetchPending(ctx, { limit = 20, assignmentId, studentId } = {}) {
  const db = ctx.db;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new ToolError('invalid_params','待批数量须为1至100的整数');
  db.exec('BEGIN IMMEDIATE');
  try {
  if(assignmentId!==undefined&&!db.prepare('SELECT 1 FROM assignments a JOIN classes c ON c.id=a.class_id AND c.teacher_id=a.teacher_id WHERE a.id=? AND a.teacher_id=? AND (? IS NULL OR a.class_id=?)').get(assignmentId,ctx.actor.id,ctx.classId??null,ctx.classId??null))throw new ToolError('forbidden','作业不在当前班级');
  const rows = db.prepare(
    `SELECT t.id AS task_id, t.answer_id, t.attempts, an.text AS answer_text,
            ai.prompt, ai.item_type, ai.reference_answer, ai.difficulty, ai.exam_method, a.id AS assignment_id, a.title AS assignment_title,
            cv.content AS criteria_content, cv.version AS criteria_version
     FROM ai_tasks t
     JOIN answers an ON an.id = t.answer_id
     JOIN submissions s ON s.id = an.submission_id
     JOIN assignments a ON a.id = s.assignment_id
     JOIN classes c ON c.id=a.class_id AND c.teacher_id=a.teacher_id
     JOIN assignment_recipients ar ON ar.assignment_id=a.id AND ar.student_id=s.student_id
     JOIN assignment_items ai ON ai.id = an.assignment_item_id AND ai.assignment_id=a.id AND (ai.variant_key='base' OR ai.variant_key=ar.variant_key)
     LEFT JOIN criteria_versions cv ON cv.id = a.criteria_version_id
     WHERE t.status = 'pending' AND a.teacher_id = ? AND (? IS NULL OR a.class_id=?)
       AND (? IS NULL OR a.id=?) AND (? IS NULL OR s.student_id=?)
     ORDER BY t.created_at,t.id LIMIT ?`,
  ).all(ctx.actor.id,ctx.classId??null,ctx.classId??null,assignmentId??null,assignmentId??null,studentId??null,studentId??null,limit);
  const claim = db.prepare(
    "UPDATE ai_tasks SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status='pending' AND attempts=?",
  );
    const claimed=rows.filter(r=>claim.run(now(),r.task_id,r.attempts).changes===1);
    const result={tasks:claimed.map((r) => ({
      taskId: r.task_id, claimAttempt:r.attempts+1, answerId: r.answer_id, assignmentId: r.assignment_id,
      assignmentTitle: r.assignment_title, prompt: r.prompt, itemType: r.item_type,difficulty:r.difficulty,examMethod:r.exam_method,referenceAnswer:r.reference_answer??'',
      answerText: r.answer_text,
      criteria: r.criteria_content ? { version: r.criteria_version, content: JSON.parse(r.criteria_content) } : null,
    }))};
    db.exec('COMMIT');return result;
  }catch(e){db.exec('ROLLBACK');throw e;}
}

function finishTask(db, answerId, error = null) {
  db.prepare('UPDATE ai_tasks SET status = ?, last_error = ?, updated_at = ? WHERE answer_id = ?')
    .run(error ? 'failed' : 'done', error, now(), answerId);
}

// 站内通知（I-36）：一份作答有了判断结果（自动判断落库、暂无法判断、
// 教师手判都算批改完成），通知作答的学生本人；不落库的迟到判断不发。
function paperOrdinal(db,answer,assignment) {
  return db.prepare(`SELECT COUNT(*) AS ordinal FROM assignment_items ai
    JOIN assignment_recipients ar ON ar.assignment_id=ai.assignment_id AND ar.student_id=?
    JOIN assignment_items target ON target.id=? AND target.assignment_id=ai.assignment_id
    WHERE ai.assignment_id=? AND (ai.variant_key='base' OR ai.variant_key=ar.variant_key) AND ai.ordinal<=target.ordinal`)
    .get(answer.student_id,answer.assignment_item_id,assignment.id)?.ordinal||null;
}
function notifyJudgmentDone(db, answer, assignment) {
  const ordinal=paperOrdinal(db,answer,assignment);
  notify(db, answer.student_id, {
    type: 'judgment_done',
    title: `批改完成：${assignment.title}`,
    body: ordinal ? `第 ${ordinal} 题已有批改结果，去看看反馈` : '已有批改结果，去看看反馈',
    assignmentId: assignment.id,
  });
}

// 站内通知（I-40）：教师改判落库后通知作答学生本人。与 judgment_done
// 同口径：通知只是指针，改判理由（cause）是学生端反馈里看的内容，
// 不抄进通知正文。
function notifyCorrection(db, answer, assignment) {
  const ordinal=paperOrdinal(db,answer,assignment);
  notify(db, answer.student_id, {
    type: 'judgment_corrected',
    title: `教师改判：${assignment.title}`,
    body: ordinal ? `第 ${ordinal} 题已被教师改判，去看看最新反馈` : '有一道题已被教师改判，去看看最新反馈',
    assignmentId: assignment.id,
  });
}

function insertTeacherJudgment(db, { answerId, verdict, cause, criteriaVersionId }) {
  const jid = randomUUID();
  db.prepare(
    `INSERT INTO judgments (id, answer_id, source, verdict, cause, evidence_quote, criteria_version_id, created_at)
     VALUES (?, ?, 'teacher', ?, ?, '', ?, ?)`,
  ).run(jid, answerId, verdict, cause, criteriaVersionId, now());
  return jid;
}

// 教师手判（I-27）：尚无判断的作答的首次判断。不写更正链——
// 更正链只记录对已有判断的改判；手判后迟到的自动判断不得落库。
// CAS is optional for older trusted callers. When present, it must compare
// against the actual current effective judgment inside the write transaction.
function verifyExpectedJudgment(expectedJudgmentId,prev){
  if(expectedJudgmentId===undefined)return;
  if(expectedJudgmentId!==null&&(typeof expectedJudgmentId!=='string'||!expectedJudgmentId.length||expectedJudgmentId.length>128))
    throw new ToolError('invalid_params','expectedJudgmentId 必须为有效判据 ID 或 null');
  if(expectedJudgmentId!==(prev?.id??null))throw new ToolError('stale_judgment','判定已变化，请刷新并核对后重新提交');
}
function teacherJudgmentTarget(db,teacherId,classId,answerId){
  const answer=db.prepare(`SELECT an.*,s.assignment_id,s.student_id FROM answers an JOIN submissions s ON s.id=an.submission_id WHERE an.id=?`).get(answerId);
  if(!answer)throw new ToolError('not_found','作答不存在');
  const assignment=db.prepare(`SELECT a.* FROM assignments a JOIN classes c ON c.id=a.class_id AND c.teacher_id=a.teacher_id WHERE a.id=? AND a.teacher_id=?`).get(answer.assignment_id,teacherId);
  if(!assignment||(classId!=null&&classId!==assignment.class_id))throw new ToolError('forbidden','无权评判该班级作答');
  return {answer,assignment};
}
function judgmentView(db,answerId){
  const j=getEffectiveJudgment(db,answerId);
  return j?{id:j.id,verdict:j.verdict,cause:j.cause,source:j.source,evidenceQuote:j.evidence_quote}:null;
}
function validateTeacherJudgment(verdict,cause,answer){
  const problems=[];
  if(!['correct','wrong','partial','unjudgeable'].includes(verdict))problems.push('判定结论不在枚举内');
  if(typeof answer.text!=='string'||!answer.text.trim())problems.push('空白作答不进批改管线');
  if(typeof cause!=='string')problems.push('错因说明须为文字');
  else {if(verdict!=='correct'&&!cause.trim())problems.push('非 correct 结论须带错因说明');if(cause.length>MAX_CAUSE_LENGTH)problems.push(`错因说明超过 ${MAX_CAUSE_LENGTH} 字`);}
  if(problems.length)throw new ToolError('invalid_params',problems.join('；'));
}
function manualJudge(ctx,{answerId,verdict,cause='',expectedJudgmentId}){
  const db=ctx.db;
  db.exec('BEGIN IMMEDIATE');
  try{
    const {answer,assignment}=teacherJudgmentTarget(db,ctx.actor.id,ctx.classId,answerId);
    const prev=getEffectiveJudgment(db,answerId);
    verifyExpectedJudgment(expectedJudgmentId,prev);
    if(prev)throw new ToolError(expectedJudgmentId===undefined?'invalid_state':'stale_judgment','该作答已有判断，请用改判');
    validateTeacherJudgment(verdict,cause,answer);
    const jid=insertTeacherJudgment(db,{answerId,verdict,cause:String(cause),criteriaVersionId:assignment.criteria_version_id});
    finishTask(db,answerId);
    notifyJudgmentDone(db,answer,assignment);
    const judgment=judgmentView(db,answerId);
    db.exec('COMMIT');
    return {judgmentId:jid,verdict,judgment};
  }catch(e){db.exec('ROLLBACK');throw e;}
}

function recordJudgment(ctx, { answerId, verdict, evidenceQuote, cause = '', taskId, claimAttempt }) {
  const db = ctx.db;
  const strictClaim=taskId!==undefined||claimAttempt!==undefined;
  if(strictClaim&&(typeof taskId!=='string'||!taskId||!Number.isSafeInteger(claimAttempt)||claimAttempt<1))throw new ToolError('invalid_params','须提供真实 taskId 和 claimAttempt');
  db.exec('BEGIN IMMEDIATE');
  try{
  const {answer,assignment}=teacherJudgmentTarget(db,ctx.actor.id,ctx.classId,answerId);
  const task=db.prepare('SELECT * FROM ai_tasks WHERE answer_id=?').get(answerId);
  if(strictClaim&&(!task||task.id!==taskId||task.attempts!==claimAttempt))throw new ToolError('stale_judgment','批改领取已变化，请重新获取任务');

  // 教师改判优先：已有更正时，迟到的自动判断不落、不覆盖
  const corrected = db.prepare('SELECT id FROM corrections WHERE answer_id = ? LIMIT 1').get(answerId);
  if (corrected) {
    finishTask(db, answerId);
    db.exec('COMMIT');return { recorded: false, reason: 'teacher_corrected' };
  }
  // 教师手判优先（I-27）：已有教师首次判断时，迟到的自动判断同样不落库
  const teacherJudged = db.prepare(
    "SELECT id FROM judgments WHERE answer_id = ? AND source = 'teacher' LIMIT 1",
  ).get(answerId);
  if (teacherJudged) {
    finishTask(db, answerId);
    db.exec('COMMIT');return { recorded: false, reason: 'teacher_judged' };
  }

  if(!task)throw new ToolError('invalid_state','该作答没有待批任务');
  const current=getEffectiveJudgment(db,answerId);
  if(current||task.status==='done'){
    db.exec('COMMIT');
    return {recorded:!!current&&current.source==='auto'&&current.verdict===verdict&&current.evidence_quote===evidenceQuote&&current.cause===cause,reason:'already_recorded',...(current?{judgmentId:current.id}:{})};
  }
  // Older trusted local callers may submit synchronously without a separate fetch.
  // The claim still occurs atomically; autonomous callers must supply both claim fields.
  if(task.status==='pending'&&!strictClaim){
    if(db.prepare("UPDATE ai_tasks SET status='processing',attempts=attempts+1,updated_at=? WHERE id=? AND status='pending' AND attempts=?").run(now(),task.id,task.attempts).changes!==1)throw new ToolError('stale_judgment','批改任务领取已变化');
  }else if(task.status!=='processing')throw new ToolError('invalid_state','批改任务尚未领取或已失效');
  const problems = [];
  if (!AUTO_VERDICTS.includes(verdict)) problems.push(`结论 ${verdict} 不在枚举内`);
  if (!answer.text.trim()) problems.push('空白作答不进批改管线');
  if (typeof evidenceQuote!=='string'||!evidenceQuote.trim() || !answer.text.includes(evidenceQuote)) problems.push('引文与原答不逐字匹配');
  if(typeof cause!=='string')problems.push('错因说明须为文字');
  else {if (verdict !== 'correct' && !cause.trim()) problems.push('非 correct 结论须带错因说明');if (cause.length > MAX_CAUSE_LENGTH) problems.push(`错因说明超过 ${MAX_CAUSE_LENGTH} 字`);}

  if (problems.length) {
    // 校验不过：只落「暂无法判断」，声称的结论不落库
    const jid = randomUUID();
    db.prepare(
      `INSERT INTO judgments (id, answer_id, source, verdict, cause, evidence_quote, criteria_version_id, created_at)
       VALUES (?, ?, 'auto', 'unjudgeable', ?, '', ?, ?)`,
    ).run(jid, answerId, `证据校验未通过：${problems.join('；')}`, assignment.criteria_version_id, now());
    finishTask(db, answerId);
    notifyJudgmentDone(db, answer, assignment);
    db.exec('COMMIT');return { recorded: false, unjudgeable: true, judgmentId: jid, reason: problems.join('；') };
  }

  const jid = randomUUID();
  db.prepare(
    `INSERT INTO judgments (id, answer_id, source, verdict, cause, evidence_quote, criteria_version_id, created_at)
     VALUES (?, ?, 'auto', ?, ?, ?, ?, ?)`,
  ).run(jid, answerId, verdict, String(cause), evidenceQuote, assignment.criteria_version_id, now());
  finishTask(db, answerId);
  notifyJudgmentDone(db, answer, assignment);
  db.exec('COMMIT');return { recorded: true, judgmentId: jid };
  }catch(e){db.exec('ROLLBACK');throw e;}
}

export function failTask(db, answerId, error) {
  db.prepare("UPDATE ai_tasks SET status = 'failed', last_error = ?, updated_at = ? WHERE answer_id = ? AND status IN ('pending','processing')")
    .run(String(error), now(), answerId);
}

export function retryTask(db, answerId) {
  const t = db.prepare('SELECT * FROM ai_tasks WHERE answer_id = ?').get(answerId);
  if (!t) throw new ToolError('not_found', '批改任务不存在');
  if (t.status !== 'failed') throw new ToolError('invalid_state', '只有 failed 任务可重试');
  if(db.prepare("UPDATE ai_tasks SET status = 'pending', updated_at = ? WHERE answer_id = ? AND status='failed'").run(now(), answerId).changes!==1)throw new ToolError('invalid_state','任务已变化，请刷新后重试');
  return { answerId, status: 'pending' };
}

// 教师改判（I-11 的 correct 动作复用）：写更正链 + 教师判断，
// 此前的自动判断标记 superseded 但保留可查；落库后通知作答学生（I-40）。
export function applyTeacherCorrection(db,{teacherId,classId=null,answerId,verdict,reason='',expectedJudgmentId}){
  db.exec('BEGIN IMMEDIATE');
  try{
    const {answer,assignment}=teacherJudgmentTarget(db,teacherId,classId,answerId);
    const prev=getEffectiveJudgment(db,answerId);
    verifyExpectedJudgment(expectedJudgmentId,prev);
    validateTeacherJudgment(verdict,reason,answer);
    const t=now();
    db.prepare("UPDATE judgments SET superseded=1 WHERE answer_id=? AND source='auto'").run(answerId);
    const jid=insertTeacherJudgment(db,{answerId,verdict,cause:reason,criteriaVersionId:assignment.criteria_version_id});
    db.prepare('INSERT INTO corrections (id,answer_id,teacher_id,from_judgment_id,verdict,reason,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(),answerId,teacherId,prev?.id??null,verdict,reason,t);
    finishTask(db,answerId);
    notifyCorrection(db,answer,assignment);
    const judgment=judgmentView(db,answerId);
    db.exec('COMMIT');
    return {judgmentId:jid,correctedFrom:prev?.id??null,judgment};
  }catch(e){db.exec('ROLLBACK');throw e;}
}

export function gradingHandlers() {
  return {
    homework_check: {
      fetch_pending: fetchPending,
      record_judgment: recordJudgment,
      manual_judge: manualJudge,
    },
  };
}
