// Connector 0.2 has no dynamic function registration. A versioned invocation
// envelope is consumed only at the authenticated reply boundary; its genuine
// dispatched result is returned as a new, explicitly service-authored event.
import { ToolError } from './tools/dispatch.mjs';
export const MAX_STEPS = 4;
export const CALL_TYPE = 'homework.tool_call';
const bad = message => { throw new ToolError('invalid_workflow',message); };
const object = v => v!==null && typeof v==='object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).every(k=>keys.includes(k));
const short = (v,n) => typeof v==='string' && v.length>0 && v.length<=n;
const clip = (v,n) => typeof v==='string'?v.slice(0,n):'';
export function workflowCall(text) {
  try { const p=JSON.parse(text); return object(p)&&p.type===CALL_TYPE?p:null; } catch { return null; }
}

export function executeWorkflow(db, dispatcher, actor, classId, steps, call) {
  if (!exact(call,['type','version','tool','action','params'])||call.version!==1||!short(call.tool,60)||!short(call.action,60)||!object(call.params)) bad('无效教学工具协议');
  const p=call.params;
  const name=call.tool+'.'+call.action;
  const previous = steps.filter(s=>s.status==='done').map(s=>({id:s.result_id,...JSON.parse(s.result_json)}));
  const checked=previous.find(s=>s.ok && s.tool==='homework_check' && s.action==='review_summary');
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
    const items=r.items.slice(0,60).map(i=>({itemId:i.itemId,ordinal:i.ordinal,prompt:clip(i.prompt,120),
      promptTruncated:i.prompt.length>120,goalId:i.goalId??null,answeredCount:i.answeredCount,
      wrongCount:i.wrongCount,partialCount:i.partialCount,blank:i.blank,pending:i.pending,unjudgeable:i.unjudgeable}));
    return {assignmentId:r.assignmentId,title:clip(r.title,120),unit:r.unit,recipientCount:r.recipientCount,
      submittedCount:r.submittedCount,items,itemsTruncated:r.items.length>items.length,
      goals:context.goals.filter(g=>items.some(i=>i.goalId===g.id)).map(g=>({id:g.id,name:clip(g.name,120)})),
      quotas:{total:context.quotas.total,minItems:context.quotas.minItems,maxItems:context.quotas.maxItems,
        difficultyMix:Object.fromEntries(['基础','中等','困难'].map(k=>[k,context.quotas.difficultyMix[k]]))}};
  }
  if(name==='homework_build.save_draft') {
    if(!checked||!exact(p,['reviewId','title','items'])||p.reviewId!==checked.id||!short(p.title,120)||
      !Array.isArray(p.items)||!p.items.length||p.items.length>60) bad('保存前须引用同一请求的有效讲评结果');
    const source=new Map(checked.result.items.filter(i=>i.wrongCount+i.partialCount>0).map(i=>[i.itemId,i]));
    if(!source.size) bad('讲评未发现已判错题，不能声称按错题生成');
    const variants=new Set();
    const current=dispatcher.dispatch(actor,'homework_check','review_summary',{assignmentId:checked.result.assignmentId},{classId});
    const currentItems=new Map(current.items.map(i=>[i.itemId,i]));
    const items=p.items.map(i=>{
      if(!exact(i,['prompt','itemType','difficulty','examMethod','hint','goalId','variantKey','sourceItemId'])||
        !short(i.prompt,2000)||!short(i.itemType,40)||!['基础','中等','困难'].includes(i.difficulty)||
        !short(i.variantKey,32)||!/^[-_a-zA-Z0-9]+$/.test(i.variantKey)||
        (i.hint!==undefined&&(typeof i.hint!=='string'||i.hint.length>500))||
        (i.examMethod!==undefined&&!short(i.examMethod,120))) bad('题目字段或分层变体无效');
      const evidence=source.get(i.sourceItemId);
      const fresh=currentItems.get(i.sourceItemId);
      if(!evidence||!fresh||fresh.wrongCount+fresh.partialCount<=0||fresh.goalId!==evidence.goalId||
        (i.goalId!==undefined&&i.goalId!==evidence.goalId)) bad('题目未引用本次已判错题或观察目标不一致');
      if(i.variantKey!=='base') variants.add(i.variantKey);
      const {sourceItemId,...item}=i;
      return {...item,goalId:evidence.goalId};
    });
    if(variants.size<2) bad('分层草稿至少需要两个独立变体（base 为共有题）');
    const currentContext=dispatcher.dispatch(actor,'homework_build','context',{unit:checked.result.unit,mode:'reinforcement'},{classId});
    for(const key of variants) {
      const count=items.filter(i=>i.variantKey==='base'||i.variantKey===key).length;
      if(count<currentContext.quotas.minItems||count>currentContext.quotas.maxItems) bad('每个分层卷面的实际题量须符合班级上下限');
    }
    // This uses the real existing save handler: class quotas, goal IDs, unique
    // prompts, and difficulty requirements are checked before any draft insert.
    return dispatcher.dispatch(actor,'homework_build','save_draft',
      {title:p.title,unit:checked.result.unit,mode:'reinforcement',items},{classId});
  }
  bad('自动流程只允许讲评查询和保存分层草稿，不允许发布或其他工具');
}
