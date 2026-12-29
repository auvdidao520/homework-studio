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
function quotaContract(quotas) {
  const difficultyMix=Object.fromEntries(['基础','中等','困难'].map(k=>[k,quotas.difficultyMix[k]]));
  return {
    hardConstraints:{
      minItemsPerPaper:quotas.minItems,maxItemsPerPaper:quotas.maxItems,
      sharedBaseItemsCountInEachNamedPaper:true,maxStoredItems:MAX_DRAFT_ITEMS,
      minimumNamedVariants:2,uniquePromptsAcrossDraft:true,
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

export function executeWorkflow(db, dispatcher, actor, classId, steps, call, {personalLearning=false}={}) {
  if (!exact(call,['type','version','tool','action','params'])||call.version!==1||!short(call.tool,60)||!short(call.action,60)||!object(call.params)) bad('无效教学工具协议');
  const p=call.params;
  const name=call.tool+'.'+call.action;
  const previous = steps.filter(s=>s.status==='done').map(s=>({id:s.result_id,...JSON.parse(s.result_json)}));
  const checked=previous.find(s=>s.ok && s.tool==='homework_check' && s.action==='review_summary' && evidenceAvailable(s.result));
  if(name==='homework_check.learning_rank'){
    if(!personalLearning||steps.length)bad('个人学情查询未明确授权，或本次请求已有工具调用');
    return learningRank(db,actor,classId,p);
  }
  if(previous.some(s=>s.tool==='homework_check'&&s.action==='learning_rank'))bad('个人学情是独立只读流程，不允许续作业或其他业务操作');
  const saved=previous.some(s=>s.ok && s.tool==='homework_build' && s.action==='save_draft');
  if(saved) bad('此请求已有草稿；不重复保存');
  if(name==='homework_check.review_summary') {
    if(checked||!exact(p,['assignmentId'])||(p.assignmentId!==undefined&&!short(p.assignmentId,128))) bad('每个请求只允许一次有效班级讲评');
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
      quotas:quotaContract(workflowQuotas(db,classId))};
  }
  if(name==='homework_build.search_bank') {
    if(previous.some(s=>s.ok&&s.tool==='homework_build'&&s.action==='search_bank'))
      bad('每次流程只允许一次成功的题库检索');
    if(!exact(p,['reviewId','difficulties','concepts']))bad('题库检索参数无效');
    if(!checked)throw new ToolError('review_required','本次请求尚无有效错题证据。此只读检索未执行。请立即在同一请求、同一班级调用 homework_check.review_summary（params 可提供 assignmentId，或使用 {} 查询当前作业），等待真实结果取得 resultId 后，以其作为 reviewId 重试 search_bank。若没有错题证据，不得编造或保存草稿。');
    if(p.reviewId!==checked.id)bad('检索须引用本请求真实有效的 reviewId');
    const r=dispatcher.dispatch(actor,'homework_build','search_bank',{assignmentId:checked.result.assignmentId,difficulties:p.difficulties,concepts:p.concepts},{classId});
    const availableByDifficulty=Object.fromEntries(['基础','中等','困难'].map(k=>[k,r.questions.filter(q=>q.difficulty===k).length]));
    return {...r,reviewId:checked.id,availableByDifficulty,quotas:quotaContract(workflowQuotas(db,classId)),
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
    const bank=previous.find(s=>s.ok&&s.tool==='homework_build'&&s.action==='search_bank');
    const fromBank=bank?.result.questions?.length>0;
    const listed=new Map((bank?.result.questions??[]).map(q=>[q.bankId,q]));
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
    if(variants.size<2) bad('分层草稿至少需要两个独立变体（base 为共有题）');
    // This uses the real existing save handler: class quotas, goal IDs, unique
    // prompts, per-paper quotas, independent storage limit, and difficulty requirements are checked before any draft insert.
    return dispatcher.dispatch(actor,'homework_build','save_draft',
      {title:p.title,unit:checked.result.unit,mode:'reinforcement',items},{classId});
  }
  bad('自动流程只允许讲评查询和保存分层草稿，不允许发布或其他工具');
}
