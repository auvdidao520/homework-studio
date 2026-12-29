import {ToolError} from './tools/dispatch.mjs';
import {isClassTeacher} from './accounts.mjs';
const bad=(code,message)=>{throw new ToolError(code,message)};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const only=(v,keys)=>obj(v)&&Object.keys(v).every(k=>keys.includes(k));
const id=v=>typeof v==='string'&&v.length>0&&v.length<=128;
const norm=v=>v.normalize('NFKC').trim();
function page(params,max,defaultLimit){
  const offset=params.offset??0,limit=params.limit??defaultLimit;
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>max)
    bad('invalid_params','分页参数无效');
  return {offset,limit};
}
// The calling bridge has an explicit synthetic allowlist. Verify the actor and
// exact class again before querying any school records. Never return raw answers,
// credentials, grade evidence quotes, or other classes' recipients.
export function assignmentQuery(db,dispatcher,actor,classId,action,params){
  if(actor.role!=='teacher'||!isClassTeacher(db,classId,actor.id))bad('forbidden','无权查询该班级');
  if(action==='list'){
    if(!only(params,['offset','limit','title'])||(params.title!==undefined&&(!id(params.title)||!norm(params.title))))bad('invalid_params','作业目录参数无效');
    const {offset,limit}=page(params,20,20);
    const condition='teacher_id=? AND class_id=?'+(params.title!==undefined?' AND title=?':'');
    const args=[actor.id,classId,...(params.title!==undefined?[params.title]:[])];
    const totalCount=db.prepare('SELECT count(*) n FROM assignments WHERE '+condition).get(...args).n;
    const assignments=db.prepare('SELECT id AS assignmentId,draft_id AS draftId,title,unit,status,published_at AS publishedAt,due_at AS dueAt,revision_open AS revisionOpen FROM assignments WHERE '+condition+' ORDER BY published_at DESC,rowid DESC LIMIT ? OFFSET ?').all(...args,limit,offset).map(r=>({...r,revisionOpen:!!r.revisionOpen}));
    return {classId,totalCount,offset,limit,hasMore:offset+assignments.length<totalCount,assignments};
  }
  if(action!=='submissions'||!only(params,['assignmentId','draftId','studentName','offset','limit'])||
    (params.assignmentId!==undefined&&!id(params.assignmentId))||(params.draftId!==undefined&&!id(params.draftId))||
    (params.assignmentId!==undefined&&params.draftId!==undefined)||
    (params.studentName!==undefined&&(!id(params.studentName)||!norm(params.studentName))))
    bad('invalid_params','请选择真实作业及学生姓名，或按分页查询当前班级');
  const {offset,limit}=page(params,50,20);
  const key=params.assignmentId!==undefined?'id':params.draftId!==undefined?'draft_id':null;
  const a=db.prepare('SELECT id,draft_id,title,status,published_at,revision_open FROM assignments WHERE teacher_id=? AND class_id=?'+(key?' AND '+key+'=?':'')+' ORDER BY published_at DESC,rowid DESC LIMIT 1').get(actor.id,classId,...(key?[params.assignmentId??params.draftId]:[]));
  if(!a)bad('not_found','当前授权班级没有这份已发布作业');
  const memberIds=new Set(db.prepare("SELECT m.user_id FROM class_members m JOIN users u ON u.id=m.user_id AND u.role='student' WHERE m.class_id=?").all(classId).map(r=>r.user_id));
  const actual=dispatcher.dispatch(actor,'homework_check','submissions',{assignmentId:a.id},{classId});
  const visible=actual.students.filter(r=>memberIds.has(r.studentId)).sort((a,b)=>a.displayName.localeCompare(b.displayName,'zh-CN')||a.studentId.localeCompare(b.studentId));
  const selected=params.studentName===undefined?visible:visible.filter(r=>norm(r.displayName)===norm(params.studentName));
  const info={assignmentId:a.id,draftId:a.draft_id,title:a.title,status:a.status,publishedAt:a.published_at,revisionOpen:!!a.revision_open,recipientCount:actual.students.length,visibleRecipientCount:visible.length,submittedCount:visible.filter(r=>r.status==='received').length};
  if(params.studentName!==undefined&&selected.length!==1)return {...info,queryStatus:selected.length?'ambiguous':'not_found',students:[],totalCount:selected.length,hasMore:false};
  const revisions=new Map(db.prepare("SELECT student_id,count(*) n FROM submissions WHERE assignment_id=? AND kind='revision' GROUP BY student_id").all(a.id).map(r=>[r.student_id,r.n]));
  const students=selected.slice(offset,offset+limit).map(r=>({displayName:r.displayName,variantKey:r.variantKey,status:r.status,rounds:r.rounds,revisionCount:revisions.get(r.studentId)??0,pendingCount:r.pendingCount,reviewCount:r.reviewCount,judgedCount:r.judgedCount,latestReceivedAt:r.latestReceivedAt}));
  return {...info,queryStatus:'ok',totalCount:selected.length,offset,limit,hasMore:offset+students.length<selected.length,students};
}
