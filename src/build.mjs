// /build 构建分层作业（I-08）：context / plan / save_draft / revise_classification。
// 分层落在变体上：同一份草稿可有多个 variant（题集子集、难度配比、支持不同），
// 发布时按变体绑到收件人（I-09）。配额是生成目标，不是最终分类；
// 每题保留原分类与最终分类，计分用最终分类。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import { getQuotas } from './config.mjs';
import { getCurrentCriteria, listGoals } from './criteria.mjs';
import { isClassTeacher } from './accounts.mjs';

const now = () => new Date().toISOString();
const normPrompt = (s) => String(s).normalize('NFKC').replace(/\s+/g, '').trim();

function requireClass(ctx) {
  if (!ctx.classId) throw new ToolError('invalid_params', '缺少班级范围 classId');
  if (!isClassTeacher(ctx.db, ctx.classId, ctx.actor.id)) throw new ToolError('forbidden', '无权操作该班级');
  return ctx.classId;
}

function buildContext(ctx, { unit, mode = 'by_goal' }) {
  const classId = requireClass(ctx);
  const criteria = getCurrentCriteria(ctx.db, unit);
  const goals = listGoals(ctx.db, unit);
  // 可复用原题：本班已发布作业的题目快照（只有题面与分类，无学生作答数据）
  const reusableItems = ctx.db.prepare(
    `SELECT ai.prompt, ai.item_type, ai.difficulty, ai.exam_method, ai.hint, ai.goal_id
     FROM assignment_items ai JOIN assignments a ON a.id = ai.assignment_id
     WHERE a.class_id = ? AND (? = '' OR a.unit = ?) ORDER BY a.published_at DESC LIMIT 200`,
  ).all(classId, unit, unit);
  const result = {
    unit, mode,
    criteriaVersion: criteria ? { id: criteria.id, version: criteria.version, content: criteria.content } : null,
    goals,
    quotas: getQuotas(ctx.db, classId),
  };
  // 综合试卷不使用个人学情：不返回任何学生维度数据；原题仅在强化学习模式返回
  if (mode === 'reinforcement') result.reusableItems = reusableItems;
  return result;
}

function buildPlan(ctx, { mode, quotas: quotasOverride, tierPlan }) {
  const classId = requireClass(ctx);
  const quotas = { ...getQuotas(ctx.db, classId), ...(quotasOverride ?? {}) };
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
// Storage is not the size of any student's paper. Up to three entirely
// independent 60-question tiers fit even with no shared base questions.
export const MAX_DRAFT_ITEMS = 180;

export function paperItemCounts(items) {
  const counts=new Map();
  for(const item of items) {
    const variant=item?.variantKey??'base';
    counts.set(variant,(counts.get(variant)??0)+1);
  }
  const base=counts.get('base')??0;
  const tiers=[...counts].filter(([key])=>key!=='base');
  // Base-only papers retain their old behavior. When named tiers exist, base
  // rows are common to those complete tiers; do not count shared rows twice
  // toward independent storage, or apply the tier quota to the shared subset.
  return tiers.length?tiers.map(([variant,count])=>({variant,count:base+count})):
    [{variant:'base',count:base}];
}

export function validateItems(items, quotas) {
  const errors = [];
  if (!Array.isArray(items) || items.length === 0) return ['题目列表为空'];
  if(items.length>MAX_DRAFT_ITEMS) return [`草稿存储题量超过上限 ${MAX_DRAFT_ITEMS}`];
  for(const {variant,count} of paperItemCounts(items)) {
    if(count<quotas.minItems) errors.push(`变体 ${variant} 实际题量 ${count} 低于下限 ${quotas.minItems}`);
    if(count>quotas.maxItems) errors.push(`变体 ${variant} 实际题量 ${count} 超过上限 ${quotas.maxItems}`);
  }
  const seen = new Map();
  items.forEach((it, i) => {
    const label = `第 ${i + 1} 题`;
    if (!it.prompt || !String(it.prompt).trim()) errors.push(`${label}题面为空`);
    if (!it.itemType) errors.push(`${label}缺题型分类`);
    if (!it.difficulty) errors.push(`${label}缺难度分类`);
    if (it.difficulty === '困难' && !it.examMethod) errors.push(`${label}为难题，须带考法类别`);
    if (it.hint !== undefined && it.hint !== null && (typeof it.hint !== 'string' || it.hint.length > MAX_HINT_LENGTH)) {
      errors.push(`${label}提示须为 ${MAX_HINT_LENGTH} 字以内的文字`);
    }
    const key = normPrompt(it.prompt ?? '');
    if (key && seen.has(key)) errors.push(`${label}与第 ${seen.get(key) + 1} 题题面重复`);
    if (key) seen.set(key, i);
  });
  return errors;
}

function saveDraft(ctx, { title, unit = '', items, mode = 'by_goal', quotas: quotasOverride }) {
  const classId = requireClass(ctx);
  const quotas = { ...getQuotas(ctx.db, classId), ...(quotasOverride ?? {}) };
  const errors = validateItems(items, quotas);
  if (errors.length) {
    throw new ToolError('invalid_draft', `草稿校验未通过：${errors.join('；')}`);
  }
  // goalId 校验（I-41）：不存在的目标在落库前拦下，返回 400 参数错误而非外键 500
  items.forEach((it, i) => {
    if (it.goalId === undefined || it.goalId === null) return;
    const exists = ctx.db.prepare('SELECT 1 FROM goals WHERE id = ?').get(it.goalId);
    if (!exists) throw new ToolError('invalid_params', `第 ${i + 1} 题的目标不存在`);
  });
  const criteria = unit ? getCurrentCriteria(ctx.db, unit) : null;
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
      `INSERT INTO draft_items (id, draft_id, ordinal, variant_key, prompt, item_type, difficulty, exam_method, hint, goal_id, original_classification, final_classification)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    items.forEach((it, i) => {
      const classification = JSON.stringify({
        itemType: it.itemType, difficulty: it.difficulty, examMethod: it.examMethod ?? null,
      });
      insert.run(randomUUID(), draft.id, i + 1, it.variantKey ?? 'base', it.prompt,
        it.itemType, it.difficulty, it.examMethod ?? null, String(it.hint ?? ''), it.goalId ?? null,
        classification, classification);
    });
    ctx.db.exec('COMMIT');
  } catch (e) {
    ctx.db.exec('ROLLBACK');
    throw e;
  }
  return { draftId: draft.id, status: 'draft', itemCount: items.length, published: false };
}

function reviseClassification(ctx, { draftId, itemId, classification }) {
  const draft = ctx.db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  if (!draft) throw new ToolError('not_found', '草稿不存在');
  if (draft.teacher_id !== ctx.actor.id) throw new ToolError('forbidden', '无权修改他人草稿');
  if (draft.status !== 'draft') throw new ToolError('invalid_state', '已发布草稿不可改分类');
  const item = ctx.db.prepare('SELECT * FROM draft_items WHERE id = ? AND draft_id = ?').get(itemId, draftId);
  if (!item) throw new ToolError('not_found', '题目不存在');
  const final = {
    itemType: classification.itemType ?? item.item_type,
    difficulty: classification.difficulty ?? item.difficulty,
    examMethod: classification.examMethod ?? item.exam_method,
  };
  ctx.db.prepare('UPDATE draft_items SET final_classification = ?, item_type = ?, difficulty = ?, exam_method = ? WHERE id = ?')
    .run(JSON.stringify(final), final.itemType, final.difficulty, final.examMethod, itemId);
  return {
    itemId,
    originalClassification: JSON.parse(item.original_classification),
    finalClassification: final,
  };
}

function deleteDraft(ctx, { draftId }) {
  const draft = ctx.db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  if (!draft) throw new ToolError('not_found', '草稿不存在');
  if (draft.teacher_id !== ctx.actor.id) throw new ToolError('forbidden', '无权删除他人草稿');
  if (draft.status !== 'draft') throw new ToolError('invalid_state', '已发布草稿不可删除');
  ctx.db.exec('BEGIN');
  try {
    ctx.db.prepare('DELETE FROM draft_items WHERE draft_id = ?').run(draftId);
    ctx.db.prepare('DELETE FROM drafts WHERE id = ?').run(draftId);
    ctx.db.exec('COMMIT');
  } catch (e) {
    ctx.db.exec('ROLLBACK');
    throw e;
  }
  return { draftId, deleted: true };
}

export function buildHandlers() {
  return {
    homework_build: {
      context: buildContext,
      plan: buildPlan,
      save_draft: saveDraft,
      revise_classification: reviseClassification,
      delete_draft: deleteDraft,
    },
  };
}
