import {ToolError} from './tools/dispatch.mjs';
import {recommendRecipients} from './recipient-recommendation.mjs';
import {publicationPreview,publicationRecipients} from './publication.mjs';
import {assignmentQuery} from './assignment-queries.mjs';
import {publicationRoster} from './assign.mjs';
import {restrictDraftRoster} from './draft-recipient-scope.mjs';

const bad=(code,message)=>{throw new ToolError(code,message)};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const only=(v,keys)=>obj(v)&&Object.keys(v).every(k=>keys.includes(k));
const id=v=>typeof v==='string'&&v.length>0&&v.length<=128;

// Invoked only by the authenticated synthetic teaching bridge. This helper
// neither chooses a principal nor bypasses the normal frozen publication handler.
export function directPublication(db,dispatcher,actor,classId,action,params){
  if(!only(params,action==='inspect_publish'?['draftId','offset','limit','studentName']:['draftId','dueAt','variantKey','recipients'])||!id(params.draftId))
    bad('invalid_params','请选择真实草稿，使用规定的发布字段');
  const draft=db.prepare('SELECT id,title,status,class_id,teacher_id FROM drafts WHERE id=? AND teacher_id=? AND class_id=?').get(params.draftId,actor.id,classId);
  if(!draft)bad('forbidden','草稿不属于本班');
  if(draft.status==='published'){
    const assignment=db.prepare('SELECT id FROM assignments WHERE draft_id=? AND teacher_id=? AND class_id=?').get(draft.id,actor.id,classId);
    if(!assignment)bad('invalid_state','草稿已经发布但无法验证作业记录');
    if(action==='inspect_publish'){const {draftId,...query}=params;return assignmentQuery(db,dispatcher,actor,classId,'submissions',{assignmentId:assignment.id,...query});}
    const sample=db.prepare("SELECT u.display_name AS displayName,r.variant_key AS variantKey FROM assignment_recipients r JOIN users u ON u.id=r.student_id AND u.role='student' JOIN class_members m ON m.class_id=? AND m.user_id=u.id WHERE r.assignment_id=? ORDER BY u.display_name,u.id LIMIT 1").get(classId,assignment.id)??null;
    return {draftId:draft.id,assignmentId:assignment.id,recipientCount:db.prepare('SELECT count(*) n FROM assignment_recipients WHERE assignment_id=?').get(assignment.id).n,alreadyPublished:true,sampleRecipient:sample};
  }
  if(draft.status!=='draft')bad('invalid_state','草稿状态不允许发布');
  const roster=restrictDraftRoster(db,draft,publicationRoster(db,classId)),rec=recommendRecipients(db,actor.id,draft.id,{allowAnyOrdered:true});
  if(!rec?.papers.length||!roster.length)bad('invalid_state','没有完整卷面或有效学生');
  const choices=new Set(rec.papers.map(p=>p.variantKey));const rosterIds=new Set(roster.map(r=>r.user_id));
  const suggested=new Map(rec.recommendations.map(r=>[r.studentId,r]));
  // Validate all frozen items and scope before returning even the preview.
  const probe=publicationPreview(db,actor.id,classId,{draftId:draft.id,recipients:[{studentId:roster[0].user_id,variantKey:rec.papers[0].variantKey,support:{hints:true}}]});
  if(!probe)bad('invalid_state','草稿冻结题目或判据无效');
  if(action==='inspect_publish'){
    if(params.studentName!==undefined)bad('invalid_params','草稿尚未发布；精确收件查询请使用真实已发布作业');
    const offset=params.offset??0,limit=params.limit??100;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)bad('invalid_params','名单分页参数无效');
    return {draftId:draft.id,title:draft.title,papers:rec.papers,rankable:rec.rankable,studentCount:roster.length,offset,hasMore:offset+limit<roster.length,
      students:roster.slice(offset,offset+limit).map(r=>({studentId:r.user_id,displayName:r.display_name,recommendedVariant:suggested.get(r.user_id)?.variantKey??null,evidence:suggested.get(r.user_id)?.evidence??null})),
      instructions:'如卷面可按难度严格排序，可直接用 draftId 发布全班推荐卷；难度并列时提供真实 variantKey 给全班或明确 recipients [{studentId,variantKey}]，不要猜测学生或卷面。'};
  }
  if(action!=='publish')bad('invalid_params','无效发布工具');
  if(params.dueAt!==undefined&&typeof params.dueAt!=='string')bad('invalid_params','截止时间格式无效');
  if(params.variantKey!==undefined&&params.recipients!==undefined)bad('invalid_params','请选择一种名单分配方式');
  let recipients,insufficientEvidenceCount=0;
  if(params.recipients!==undefined){
    if(!Array.isArray(params.recipients)||!params.recipients.length||params.recipients.length>roster.length)bad('invalid_params','名单不能为空或超出班级');
    const seen=new Set();
    recipients=params.recipients.map(r=>{
      if(!only(r,['studentId','variantKey','support'])||!rosterIds.has(r.studentId)||seen.has(r.studentId)||!choices.has(r.variantKey)||
        (r.support!==undefined&&(!only(r.support,['hints'])||typeof r.support.hints!=='boolean')))bad('invalid_params','名单或真实卷面无效');
      seen.add(r.studentId);return {studentId:r.studentId,variantKey:r.variantKey,support:r.support??{hints:true}};
    });
  }else if(params.variantKey!==undefined){
    if(!choices.has(params.variantKey))bad('invalid_params','请选择实际存在的完整卷面');
    recipients=roster.map(r=>({studentId:r.user_id,variantKey:params.variantKey,support:{hints:true}}));
  }else{
    if(rec.papers.length!==1&&!rec.rankable)bad('variant_selection_required','卷面难度无法严格排序；调用 inspect_publish 取得真实名单和卷面，再明确选择 variantKey 或逐人名单');
    const foundation=rec.papers[0].variantKey;
    recipients=roster.map(r=>{const x=suggested.get(r.user_id);if(rec.papers.length>1&&!x?.variantKey)insufficientEvidenceCount++;return {studentId:r.user_id,variantKey:x?.variantKey??foundation,support:{hints:x?.variantKey?x.hints===true:true}}});
  }
  const preview=publicationPreview(db,actor.id,classId,{draftId:draft.id,recipients,dueAt:params.dueAt});
  if(!preview)bad('invalid_state','草稿、收件名单、冻结卷面或截止时间无效');
  // Existing transaction performs the real mutation, creates only this draft's
  // frozen assignment/recipient/notification rows, and rejects duplicate publish.
  const result=dispatcher.dispatch(actor,'homework_assign','publish',{draftId:draft.id,recipients:publicationRecipients(preview),dueAt:preview.dueAt??undefined},{classId});
  return {...result,draftId:draft.id,sampleRecipient:preview.recipients.length?{displayName:preview.recipients[0].displayName,variantKey:preview.recipients[0].variantKey}:null,insufficientEvidenceCount,variantCounts:Object.fromEntries([...choices].map(k=>[k,recipients.filter(r=>r.variantKey===k).length]))};
}
