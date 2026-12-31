// /build 构建分层作业（I-08）：context / plan / save_draft / revise_classification。
// 分层落在变体上：同一份草稿可有多个 variant（题集子集、难度配比、支持不同），
// 发布时按变体绑到收件人（I-09）。配额是生成目标，不是最终分类；
// 每题保留原分类与最终分类，计分用最终分类。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import { getQuotaState, getDraftQuotas, QuotaValidationError } from './config.mjs';
import { getCurrentCriteria, listGoals, canUseGoal, draftScopeIssue } from './criteria.mjs';
import { isClassTeacher } from './accounts.mjs';
import {paperItemCounts,variantKeyValid} from './variants.mjs';
import {searchCuratedBank} from './curated-bank.mjs';
import {masteryDifficulty} from './difficulty.mjs';
import {bindPersonalDraft,validatePersonalStudent} from './draft-recipient-scope.mjs';

const now = () => new Date().toISOString();
const normPrompt = (s) => String(s).normalize('NFKC').replace(/\s+/g, '').trim();

function requireClass(ctx) {
  if (!ctx.classId) throw new ToolError('invalid_params', '缺少班级范围 classId');
  if (!isClassTeacher(ctx.db, ctx.classId, ctx.actor.id)) throw new ToolError('forbidden', '无权操作该班级');
  return ctx.classId;
}

function buildContext(ctx, { unit, mode = 'by_goal' }) {
  const classId = requireClass(ctx);
  const criteria = getCurrentCriteria(ctx.db, unit,ctx.actor.id);
  const goals = listGoals(ctx.db, unit,ctx.actor.id);
  // 可复用原题：本班已发布作业的题目快照（只有题面与分类，无学生作答数据）
  const reusableItems = ctx.db.prepare(
    `SELECT ai.prompt, ai.item_type, ai.difficulty, ai.exam_method, ai.hint, ai.goal_id
     FROM assignment_items ai JOIN assignments a ON a.id = ai.assignment_id
     WHERE a.class_id = ? AND a.teacher_id=? AND (? = '' OR a.unit = ?) ORDER BY a.published_at DESC LIMIT 200`,
  ).all(classId,ctx.actor.id,unit,unit);
  const quotaState=getQuotaState(ctx.db,classId);
  const result = {
    unit, mode,
    criteriaVersion: criteria ? { id: criteria.id, version: criteria.version, content: criteria.content } : null,
    goals,
    quotas: quotaState.quotas,
    ...(quotaState.errors.length?{quotaWarning:'班级配额无效，请先修正：'+quotaState.errors.join('；')}:{}),
  };
  // 综合试卷不使用个人学情：不返回任何学生维度数据；原题仅在强化学习模式返回
  if (mode === 'reinforcement') result.reusableItems = reusableItems.map(row=>({...row,
    goal_id:canUseGoal(ctx.db,row.goal_id,unit,ctx.actor.id)?row.goal_id:null}));
  return result;
}

function validatedDraftQuotas(ctx,classId,override) {
  try{return getDraftQuotas(ctx.db,classId,override);}
  catch(e){if(e instanceof QuotaValidationError)throw new ToolError('invalid_params','草稿配额校验未通过：'+e.message);throw e;}
}

function buildPlan(ctx, { mode, quotas: quotasOverride, tierPlan }) {
  const classId = requireClass(ctx);
  const quotas = validatedDraftQuotas(ctx,classId,quotasOverride);
  const variants = (tierPlan?.length ? tierPlan : [{ key: 'base', support: {} }]).map((v) => {
    const total = v.total ?? quotas.total;
    const mix = v.difficultyMix ?? quotas.difficultyMix;
    const sum = Object.values(mix).reduce((a, b) => a + b, 0) || 1;
    const difficultyCounts = {};
    let assigned = 0;
    const keys = Object.keys(mix);
    keys.forEach((k, i) => {
      const n = i === keys.length - 1 ? total - assigned : Math.round((mix[k] / sum) * total);
      difficultyCounts[k] = n;
      assigned += n;
    });
    return { key: v.key, support: v.support ?? {}, total, difficultyCounts };
  });
  return { mode, quotas, variants };
}

export const MAX_HINT_LENGTH = 2000;
import {MAX_REFERENCE_ANSWER_LENGTH} from './limits.mjs';
export {MAX_REFERENCE_ANSWER_LENGTH} from './limits.mjs';
// Storage is not the size of any student's paper. Up to three entirely
// independent 60-question tiers fit even with no shared base questions.
export const MAX_DRAFT_ITEMS = 180;

// One classification contract for creation, editing, and publication.
function classificationErrors(it, label) {
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const errors = [];
  if (!text(it.itemType)) errors.push(label+'缺题型分类');
  const difficulty=masteryDifficulty(it.difficulty);
  if (!difficulty) errors.push(label+'难度须为基础、中等、困难或对应英文 easy、medium、hard（不含首尾空格）');
  if (it.examMethod != null && typeof it.examMethod !== 'string') errors.push(label+'考法须为文字');
  if (difficulty === 'hard' && !text(it.examMethod))
    errors.push(label+'为难题，须带考法类别');
  return errors;
}

export function validateItems(items, quotas) {
  const errors = [];
  if (!Array.isArray(items) || items.length === 0) return ['题目列表为空'];
  if(items.length>MAX_DRAFT_ITEMS) return [`草稿存储题量超过上限 ${MAX_DRAFT_ITEMS}`];
  for(const [i,it] of items.entries()) {
    if(!it||typeof it!=='object'||(Object.hasOwn(it,'variantKey')&&it.variantKey!==undefined&&!variantKeyValid(it.variantKey)))
      errors.push(`第 ${i+1} 题变体须为非空字符串`);
  }
  if(errors.length) return errors;
  for(const {variant,count} of paperItemCounts(items)) {
    if(count<quotas.minItems) errors.push(`变体 ${variant} 实际题量 ${count} 低于下限 ${quotas.minItems}`);
    if(count>quotas.maxItems) errors.push(`变体 ${variant} 实际题量 ${count} 超过上限 ${quotas.maxItems}`);
  }
  const seen = new Map();
  items.forEach((it, i) => {
    const label = `第 ${i + 1} 题`;
    if (!it.prompt || !String(it.prompt).trim()) errors.push(`${label}题面为空`);
    errors.push(...classificationErrors(it, label));
    if (it.hint !== undefined && it.hint !== null && (typeof it.hint !== 'string' || it.hint.length > MAX_HINT_LENGTH)) {
      errors.push(`${label}提示须为 ${MAX_HINT_LENGTH} 字以内的文字`);
    }
    if(it.referenceAnswer!==undefined&&it.referenceAnswer!==null&&(typeof it.referenceAnswer!=='string'||it.referenceAnswer.length>MAX_REFERENCE_ANSWER_LENGTH))errors.push(`${label}参考答案须为 ${MAX_REFERENCE_ANSWER_LENGTH} 字以内的文字`);
    const key = normPrompt(it.prompt ?? '');
    if (key && seen.has(key)) errors.push(`${label}与第 ${seen.get(key) + 1} 题题面重复`);
    if (key) seen.set(key, i);
  });
  return errors;
}

// Validate actual frozen storage columns, not caller-supplied classification
// metadata or mutable class quotas; existing historical rows are never rewritten.
export function validateFrozenDraftItems(rows, quotas) {
  if(!Number.isSafeInteger(quotas?.minItems)||!Number.isSafeInteger(quotas?.maxItems)||quotas.minItems<1||quotas.maxItems<quotas.minItems)
    return ['冻结题量配额无效'];
  return validateItems(rows.map(it => ({
    prompt: it.prompt, itemType: it.item_type, difficulty: it.difficulty,
    examMethod: it.exam_method, variantKey: it.variant_key,
    hint: it.hint, referenceAnswer: it.reference_answer,
  })), quotas);
}

function saveDraft(ctx, { title, unit = '', items, mode = 'by_goal', quotas: quotasOverride, personalStudentId }) {
  const classId = requireClass(ctx);
  if((mode==='personalized')!==(personalStudentId!==undefined))throw new ToolError('invalid_params','个人草稿模式与收件学生必须同时提供');
  const personal=mode==='personalized'?validatePersonalStudent(ctx.db,ctx.actor.id,classId,personalStudentId):null;
  if(personal)mode='reinforcement';
  const quotas = validatedDraftQuotas(ctx,classId,quotasOverride);
  const errors = validateItems(items, quotas);
  if (errors.length) {
    throw new ToolError('invalid_draft', `草稿校验未通过：${errors.join('；')}`);
  }
  // goalId 校验（I-41）：不存在的目标在落库前拦下，返回 400 参数错误而非外键 500
  items.forEach((it, i) => {
    if (it.goalId === undefined || it.goalId === null) return;
    if (!canUseGoal(ctx.db,it.goalId,unit,ctx.actor.id))
      throw new ToolError('invalid_params', `第 ${i + 1} 题的目标不存在、非当前单元或无权使用`);
  });
  const criteria = unit ? getCurrentCriteria(ctx.db, unit,ctx.actor.id) : null;
  const draft = { id: randomUUID(), status: 'draft' };
  const t = now();
  ctx.db.exec('BEGIN');
  try {
    ctx.db.prepare(
      `INSERT INTO drafts (id, class_id, teacher_id, title, unit, mode, status, quotas, criteria_version_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?, 'draft', ?, ?, ?, ?)`,
    ).run(draft.id, classId, ctx.actor.id, title, unit, mode,
      JSON.stringify(quotas), criteria?.id ?? null, t, t);
    const insert = ctx.db.prepare(
      `INSERT INTO draft_items (id, draft_id, ordinal, variant_key, prompt, item_type, difficulty, exam_method, hint, reference_answer, goal_id, original_classification, final_classification)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    items.forEach((it, i) => {
      const classification = JSON.stringify({
        itemType: it.itemType, difficulty: it.difficulty, examMethod: it.examMethod ?? null,
      });
      insert.run(randomUUID(), draft.id, i + 1, it.variantKey ?? 'base', it.prompt,
        it.itemType, it.difficulty, it.examMethod ?? null, String(it.hint ?? ''), String(it.referenceAnswer ?? ''), it.goalId ?? null,
        classification, classification);
    });
    if(personal)bindPersonalDraft(ctx.db,draft.id,personal);
    ctx.db.exec('COMMIT');
  } catch (e) {
    ctx.db.exec('ROLLBACK');
    throw e;
  }
  return { draftId: draft.id, status: 'draft', itemCount: items.length, published: false, ...(personal?{personalStudentId:personal.studentId}:{}) };
}

// Teacher-only full revision. Keep the draft id and frozen criteria/quotas;
// preserve prior content and original classifications for existing items.
export function reviseDraftContent(ctx,{draftId,expectedRevision,title,items}) {
  const db=ctx.db;
  const draft=db.prepare('SELECT * FROM drafts WHERE id=?').get(draftId);
  if(!draft) throw new ToolError('not_found','草稿不存在');
  if(draft.teacher_id!==ctx.actor.id||!isClassTeacher(db,draft.class_id,ctx.actor.id)||(ctx.classId&&draft.class_id!==ctx.classId)) throw new ToolError('forbidden','无权编辑此草稿');
  if(draft.status!=='draft') throw new ToolError('invalid_state','已发布草稿不可修改');
  const criteriaIssue=draftScopeIssue(db,draft,[],ctx.actor.id);
  if(criteriaIssue)throw new ToolError('invalid_params',criteriaIssue);
  if(!Number.isSafeInteger(expectedRevision)||expectedRevision!==draft.revision) throw new ToolError('stale_draft','草稿已被其他页面修改，请重新打开后再保存');
  if(typeof title!=='string'||!title.trim()||title.length>120||(!Array.isArray(items)||items.length>MAX_DRAFT_ITEMS)) throw new ToolError('invalid_params','请输入正确的作业标题和题目');
  const oldRows=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(draft.id);
  const ids=new Map(oldRows.map(it=>[it.id,it])),seen=new Set();
  const normalized=items.map((it,i)=>{
    const bad=()=>{throw new ToolError('invalid_params','第 '+(i+1)+' 题字段或题目ID无效');};
    if(!it||typeof it!=='object'||Array.isArray(it)||Object.keys(it).some(k=>!['id','prompt','itemType','difficulty','examMethod','hint','referenceAnswer','variantKey','goalId'].includes(k)))bad();
    if(it.id!==undefined&&(!ids.has(it.id)||seen.has(it.id)))bad();
    if(it.id)seen.add(it.id);
    for(const [key,limit] of Object.entries({prompt:8000,itemType:80,difficulty:80,variantKey:32,examMethod:500,hint:MAX_HINT_LENGTH,referenceAnswer:MAX_REFERENCE_ANSWER_LENGTH}))
      if(it[key]!==undefined&&(typeof it[key]!=='string'||it[key].length>limit))bad();
    if(!it.variantKey||!variantKeyValid(it.variantKey))bad();
    if(it.goalId!==undefined&&it.goalId!==null&&it.goalId!==''&&!canUseGoal(db,it.goalId,draft.unit,ctx.actor.id))
      throw new ToolError('invalid_params','第 '+(i+1)+' 题的目标不存在、非当前单元或无权使用');
    return {...it,prompt:it.prompt?.trim(),goalId:it.goalId||null};
  });
  const scopeIssue=draftScopeIssue(db,draft,normalized,ctx.actor.id);
  if(scopeIssue)throw new ToolError('invalid_params',scopeIssue);
  const errors=validateItems(normalized,JSON.parse(draft.quotas));
  if(errors.length) throw new ToolError('invalid_draft','草稿校验未通过：'+errors.join('；'));
  const time=now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO draft_revisions(draft_id,revision,snapshot,created_at) VALUES(?,?,?,?)')
      .run(draft.id,draft.revision,JSON.stringify({draft,items:oldRows}),time);
    const update=db.prepare('UPDATE draft_items SET ordinal=?,variant_key=?,prompt=?,item_type=?,difficulty=?,exam_method=?,hint=?,reference_answer=?,goal_id=?,final_classification=? WHERE draft_id=? AND id=?');
    const insert=db.prepare('INSERT INTO draft_items(id,draft_id,ordinal,variant_key,prompt,item_type,difficulty,exam_method,hint,reference_answer,goal_id,original_classification,final_classification) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for(const old of oldRows) if(!seen.has(old.id)) db.prepare('DELETE FROM draft_items WHERE draft_id=? AND id=?').run(draft.id,old.id);
    normalized.forEach((it,i)=>{
      const classification=JSON.stringify({itemType:it.itemType,difficulty:it.difficulty,examMethod:it.examMethod||null});
      const fields=[i+1,it.variantKey,it.prompt,it.itemType,it.difficulty,it.examMethod||null,it.hint||'',it.referenceAnswer||'',it.goalId];
      if(it.id)update.run(...fields,classification,draft.id,it.id);
      else insert.run(randomUUID(),draft.id,...fields,classification,classification);
    });
    db.prepare("UPDATE drafts SET title=?,revision=revision+1,updated_at=? WHERE id=? AND status='draft'").run(title.trim(),time,draft.id);
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  return {draftId:draft.id,status:'draft',revision:draft.revision+1,itemCount:normalized.length,published:false};
}

function reviseClassification(ctx, { draftId, itemId, classification }) {
  const db=ctx.db,time=now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const draft = ctx.db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
    if (!draft) throw new ToolError('not_found', '草稿不存在');
    if (draft.teacher_id !== ctx.actor.id || !isClassTeacher(db,draft.class_id,ctx.actor.id) || (ctx.classId&&draft.class_id!==ctx.classId))
      throw new ToolError('forbidden','无权修改此班级草稿');
    if (draft.status !== 'draft') throw new ToolError('invalid_state', '已发布草稿不可改分类');
    const item = ctx.db.prepare('SELECT * FROM draft_items WHERE id = ? AND draft_id = ?').get(itemId, draftId);
    if (!item) throw new ToolError('not_found', '题目不存在');
    const final = {
      itemType: classification.itemType ?? item.item_type,
      difficulty: classification.difficulty ?? item.difficulty,
      examMethod: classification.examMethod ?? item.exam_method,
    };
    const errors=classificationErrors(final,'题目');
    if(errors.length) throw new ToolError('invalid_draft','草稿校验未通过：'+errors.join('；'));
    const originalClassification=JSON.parse(item.original_classification);
    const snapshotRows=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(draft.id);
    const scopeIssue=draftScopeIssue(db,draft,snapshotRows,ctx.actor.id);
    if(scopeIssue)throw new ToolError('invalid_params',scopeIssue);
    db.prepare('INSERT INTO draft_revisions(draft_id,revision,snapshot,created_at) VALUES(?,?,?,?)')
      .run(draft.id,draft.revision,JSON.stringify({draft,items:snapshotRows}),time);
    db.prepare('UPDATE draft_items SET final_classification = ?, item_type = ?, difficulty = ?, exam_method = ? WHERE id = ?')
      .run(JSON.stringify(final), final.itemType, final.difficulty, final.examMethod, itemId);
    db.prepare('UPDATE drafts SET revision=revision+1,updated_at=? WHERE id=?').run(time,draftId);
    db.exec('COMMIT');
    return { itemId, originalClassification, finalClassification: final };
  }catch(e){db.exec('ROLLBACK');throw e;}
}

function deleteDraft(ctx, { draftId }) {
  const db = ctx.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
    if (!draft) throw new ToolError('not_found', '草稿不存在');
    if (draft.teacher_id !== ctx.actor.id || !isClassTeacher(db, draft.class_id, ctx.actor.id) ||
        (ctx.classId != null && draft.class_id !== ctx.classId))
      throw new ToolError('forbidden', '无权删除他人草稿或其他班级草稿');
    if (draft.status !== 'draft') throw new ToolError('invalid_state', '已发布草稿不可删除');
    db.prepare('DELETE FROM draft_items WHERE draft_id = ?').run(draftId);
    db.prepare('DELETE FROM settings WHERE key = ?').run('personal-draft:' + draftId);
    const deleted = db.prepare("DELETE FROM drafts WHERE id = ? AND status = 'draft'").run(draftId);
    if (deleted.changes !== 1) throw new ToolError('invalid_state', '草稿状态已变更，未删除');
    db.exec('COMMIT');
    return { draftId, deleted: true };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function buildHandlers() {
  return {
    homework_build: {
      context: buildContext,
      search_bank: searchCuratedBank,
      plan: buildPlan,
      save_draft: saveDraft,
      revise_classification: reviseClassification,
      delete_draft: deleteDraft,
    },
  };
}
