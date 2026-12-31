// Connector 0.2 has no dynamic function registration. A versioned invocation
// envelope is consumed only at the authenticated reply boundary; its genuine
// dispatched result is returned as a new, explicitly service-authored event.
import { ToolError } from './tools/dispatch.mjs';
import { MAX_DRAFT_ITEMS } from './build.mjs';
import {trustedBankRows} from './curated-bank.mjs';
import {getQuotas,QuotaValidationError} from './config.mjs';
import {canUseGoal} from './criteria.mjs';
import {learningRank} from './learning-rank.mjs';
export const MAX_STEPS = 4;
export const MAX_READ_RECOVERIES = 2;
const evidenceAvailable = result => Array.isArray(result?.items) && result.items.some(i=>i.wrongCount+i.partialCount>0);
// Keep the original budget for mutations, permission failures and all unknown
// outcomes. Only an authenticated, completed read that requires recovery can
// use the extra bounded allowance; durable attempts are never removed.
export function workflowBudgetExhausted(steps) {
  const recoveries=steps.filter(s=>{
    if(s.status!=='done')return false;
    const r=JSON.parse(s.result_json);
    return (r.tool==='homework_build'&&r.action==='search_bank'&&!r.ok&&r.error==='review_required')||
      (r.tool==='homework_check'&&r.action==='review_summary'&&r.ok&&!evidenceAvailable(r.result));
  }).length;
  return steps.length>=MAX_STEPS+MAX_READ_RECOVERIES||
    steps.length-Math.min(recoveries,MAX_READ_RECOVERIES)>=MAX_STEPS;
}
export const CALL_TYPE = 'homework.tool_call';
const bad = message => { throw new ToolError('invalid_workflow',message); };
const object = v => v!==null && typeof v==='object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).every(k=>keys.includes(k));
const short = (v,n) => typeof v==='string' && v.length>0 && v.length<=n;
const clip = (v,n) => typeof v==='string'?v.slice(0,n):'';
// An old assignment may legitimately retain a goal that cannot be bound to
// a new draft. Project the frozen evidence to a permitted goal or null for
// both review and save revalidation; never export the inaccessible legacy ID.
const projectedGoal=(db,actor,unit,id)=>canUseGoal(db,id,unit,actor.id)?id??null:null;
// Only the server validation rules are constraints. The class difficulty mix
// is the default planning target, not a uniform requirement for every tier.
// Keep the legacy numeric fields for protocol-1 consumers, while putting
// the unambiguous machine-readable policy first in both tool results.
function workflowQuotas(db,classId){
  try{return getQuotas(db,classId);}
  catch(e){if(e instanceof QuotaValidationError)bad(e.message);throw e;}
}
function quotaContract(quotas,autonomous=false) {
  const difficultyMix=Object.fromEntries(['基础','中等','困难'].map(k=>[k,quotas.difficultyMix[k]]));
  return {
    hardConstraints:{
      minItemsPerPaper:quotas.minItems,maxItemsPerPaper:quotas.maxItems,
      sharedBaseItemsCountInEachNamedPaper:true,maxStoredItems:MAX_DRAFT_ITEMS,
      minimumNamedVariants:autonomous?0:2,uniquePromptsAcrossDraft:true,
      requiredItemClassification:['itemType','difficulty'],
      allowedDifficulties:['基础','中等','困难'],hardItemsRequireExamMethod:true,
      validSourceEvidenceRequired:true,curatedItemsMustUseSameRequestBankIds:true,
    },
    advisoryPlanningTargets:{
      defaultItemsPerPaper:quotas.total,defaultDifficultyMix:difficultyMix,
      difficultyMixIsHardConstraint:false,uniformMixAcrossVariantsRequired:false,
      variantSpecificDifficultyMixAllowed:true,
    },
    explanation:'题量上下限按每份实际卷面（共有题＋专属题）硬校验；难度比例仅为默认计划目标，各层可以采用不同难度配比，无需每层复制默认比例。保存时仍校验真实错题证据、题库 ID、分类及全部业务约束。',
    // Backward-compatible fields. Never interpret difficultyMix as a hard quota.
    total:quotas.total,minItems:quotas.minItems,maxItems:quotas.maxItems,difficultyMix,
  };
}
export function workflowCall(text) {
  try { const p=JSON.parse(text); return object(p)&&p.type===CALL_TYPE?p:null; } catch { return null; }
}

function personalTarget(db,actor,classId,result){
  if(result?.mode!=='student'||!result.student?.displayName)return null;
  const normalize=s=>String(s??'').normalize('NFKC').trim();
  const members=db.prepare("SELECT u.id,u.display_name AS name FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND u.role='student'").all(classId).filter(x=>normalize(x.name)===normalize(result.student.displayName));
  if(members.length!==1)return null;
  const student=members[0];
  const evidenceUnits=[...new Set([...(result.student.weakGoals??[]).map(g=>g.unit),result.recentPerformance?.unit].filter(Boolean))];
  const classUnits=db.prepare("SELECT unit,MAX(published_at) AS recent FROM assignments WHERE teacher_id=? AND class_id=? GROUP BY unit ORDER BY recent DESC LIMIT 20").all(actor.id,classId).map(x=>x.unit);
  const bankUnits=db.prepare("SELECT DISTINCT unit FROM question_bank WHERE owner_teacher_id IS NULL LIMIT 100").all().map(x=>x.unit);
  const eligibleUnits=[...new Set([...evidenceUnits,...classUnits,...bankUnits])].filter(unit=>typeof unit==='string'&&unit.length>0&&unit.length<=120).map(unit=>({unit,questionCount:trustedBankRows(db,unit).length,source:evidenceUnits.includes(unit)?'个人学情':classUnits.includes(unit)?'班级已学单元':'可信题库'})).filter(x=>x.questionCount>0).slice(0,24);
  return {studentId:student.id,displayName:student.name,eligibleUnits};
}
function personalizedFlow(db,dispatcher,actor,classId,previous,personal,call){
  const p=call.params,target=personal.result.personalTarget;
  const member=db.prepare("SELECT 1 FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND u.id=? AND u.role='student'").get(classId,target.studentId);
  if(!member)throw new ToolError('forbidden','该学生已不属于本班');
  const quotas=workflowQuotas(db,classId);
  const contract={...quotaContract(quotas,true),hardConstraints:{...quotaContract(quotas,true).hardConstraints,minimumNamedVariants:0,validSourceEvidenceRequired:false,singleRecipientRequired:true}};
  const name=call.tool+'.'+call.action;
  if(name==='homework_build.search_bank'){
    if(!exact(p,['reviewId','unit','difficulties','concepts'])||p.reviewId!==personal.id||!target.eligibleUnits.some(x=>x.unit===p.unit))bad('个人选题须引用本次真实学情 reviewId 及 eligibleUnits 中的单元');
    const rows=trustedBankRows(db,p.unit);
    const valid=(a,allowed)=>a===undefined||(Array.isArray(a)&&a.length>0&&a.length<=allowed.length&&new Set(a).size===a.length&&a.every(x=>allowed.includes(x)));
    const concepts=[...new Set(rows.map(x=>x.concept))];
    if(!valid(p.difficulties,['基础','中等','困难'])||!valid(p.concepts,concepts))bad('请使用本次题库真实难度与知识点');
    const questions=rows.filter(x=>(!p.difficulties||p.difficulties.includes(x.difficulty))&&(!p.concepts||p.concepts.includes(x.concept))).map(x=>({bankId:x.id,prompt:x.prompt,itemType:x.item_type,difficulty:x.difficulty,concept:x.concept,examMethod:x.exam_method}));
    return {unit:p.unit,reviewId:personal.id,studentId:target.studentId,questions,availableConcepts:concepts,quotas:contract,saveDraftContract:{tool:'homework_build',action:'save_draft',paramsRequiredKeys:['reviewId','title','unit','items'],itemRequiredKeys:['bankId'],explanation:'选择适合该学生的单一卷面；items 仅传 bankId。服务端从可信题库复制完整题面，统一 base 变体并绑定本人。缺证据时按明确单元与难度做诊断练习，不声称已判错题。'}};
  }
  if(name==='homework_build.save_draft'){
    if(!exact(p,['reviewId','title','unit','items'])||p.reviewId!==personal.id||!short(p.title,120)||!short(p.unit,120)||!Array.isArray(p.items)||!p.items.length||p.items.length>MAX_DRAFT_ITEMS)bad('个人草稿须包含本次 reviewId、真实单元、标题和 bankId 列表');
    const banks=previous.filter(s=>s.ok&&s.tool==='homework_build'&&s.action==='search_bank'&&s.result.reviewId===personal.id&&s.result.unit===p.unit&&s.result.studentId===target.studentId);
    const listed=new Map(banks.flatMap(s=>s.result.questions.map(q=>[q.bankId,q])));
    const fresh=new Map(trustedBankRows(db,p.unit).map(q=>[q.id,q]));
    const items=p.items.map(i=>{
      if(!exact(i,['bankId'])||!short(i.bankId,128))bad('个人卷选题项仅允许 bankId');
      const old=listed.get(i.bankId),q=fresh.get(i.bankId);
      if(!old||!q||old.prompt!==q.prompt||old.itemType!==q.item_type||old.difficulty!==q.difficulty||old.concept!==q.concept||old.examMethod!==q.exam_method)bad('题目不在本次检索范围或已更新');
      return {prompt:q.prompt,itemType:q.item_type,difficulty:q.difficulty,examMethod:q.exam_method,hint:q.hint,referenceAnswer:q.reference_answer,variantKey:'base'};
    });
    const result=dispatcher.dispatch(actor,'homework_build','save_draft',{title:p.title,unit:p.unit,mode:'personalized',items,personalStudentId:target.studentId},{classId});
    return {...result,studentId:target.studentId,displayName:target.displayName,recipientCount:1};
  }
  bad('个人学情已绑定本人；继续本人题库检索或保存草稿，不混入其他学生或班级目标');
}
function standaloneFlow(db,dispatcher,actor,classId,previous,call){
  const p=call.params;
  if(call.action==='search_bank'){
    if(!exact(p,['unit','difficulties','concepts'])||!short(p.unit,120))bad('单元题库检索须提供 unit');
    const rows=trustedBankRows(db,p.unit),concepts=[...new Set(rows.map(q=>q.concept))];
    const valid=(arr,keys)=>arr===undefined||(Array.isArray(arr)&&arr.length>0&&new Set(arr).size===arr.length&&arr.every(x=>keys.includes(x)));
    if(!valid(p.difficulties,['基础','中等','困难'])||!valid(p.concepts,concepts))bad('请使用真实题库难度及知识点');
    return {unit:p.unit,availableConcepts:concepts,questions:rows.filter(q=>(!p.difficulties||p.difficulties.includes(q.difficulty))&&(!p.concepts||p.concepts.includes(q.concept))).map(q=>({bankId:q.id,prompt:q.prompt,itemType:q.item_type,difficulty:q.difficulty,concept:q.concept,examMethod:q.exam_method})),quotas:quotaContract(workflowQuotas(db,classId),true),saveDraftContract:{paramsRequiredKeys:['bankResultId','title','unit','items'],itemRequiredKeys:['bankId'],itemOptionalKeys:['variantKey']}};
  }
  if(call.action==='save_draft'){
    if(!exact(p,['bankResultId','title','unit','items','audience'])||!short(p.title,120)||!short(p.unit,120)||!Array.isArray(p.items)||!p.items.length||p.items.length>MAX_DRAFT_ITEMS||(p.audience!==undefined&&p.audience!=='class'))bad('草稿须提供标题、单元和题目');
    if(previous.some(s=>s.ok&&s.result?.personalTarget)&&p.audience!=='class')bad('已查询个人学情；本人草稿使用其 reviewId，如另建全班卷请选择 audience:class');
    let items;
    if(p.bankResultId!==undefined){
      const bank=previous.find(x=>x.ok&&x.id===p.bankResultId&&x.tool==='homework_build'&&x.action==='search_bank'&&x.result.unit===p.unit&&!x.result.reviewId);
      if(!bank)bad('题库结果不属于本请求/班级/单元');
      const listed=new Map(bank.result.questions.map(q=>[q.bankId,q])),fresh=new Map(trustedBankRows(db,p.unit).map(q=>[q.id,q]));
      items=p.items.map(i=>{if(!exact(i,['bankId','variantKey'])||!short(i.bankId,128))bad('题库选题仅允许 bankId、可选 variantKey');const old=listed.get(i.bankId),q=fresh.get(i.bankId);
        if(!old||!q||old.prompt!==q.prompt||old.itemType!==q.item_type||old.difficulty!==q.difficulty||old.concept!==q.concept||old.examMethod!==q.exam_method)bad('题库题目已变更或不属于本次检索');
        return {prompt:q.prompt,itemType:q.item_type,difficulty:q.difficulty,examMethod:q.exam_method,hint:q.hint,referenceAnswer:q.reference_answer,variantKey:i.variantKey??'base'};});
    }else{
      items=p.items.map(i=>{if(!exact(i,['prompt','itemType','difficulty','examMethod','hint','referenceAnswer','goalId','variantKey'])||!short(i.prompt,2000)||!short(i.itemType,40)||!['基础','中等','困难'].includes(i.difficulty))bad('新编题须提供真实题面、题型及难度');return {...i,variantKey:i.variantKey??'base'};});
    }
    return dispatcher.dispatch(actor,'homework_build','save_draft',{title:p.title,unit:p.unit,mode:'by_goal',items},{classId});
  }
  bad('不支持的教学工具');
}
const independentActions=new Set(['homework_check.student_detail','homework_check.learning','homework_build.context','homework_build.plan','homework_build.draft_detail','homework_build.revise_classification','homework_assign.status']);
function independentBusiness(db,dispatcher,actor,classId,call){
  const p=call.params,name=call.tool+'.'+call.action;
  const id=x=>short(x,128);
  const optionalId=x=>x===undefined||id(x);
  const mode=x=>['by_goal','reinforcement','comprehensive'].includes(x);
  const member=x=>db.prepare("SELECT 1 FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND u.id=? AND u.role='student'").get(classId,x);
  const assignment=x=>db.prepare('SELECT 1 FROM assignments WHERE id=? AND teacher_id=? AND class_id=?').get(x,actor.id,classId);
  const draft=x=>db.prepare('SELECT id,title,unit,status,revision FROM drafts WHERE id=? AND teacher_id=? AND class_id=?').get(x,actor.id,classId);
  const allowedGoal=x=>{const g=db.prepare('SELECT unit FROM goals WHERE id=?').get(x);return g&&canUseGoal(db,x,g.unit,actor.id);};
  const forbidden=message=>{throw new ToolError('forbidden',message);};
  if(name==='homework_check.student_detail'){
    if(!exact(p,['studentId','assignmentId'])||!id(p.studentId)||!optionalId(p.assignmentId))bad('学生详情须提供真实 studentId，可提供 assignmentId');
    if(!member(p.studentId)||p.assignmentId&&!assignment(p.assignmentId))forbidden('学生或作业不在当前授权班级');
    // The existing handler checks the actual recipient relation and selects only their paper.
  }else if(name==='homework_check.learning'){
    if(!exact(p,['studentId','goalId'])||!optionalId(p.studentId)||!optionalId(p.goalId))bad('学情参数无效');
    if(p.studentId&&!member(p.studentId)||p.goalId&&!allowedGoal(p.goalId))forbidden('学生或目标不在授权范围');
    const result=dispatcher.dispatch(actor,call.tool,call.action,p,{classId});
    const project=goals=>goals.filter(g=>allowedGoal(g.goalId)).map(g=>({goalId:g.goalId,goalName:g.goalName,unit:g.unit,score:g.score,state:g.state,stage:g.stage,stability:g.stability}));
    return p.studentId?{studentId:p.studentId,goals:project(result.goals)}:{classId,students:result.students.filter(s=>member(s.studentId)).map(s=>({studentId:s.studentId,goals:project(s.goals)}))};
  }else if(name==='homework_build.context'){
    if(!exact(p,['unit','mode'])||!short(p.unit,120)||p.mode!==undefined&&!mode(p.mode))bad('出题上下文须提供单元和有效 mode');
  }else if(name==='homework_build.plan'){
    if(!exact(p,['mode','quotas','tierPlan'])||!mode(p.mode)||p.quotas!==undefined&&!object(p.quotas))bad('排题计划参数无效');
    if(p.tierPlan!==undefined){
      if(!Array.isArray(p.tierPlan)||!p.tierPlan.length||p.tierPlan.length>12)bad('分层计划须为1至12份卷面');
      const seen=new Set();
      for(const tier of p.tierPlan){
        if(!exact(tier,['key','support','total','difficultyMix'])||!short(tier.key,32)||!/^[-_a-zA-Z0-9]+$/.test(tier.key)||seen.has(tier.key)||
          tier.support!==undefined&&(!exact(tier.support,['hints'])||Object.hasOwn(tier.support,'hints')&&typeof tier.support.hints!=='boolean')||
          tier.total!==undefined&&(!Number.isSafeInteger(tier.total)||tier.total<1||tier.total>60)||
          tier.difficultyMix!==undefined&&(!exact(tier.difficultyMix,['基础','中等','困难'])||!Object.values(tier.difficultyMix).length||Object.values(tier.difficultyMix).some(n=>!Number.isSafeInteger(n)||n<0||n>60)||Object.values(tier.difficultyMix).every(n=>n===0)))bad('卷面计划、题量或难度配比无效');
        seen.add(tier.key);
      }
    }
  }else if(name==='homework_build.draft_detail'){
    if(!exact(p,['draftId'])||!id(p.draftId))bad('草稿详情须提供真实 draftId');
    const d=draft(p.draftId);if(!d)forbidden('草稿不在当前授权班级');
    return {...d,draftId:d.id,items:db.prepare('SELECT id AS itemId,ordinal,prompt,item_type AS itemType,difficulty,exam_method AS examMethod,variant_key AS variantKey FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(d.id)};
  }else if(name==='homework_build.revise_classification'){
    if(!exact(p,['draftId','itemId','classification'])||!id(p.draftId)||!id(p.itemId)||!exact(p.classification,['itemType','difficulty','examMethod'])||!Object.keys(p.classification).length||
       p.classification.itemType!==undefined&&!short(p.classification.itemType,40)||
       p.classification.difficulty!==undefined&&!['基础','中等','困难','easy','medium','hard'].includes(p.classification.difficulty)||
       p.classification.examMethod!==undefined&&(typeof p.classification.examMethod!=='string'||p.classification.examMethod.length>120))bad('草稿分类参数无效');
    if(!draft(p.draftId)||!db.prepare('SELECT 1 FROM draft_items WHERE id=? AND draft_id=?').get(p.itemId,p.draftId))forbidden('草稿或题目不在当前资源范围');
  }else if(name==='homework_assign.status'){
    if(!exact(p,['assignmentId'])||!id(p.assignmentId))bad('提交状态须提供真实 assignmentId');
    if(!assignment(p.assignmentId))forbidden('作业不在当前授权班级');
  }
  return dispatcher.dispatch(actor,call.tool,call.action,p,{classId});
}
export function executeWorkflow(db, dispatcher, actor, classId, steps, call, {personalLearning=false,allowPersonalWorkflow=false}={}) {
  if (!exact(call,['type','version','tool','action','params'])||call.version!==1||!short(call.tool,60)||!short(call.action,60)||!object(call.params)) bad('无效教学工具协议');
  const p=call.params;
  const name=call.tool+'.'+call.action;
  if(allowPersonalWorkflow&&independentActions.has(name))return independentBusiness(db,dispatcher,actor,classId,call);
  const previous = steps.filter(s=>s.status==='done').map(s=>({id:s.result_id,...JSON.parse(s.result_json)}));
  const checked=previous.find(s=>s.ok && s.tool==='homework_check' && s.action==='review_summary' && evidenceAvailable(s.result)&&(!allowPersonalWorkflow||p.reviewId===s.id));
  if(name==='homework_check.learning_rank'){
    if(!personalLearning||(!allowPersonalWorkflow&&steps.length))bad('个人学情查询未授权');
    const result=learningRank(db,actor,classId,p);
    if(allowPersonalWorkflow&&p.studentName){const target=personalTarget(db,actor,classId,result);if(target)return {...result,personalTarget:target};}
    return result;
  }
  const personal=previous.find(s=>s.ok&&s.id===p.reviewId&&s.tool==='homework_check'&&s.action==='learning_rank'&&s.result.personalTarget);
  if(allowPersonalWorkflow&&personal)return personalizedFlow(db,dispatcher,actor,classId,previous,personal,call);
  if(allowPersonalWorkflow&&call.tool==='homework_build'&&p.reviewId===undefined&&((call.action==='search_bank'&&p.unit!==undefined)||call.action==='save_draft'))return standaloneFlow(db,dispatcher,actor,classId,previous,call);
  if(!allowPersonalWorkflow&&previous.some(s=>s.tool==='homework_check'&&s.action==='learning_rank'))bad('个人学情是独立只读流程，不允许续作业或其他业务操作');
  const saved=previous.some(s=>s.ok && s.tool==='homework_build' && s.action==='save_draft');
  if(saved&&!allowPersonalWorkflow) bad('此请求已有草稿；不重复保存');
  if(name==='homework_check.review_summary') {
    if((!allowPersonalWorkflow&&checked)||!exact(p,['assignmentId'])||(p.assignmentId!==undefined&&!short(p.assignmentId,128))) bad('班级讲评参数无效');
    if(p.assignmentId&&!db.prepare('SELECT 1 FROM assignments WHERE id=? AND class_id=? AND teacher_id=?').get(p.assignmentId,classId,actor.id)) bad('作业不在当前绑定班级');
    const r=dispatcher.dispatch(actor,'homework_check','review_summary',p,{classId});
    if(!db.prepare('SELECT 1 FROM assignments WHERE id=? AND class_id=? AND teacher_id=?').get(r.assignmentId,classId,actor.id)) bad('作业不在当前绑定班级');
    if(typeof r.unit!=='string'||r.unit.length>120) bad('单元名称超出自动流程范围');
    const context=dispatcher.dispatch(actor,'homework_build','context',{unit:r.unit,mode:'reinforcement'},{classId});
    // No student identifiers, names, representative answers, grading quotes,
    // or free-text causes (which may contain raw student data). Counts are
    // actual latest-submission judgments; never infer mastery from blanks.
    const ordered=[...r.items].sort((a,b)=>Number(b.wrongCount+b.partialCount>0)-Number(a.wrongCount+a.partialCount>0));
    const items=ordered.slice(0,60).map(i=>({itemId:i.itemId,ordinal:i.ordinal,prompt:clip(i.prompt,120),
      promptTruncated:i.prompt.length>120,goalId:projectedGoal(db,actor,r.unit,i.goalId),answeredCount:i.answeredCount,
      wrongCount:i.wrongCount,partialCount:i.partialCount,blank:i.blank,pending:i.pending,unjudgeable:i.unjudgeable}));
    return {assignmentId:r.assignmentId,title:clip(r.title,120),unit:r.unit,recipientCount:r.recipientCount,
      submittedCount:r.submittedCount,items,itemsTruncated:r.items.length>items.length,
      goals:context.goals.filter(g=>items.some(i=>i.goalId===g.id)).map(g=>({id:g.id,name:clip(g.name,120)})),
      quotas:quotaContract(workflowQuotas(db,classId),allowPersonalWorkflow)};
  }
  if(name==='homework_build.search_bank') {
    if(!allowPersonalWorkflow&&previous.some(s=>s.ok&&s.tool==='homework_build'&&s.action==='search_bank'))bad('每次流程只允许一次成功的题库检索');
if(!exact(p,['reviewId','difficulties','concepts']))bad('题库检索参数无效');
    if(!checked)throw new ToolError('review_required','本次请求尚无有效错题证据。此只读检索未执行。请立即在同一请求、同一班级调用 homework_check.review_summary（params 可提供 assignmentId，或使用 {} 查询当前作业），等待真实结果取得 resultId 后，以其作为 reviewId 重试 search_bank。若没有错题证据，不得编造或保存草稿。');
    if(p.reviewId!==checked.id)bad('检索须引用本请求真实有效的 reviewId');
    const r=dispatcher.dispatch(actor,'homework_build','search_bank',{assignmentId:checked.result.assignmentId,difficulties:p.difficulties,concepts:p.concepts},{classId});
    const availableByDifficulty=Object.fromEntries(['基础','中等','困难'].map(k=>[k,r.questions.filter(q=>q.difficulty===k).length]));
    return {...r,reviewId:checked.id,availableByDifficulty,quotas:quotaContract(workflowQuotas(db,classId),allowPersonalWorkflow),
      saveDraftContract:{
        tool:'homework_build',action:'save_draft',reviewId:checked.id,
        paramsRequiredKeys:['reviewId','title','items'],paramsAdditionalProperties:false,
        itemRequiredKeys:['bankId','sourceItemId','variantKey'],itemAdditionalProperties:false,
        explanation:'存草稿时 items[] 每项只提交 bankId、sourceItemId、variantKey 三个键。不要回传检索结果里的 prompt、itemType、difficulty、examMethod、hint、referenceAnswer 或 goalId（平台从受信题库复制题面、分类与参考答案，只有仍可使用的真实错题目标才绑定；旧不可用目标不绑定）。',
      }};
  }
  if(name==='homework_build.save_draft') {
    if(!checked||!exact(p,['reviewId','title','items'])||p.reviewId!==checked.id||!short(p.title,120)||
      !Array.isArray(p.items)||!p.items.length||p.items.length>MAX_DRAFT_ITEMS) bad('保存前须引用同一请求的有效讲评结果');
    const source=new Map(checked.result.items.filter(i=>i.wrongCount+i.partialCount>0).map(i=>[i.itemId,i]));
    if(!source.size) bad('讲评未发现已判错题，不能声称按错题生成');
    const banks=previous.filter(s=>s.ok&&s.tool==='homework_build'&&s.action==='search_bank'&&s.result.reviewId===checked.id);const bank=banks.at(-1);
    const fromBank=allowPersonalWorkflow?p.items.some(i=>i&&Object.hasOwn(i,"bankId")):bank?.result.questions?.length>0;
    const listed=new Map(banks.flatMap(s=>s.result.questions.map(q=>[q.bankId,q])));
    const freshBank=fromBank?new Map(trustedBankRows(db,checked.result.unit).map(q=>[q.id,q])):new Map();
    const variants=new Set();
    const current=dispatcher.dispatch(actor,'homework_check','review_summary',{assignmentId:checked.result.assignmentId},{classId});
    if(current.unit!==checked.result.unit)bad('原作业单元已变更，请重新讲评');
    const currentItems=new Map(current.items.map(i=>[i.itemId,i]));
    const items=p.items.map(i=>{
      if(fromBank) {
        if(!exact(i,['bankId','sourceItemId','variantKey'])||!short(i.bankId,128)||
          !short(i.variantKey,32)||!/^[-_a-zA-Z0-9]+$/.test(i.variantKey)) bad('题库选题 items[] 只允许 bankId、sourceItemId、variantKey 三个字段；请删除 prompt、itemType、difficulty、examMethod 等额外字段后再试');
        const listedRow=listed.get(i.bankId),q=freshBank.get(i.bankId);
        if(!listedRow||!q||bank.result.reviewId!==checked.id||listedRow.prompt!==q.prompt||
          listedRow.difficulty!==q.difficulty||listedRow.itemType!==q.item_type||
          listedRow.concept!==q.concept||listedRow.examMethod!==q.exam_method) bad('题库题目已变更或不在本次检索范围');
        const evidence=source.get(i.sourceItemId),fresh=currentItems.get(i.sourceItemId);
        if(!evidence||!fresh||fresh.wrongCount+fresh.partialCount<=0||projectedGoal(db,actor,current.unit,fresh.goalId)!==evidence.goalId)
          bad('题库题目须关联本次仍有效的错题证据');
        if(i.variantKey!=='base')variants.add(i.variantKey);
        // The model cannot modify prompt, classification or reference solution.
        return {prompt:q.prompt,itemType:q.item_type,difficulty:q.difficulty,examMethod:q.exam_method,
          hint:q.hint,referenceAnswer:q.reference_answer,variantKey:i.variantKey,goalId:evidence.goalId};
      }
      if(!exact(i,['prompt','itemType','difficulty','examMethod','hint','goalId','variantKey','sourceItemId'])||
        !short(i.prompt,2000)||!short(i.itemType,40)||!['基础','中等','困难'].includes(i.difficulty)||
        !short(i.variantKey,32)||!/^[-_a-zA-Z0-9]+$/.test(i.variantKey)||
        (i.hint!==undefined&&(typeof i.hint!=='string'||i.hint.length>500))||
        (i.examMethod!==undefined&&!short(i.examMethod,120))) bad('题目字段或分层变体无效');
      const evidence=source.get(i.sourceItemId);
      const fresh=currentItems.get(i.sourceItemId);
      if(!evidence||!fresh||fresh.wrongCount+fresh.partialCount<=0||projectedGoal(db,actor,current.unit,fresh.goalId)!==evidence.goalId||
        (i.goalId!==undefined&&i.goalId!==evidence.goalId)) bad('题目未引用本次已判错题或观察目标不一致');
      if(i.variantKey!=='base') variants.add(i.variantKey);
      const {sourceItemId,...item}=i;
      return {...item,goalId:evidence.goalId};
    });
    if(!allowPersonalWorkflow&&variants.size<2) bad('分层草稿至少需要两个独立变体（base 为共有题）');
    // This uses the real existing save handler: class quotas, goal IDs, unique
    // prompts, per-paper quotas, independent storage limit, and difficulty requirements are checked before any draft insert.
    return dispatcher.dispatch(actor,'homework_build','save_draft',
      {title:p.title,unit:checked.result.unit,mode:'reinforcement',items},{classId});
  }
  bad('自动流程只允许讲评查询和保存分层草稿，不允许发布或其他工具');
}
