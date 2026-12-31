// Natural-conversation adapter for the authenticated teaching bridge.
// Inputs are scoped to the service-owned job and real tool receipts, never model assertions.
import {ToolError} from './tools/dispatch.mjs';
import {isClassTeacher} from './accounts.mjs';
import {AUTO_VERDICTS,MAX_CAUSE_LENGTH,getEffectiveJudgment} from './grading.mjs';
const actions=new Set(['fetch_pending','record_judgment','manual_judge','correct']);
const bad=(code,message)=>{throw new ToolError(code,message)};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>object(x)&&Object.keys(x).every(k=>keys.includes(k));
const id=x=>typeof x==='string'&&x.length>0&&x.length<=128;
const optionalId=x=>x===undefined||id(x);
export const isGradingCall=call=>call?.tool==='homework_check'&&actions.has(call.action);
function requireJob(db,actor,classId,jobId,call){
  if(!actor||actor.role!=='teacher'||!id(classId)||!isClassTeacher(db,classId,actor.id))bad('forbidden','无权批改该班级');
  if(!id(jobId)||!db.prepare("SELECT 1 FROM vika_jobs j JOIN messages m ON m.id=j.id AND m.role='user' JOIN conversations c ON c.id=m.conversation_id WHERE j.id=? AND c.teacher_id=? AND (c.class_id IS NULL OR c.class_id=?) AND j.reply IS NULL AND j.lease_until>0 AND j.local_stop_at IS NULL").get(jobId,actor.id,classId))
    bad('forbidden','当前批改任务未获有效教师会话授权');
  if(!isGradingCall(call)||!exact(call,['type','version','tool','action','params'])||call.type!=='homework.tool_call'||call.version!==1||!object(call.params))
    bad('invalid_params','批改工具协议无效');
}
function completedReceipts(db,jobId,classId,action){
  return db.prepare("SELECT result_id,result_json FROM vika_tool_steps WHERE job_id=? AND status='done' ORDER BY ordinal DESC").all(jobId).flatMap(row=>{
    let r;try{r=JSON.parse(row.result_json);}catch{return [];}
    return r?.requestId===jobId&&r.resultId===row.result_id&&r.ok===true&&r.classId===classId&&r.tool==='homework_check'&&r.action===action?[r.result]:[];
  });
}
function actualAnswer(db,actor,classId,answerId){
  const a=db.prepare(`SELECT an.id,an.text,s.student_id AS studentId,a.id AS assignmentId,a.title AS assignmentTitle,
        ai.id AS itemId,ai.ordinal,u.display_name AS displayName
      FROM answers an JOIN submissions s ON s.id=an.submission_id
      JOIN assignments a ON a.id=s.assignment_id
      JOIN assignment_recipients ar ON ar.assignment_id=a.id AND ar.student_id=s.student_id
      JOIN assignment_items ai ON ai.id=an.assignment_item_id AND ai.assignment_id=a.id AND (ai.variant_key='base' OR ai.variant_key=ar.variant_key)
      JOIN users u ON u.id=s.student_id AND u.role='student'
      WHERE an.id=? AND a.teacher_id=? AND a.class_id=?`).get(answerId,actor.id,classId);
  if(!a)bad('forbidden','作答不在当前授权班级或本人真实卷面');
  return a;
}
function validateTeacherParams(p,action){
  const field=action==='correct'?'reason':'cause';
  if(!exact(p,['answerId','verdict',field,'expectedJudgmentId'])||!id(p.answerId)||!Object.hasOwn(p,'expectedJudgmentId')||
    !(p.expectedJudgmentId===null||id(p.expectedJudgmentId))||!['correct','wrong','partial','unjudgeable'].includes(p.verdict)||
    p[field]!==undefined&&typeof p[field]!=='string'||(p[field]??'').length>MAX_CAUSE_LENGTH||
    (p.verdict!=='correct'&&!(p[field]??'').trim()))
    bad('invalid_params','须提供真实作答 ID、当前判定 ID/空值、合法结论与理由');
  return {answerId:p.answerId,verdict:p.verdict,[field]:p[field]??'',expectedJudgmentId:p.expectedJudgmentId};
}
// This does not execute a mutation. The route can show a server-created teacher
// action confirmation containing exactly the normalized params and subject.
export function prepareTeacherJudgmentAction(db,actor,classId,steps,call,{jobId}={}){
 requireJob(db,actor,classId,jobId,call);
 if(!['manual_judge','correct'].includes(call.action))bad('invalid_params','不是教师判断动作');
 const params=validateTeacherParams(call.params,call.action),a=actualAnswer(db,actor,classId,params.answerId);
 if(!a.text.trim())bad('invalid_params','空白作答不进批改管线');
 const snapshot=completedReceipts(db,jobId,classId,'student_detail').some(r=>r?.assignmentId===a.assignmentId&&r.studentId===a.studentId&&r.items?.some(i=>i.itemId===a.itemId&&i.rounds?.some(x=>x.answerId===params.answerId&&(x.judgment?.id??null)===params.expectedJudgmentId)));
 if(!snapshot)bad('invalid_params','请先查看当前任务真实学生作答详情，再根据实际判定提出操作');
 const current=getEffectiveJudgment(db,params.answerId);
 if((current?.id??null)!==params.expectedJudgmentId)bad('stale_judgment','当前判定已更新，请重新核对');
 if(call.action==='manual_judge'&&current||call.action==='correct'&&!current)bad('invalid_state','未判作答使用手判，已有结论使用改判');
 return {tool:call.tool,action:call.action,classId,params,subject:{studentName:a.displayName,assignmentTitle:a.assignmentTitle,ordinal:a.ordinal,assignmentId:a.assignmentId,studentId:a.studentId,currentVerdict:current?.verdict??null}};
}
export function executeGradingCall(db,dispatcher,actor,classId,steps,call,{jobId}={}){
 requireJob(db,actor,classId,jobId,call);
 const p=call.params;
 if(call.action==='fetch_pending'){
   if(!exact(p,['limit','assignmentId','studentId'])||!optionalId(p.assignmentId)||!optionalId(p.studentId)||
      p.limit!==undefined&&(!Number.isSafeInteger(p.limit)||p.limit<1||p.limit>100))bad('invalid_params','待批筛选参数无效');
   if(p.assignmentId&&!db.prepare('SELECT 1 FROM assignments WHERE id=? AND teacher_id=? AND class_id=?').get(p.assignmentId,actor.id,classId))bad('forbidden','作业不在当前授权班级');
   if(p.studentId&&!db.prepare("SELECT 1 FROM class_members m JOIN users u ON u.id=m.user_id AND u.role='student' WHERE m.class_id=? AND m.user_id=?").get(classId,p.studentId))bad('forbidden','学生不在当前授权班级');
   return dispatcher.dispatch(actor,call.tool,call.action,p,{classId});
 }
 if(call.action==='record_judgment'){
   if(!exact(p,['answerId','taskId','claimAttempt','verdict','evidenceQuote','cause'])||!id(p.answerId)||!id(p.taskId)||
      !Number.isSafeInteger(p.claimAttempt)||p.claimAttempt<1||!AUTO_VERDICTS.includes(p.verdict)||
      typeof p.evidenceQuote!=='string'||!p.evidenceQuote.trim()||p.cause!==undefined&&typeof p.cause!=='string'||
      (p.cause??'').length>MAX_CAUSE_LENGTH||(p.verdict!=='correct'&&!(p.cause??'').trim()))bad('invalid_params','自动批改须提供真实领取凭证、结论和原答引文');
   const a=actualAnswer(db,actor,classId,p.answerId);
   const claimed=completedReceipts(db,jobId,classId,'fetch_pending').flatMap(r=>r?.tasks??[]).find(t=>t.taskId===p.taskId&&t.answerId===p.answerId&&t.claimAttempt===p.claimAttempt&&t.assignmentId===a.assignmentId);
   if(!claimed)bad('forbidden','本任务没有这个真实批改领取凭证');
   if(typeof claimed.answerText!=='string'||claimed.answerText!==a.text||!a.text.includes(p.evidenceQuote))
      bad('invalid_params','引文须与本任务领取的冻结原答逐字匹配');
   return dispatcher.dispatch(actor,call.tool,call.action,p,{classId});
 }
 prepareTeacherJudgmentAction(db,actor,classId,steps,call,{jobId});
 bad('confirmation_required','教师手判或改判需要确认该具体作答和新结论');
}
