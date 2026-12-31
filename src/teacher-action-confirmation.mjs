import { createHash, randomUUID } from 'node:crypto';
import { isClassTeacher } from './accounts.mjs';
import { ToolError } from './tools/dispatch.mjs';
import { getEffectiveJudgment, MAX_CAUSE_LENGTH } from './grading.mjs';

const ACTIONS = Object.freeze({
  'homework_build.delete_draft': { tool: 'homework_build', action: 'delete_draft', param: 'draftId' },
  'homework_assign.close': { tool: 'homework_assign', action: 'close', param: 'assignmentId' },
  'homework_check.correct': { tool:'homework_check', action:'correct', param:'answerId' },
  'homework_check.manual_judge': { tool:'homework_check', action:'manual_judge', param:'answerId' },
});
const fail = (code, message) => { throw new ToolError(code, message); };
const validId = x => typeof x === 'string' && x.length > 0 && x.length <= 128;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function requireScope(db, teacherId, classId, conversationId) {
  if (![teacherId, classId, conversationId].every(validId)) fail('invalid_params', '教师、班级和会话必须明确');
  const teacher = db.prepare("SELECT id FROM users WHERE id=? AND role='teacher'").get(teacherId);
  const conv = db.prepare('SELECT teacher_id,class_id FROM conversations WHERE id=?').get(conversationId);
  if (!teacher || !conv || conv.teacher_id !== teacherId ||
      (conv.class_id !== null && conv.class_id !== classId) || !isClassTeacher(db,classId,teacherId))
    fail('forbidden', '教师、班级与会话归属不一致');
}

function normalizeParams(action,targetId,params) {
  if(action!=='homework_check.correct' && action!=='homework_check.manual_judge'){
    if(params!==undefined && (!params || typeof params!=='object'||Array.isArray(params)||Object.keys(params).length))
      fail('invalid_params','此操作不接受额外参数');
    return {};
  }
  const reasonKey=action==='homework_check.correct'?'reason':'cause';
  if(!params||typeof params!=='object'||Array.isArray(params)||
      Object.keys(params).some(k=>!['answerId','verdict','expectedJudgmentId',reasonKey].includes(k))||
      (params.answerId!==undefined&&params.answerId!==targetId)||
      !['correct','wrong','partial','unjudgeable'].includes(params.verdict)||
      !Object.hasOwn(params,'expectedJudgmentId')||
      (params.expectedJudgmentId!==null&&!validId(params.expectedJudgmentId)))
    fail('invalid_params','教师判定目标、结论或现有判定ID无效');
  const reason=params[reasonKey]??'';
  if(typeof reason!=='string'||reason.length>MAX_CAUSE_LENGTH||(params.verdict!=='correct'&&!reason.trim()))
    fail('invalid_params','教师判定原因无效');
  return {answerId:targetId,verdict:params.verdict,expectedJudgmentId:params.expectedJudgmentId,[reasonKey]:reason};
}

function targetSnapshot(db, { teacherId,classId,action,targetId,params }) {
  const classroom = db.prepare('SELECT name FROM classes WHERE id=? AND teacher_id=?').get(classId,teacherId);
  const base = { action,targetId,classId,className:classroom.name };
  if (action === 'homework_build.delete_draft') {
    const draft = db.prepare('SELECT * FROM drafts WHERE id=? AND teacher_id=? AND class_id=?').get(targetId,teacherId,classId);
    if (!draft) fail('forbidden','草稿不属于当前教师班级或已不存在');
    if (draft.status !== 'draft') fail('invalid_state','只能删除尚未发布的草稿');
    const items = db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(targetId);
    const revisions = db.prepare('SELECT revision FROM draft_revisions WHERE draft_id=? ORDER BY revision').all(targetId);
    const binding = db.prepare('SELECT value FROM settings WHERE key=?').get('personal-draft:'+targetId) ?? null;
    return {
      fingerprint:hash({base,draft,items,revisions,binding}),
      snapshot:{...base,title:draft.title,status:draft.status,revision:draft.revision,updatedAt:draft.updated_at,
        itemCount:items.length,revisionCount:revisions.length},
    };
  }
  if (action === 'homework_assign.close') {
    const assignment = db.prepare('SELECT * FROM assignments WHERE id=? AND teacher_id=? AND class_id=?').get(targetId,teacherId,classId);
    if (!assignment) fail('forbidden','作业不属于当前教师班级或已不存在');
    if (assignment.status !== 'published') fail('invalid_state','该作业已截止首次提交');
    const recipients = db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id=? ORDER BY student_id').all(targetId);
    const submitted = db.prepare("SELECT DISTINCT student_id FROM submissions WHERE assignment_id=? AND kind='initial' ORDER BY student_id").all(targetId);
    const submittedIds = new Set(submitted.map(row=>row.student_id));
    const submittedCount = recipients.filter(row=>submittedIds.has(row.student_id)).length;
    return {
      fingerprint:hash({base,assignment,recipients,submitted}),
      snapshot:{...base,title:assignment.title,status:assignment.status,revision:null,dueAt:assignment.due_at??null,
        recipientCount:recipients.length,submittedCount,pendingCount:recipients.length-submittedCount,
        revisionOpen:!!assignment.revision_open},
    };
  }
  if(action==='homework_check.correct'||action==='homework_check.manual_judge'){
    const row=db.prepare('SELECT an.*,s.student_id,s.assignment_id,a.title AS assignment_title,a.class_id,a.teacher_id,ai.prompt,u.display_name FROM answers an JOIN submissions s ON s.id=an.submission_id JOIN assignments a ON a.id=s.assignment_id JOIN assignment_items ai ON ai.id=an.assignment_item_id AND ai.assignment_id=a.id JOIN users u ON u.id=s.student_id WHERE an.id=? AND a.teacher_id=? AND a.class_id=?')
      .get(targetId,teacherId,classId);
    if(!row)fail('forbidden','作答不属于当前教师班级');
    if(!row.text.trim())fail('invalid_params','空白作答无须判定');
    const current=getEffectiveJudgment(db,targetId);
    if((current?.id??null)!==params.expectedJudgmentId)fail('stale_confirmation','当前判定已变化，请重新阅读作答');
    if((action==='homework_check.manual_judge'&&current)||(action==='homework_check.correct'&&!current))
      fail('invalid_state','首次判定与改判不可混用');
    return {
      fingerprint:hash({base,row,current,params}),
      snapshot:{...base,title:row.assignment_title,status:'judgment',revision:null,answerId:targetId,
        studentName:row.display_name,answerText:row.text,prompt:row.prompt,
        currentVerdict:current?.verdict??null,currentCause:current?.cause??null,
        proposedVerdict:params.verdict,expectedJudgmentId:params.expectedJudgmentId,
        ...(action==='homework_check.correct'?{reason:params.reason}:{cause:params.cause})},
    };
  }
  fail('invalid_params','未知教师确认操作');
}

// Keep short-lived capabilities in memory as with publication previews. A restart
// invalidates pending confirmations. The confirmation entry point MUST only be
// reachable from a real, authenticated teacher action, never from model tools.
// Same-process dispatch is synchronous; do not insert an await between check and write.
export function createTeacherActionTickets({ now=Date.now, ttl=300000, max=1024 }={}) {
  if (!Number.isSafeInteger(ttl) || ttl<1 || !Number.isSafeInteger(max) || max<1)
    throw new TypeError('Invalid teacher action ticket limits');
  const tickets = new Map();
  const trim = at => { for (const [token,ticket] of tickets) if (ticket.expiresAt <= at) tickets.delete(token); };
  const tuple = row => JSON.stringify([row.teacherId,row.classId,row.conversationId,row.action,row.targetId]);
  function authorize(db,{actor,classId,conversationId,token}) {
    if (actor?.role !== 'teacher' || !validId(token)) fail('forbidden','必须由登录教师确认');
    requireScope(db,actor.id,classId,conversationId);
    trim(now());
    const ticket = tickets.get(token);
    if (!ticket || ticket.teacherId!==actor.id || ticket.classId!==classId ||
        ticket.conversationId!==conversationId) fail('invalid_confirmation','确认已过期、失效或不属于当前会话');
    return ticket;
  }
  return {
    issue(db,{teacherId,classId,conversationId,action,targetId,params}) {
      if (!Object.hasOwn(ACTIONS,action) || !validId(targetId)) fail('invalid_params','请指定合法操作和真实目标');
      requireScope(db,teacherId,classId,conversationId);
      const binding = {teacherId,classId,conversationId,action,targetId,params:normalizeParams(action,targetId,params)};
      const checked = targetSnapshot(db,binding);
      const at=now();
      trim(at);
      // New preview supersedes the old unconfirmed preview of the same exact target.
      for (const [token,ticket] of tickets) {
        if (ticket.state==='pending' && tuple(ticket)===tuple(binding)) tickets.delete(token);
      }
      while (tickets.size >= max) tickets.delete(tickets.keys().next().value);
      const token=randomUUID(), expiresAt=at+ttl;
      tickets.set(token,{...binding,fingerprint:checked.fingerprint,expiresAt,state:'pending'});
      return {token,expiresAt,snapshot:checked.snapshot};
    },
    cancel(db,args) {
      const ticket=authorize(db,args);
      if(ticket.state!=='pending') return false;
      tickets.delete(args.token);
      return true;
    },
    confirm(db,args) {
      const {actor,classId,dispatcher}=args;
      const ticket=authorize(db,args);
      if(ticket.state==='done') return {...ticket.result,alreadyExecuted:true};
      if(ticket.state!=='pending') fail('invalid_confirmation','该确认已使用，请重新预览');
      // Consume BEFORE checking or executing. A stale target or error needs a new
      // teacher confirmation, not a model-triggered retry.
      ticket.state='consumed';
      const checked=targetSnapshot(db,ticket);
      if(checked.fingerprint!==ticket.fingerprint) fail('stale_confirmation','目标状态或数据已改变，请重新确认');
      if(typeof dispatcher?.dispatch!=='function') fail('invalid_state','教师操作服务不可用');
      const def=ACTIONS[ticket.action];
      const result=dispatcher.dispatch(actor,def.tool,def.action,{...ticket.params,[def.param]:ticket.targetId},{classId});
      ticket.result={...result,action:ticket.action,targetId:ticket.targetId};
      ticket.state='done';
      return {...ticket.result,alreadyExecuted:false};
    },
  };
}