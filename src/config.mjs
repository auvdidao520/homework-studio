// 出题配额配置（I-08）：配额是配置数据，不是代码常量。
// 默认值在此；教师可按班级覆盖（存 settings 表 quotas:<classId>）。
export const DEFAULT_QUOTAS = {
  total: 8, // 按目标练默认题量
  minItems: 8, // 一份作业题量下限
  maxItems: 60, // 题量上限
  difficultyMix: { '基础': 4, '中等': 3, '困难': 1 },
  typeMix: {},
};

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const quotaKeys = ['total','minItems','maxItems','difficultyMix','typeMix'];

function mergeQuotaOverrides(override) {
  return {
    ...DEFAULT_QUOTAS,
    ...override,
    difficultyMix: { ...DEFAULT_QUOTAS.difficultyMix, ...(override.difficultyMix ?? {}) },
    typeMix: { ...DEFAULT_QUOTAS.typeMix, ...(override.typeMix ?? {}) },
  };
}

// Keep old records unchanged and report corruption explicitly to the editor.
export function getQuotaState(db, classId) {
  let override = {}, parseError = '';
  if (classId) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(`quotas:${classId}`);
    if (row) {
      try { override = JSON.parse(row.value); }
      catch { parseError = '历史配额无法解析，请检查后重新保存'; }
    }
  }
  const errors = parseError ? [parseError] : validateQuotas(override);
  const typeMixInvalid=record(override)&&Object.hasOwn(override,'typeMix')&&typeMixErrors(override.typeMix).length>0;
  return { quotas: mergeQuotaOverrides(record(override) ? override : {}), errors, typeMixInvalid };
}
export function getQuotas(db,classId) {
  const {quotas,errors}=getQuotaState(db,classId);
  if(errors.length)throw new QuotaValidationError('班级配额无效，请在配额设置中修正：'+errors.join('；'));
  return quotas;
}

// Preserve the existing per-draft shallow override semantics, but validate
// both the explicit fields and the actual fully effective frozen snapshot.
export function getDraftQuotas(db,classId,override={}) {
  const base=getQuotas(db,classId);
  const errors=validateQuotaFields(override);
  if(errors.length)throw new QuotaValidationError(errors.join('；'));
  const effective={...base,...Object.fromEntries(Object.entries(override).filter(([,value])=>value!==undefined))};
  const effectiveErrors=validateQuotaFields(effective);
  if(effectiveErrors.length)throw new QuotaValidationError(effectiveErrors.join('；'));
  return effective;
}

const intIn = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

function typeMixErrors(mix) {
  if(!record(mix))return ['题型配比须为一组数值'];
  return Object.entries(mix).filter(([,v])=>!intIn(v,0,60)).map(([k])=>`题型配比 ${k} 须为 0–60 的整数`);
}

function validateQuotaFields(quotas) {
  const errors = [];
  if (!record(quotas)) return ['配额须为一组数值'];
  for (const key of Object.keys(quotas)) if (!quotaKeys.includes(key)) errors.push('未知配额字段 '+key);
  if (quotas.total !== undefined && !intIn(quotas.total, 1, 60)) errors.push('总题量须为 1–60 的整数');
  if (quotas.minItems !== undefined && !intIn(quotas.minItems, 1, 60)) errors.push('题量下限须为 1–60 的整数');
  if (quotas.maxItems !== undefined && !intIn(quotas.maxItems, 1, 60)) errors.push('题量上限须为 1–60 的整数');
  if (intIn(quotas.minItems, 1, 60) && intIn(quotas.maxItems, 1, 60) && quotas.minItems > quotas.maxItems) {
    errors.push('题量下限不可超过上限');
  }
  if (intIn(quotas.total, 1, 60) && intIn(quotas.minItems, 1, 60) && intIn(quotas.maxItems, 1, 60)
    && (quotas.total < quotas.minItems || quotas.total > quotas.maxItems)) {
    errors.push('总题量须在题量上下限之间');
  }
  if (quotas.difficultyMix !== undefined) {
    const mix = quotas.difficultyMix;
    if (!mix || typeof mix !== 'object' || Array.isArray(mix)) errors.push('难度配比须为一组数值');
    else for (const [k, v] of Object.entries(mix)) {
      if (!['基础', '中等', '困难'].includes(k)) errors.push(`难度配比不含 ${k}`);
      else if (!intIn(v, 0, 60)) errors.push(`难度配比 ${k} 须为 0–60 的整数`);
    }
  }
  if (quotas.typeMix !== undefined) errors.push(...typeMixErrors(quotas.typeMix));
  return errors;
}

// PUT replaces the stored override, rather than patching the previous one.
export function validateQuotas(override) {
  const errors=validateQuotaFields(override);
  return errors.length ? errors : validateQuotaFields(mergeQuotaOverrides(override));
}

export class QuotaValidationError extends Error {}

// 登录限流配置（I-37）：同一「账号+来源」连续失败达 maxFailures 次，
// 锁定 lockMs；失败计数只在 windowMs 窗口内累计，登录成功即清零。
export const LOGIN_THROTTLE = {
  maxFailures: 5,
  windowMs: 10 * 60 * 1000,
  lockMs: 5 * 60 * 1000,
};

export function setQuotas(db, classId, quotas) {
  const errors=validateQuotas(quotas);
  if(errors.length) throw new QuotaValidationError(errors.join('；'));
  const clean=Object.fromEntries(quotaKeys.filter(k=>Object.hasOwn(quotas,k)&&quotas[k]!==undefined).map(k=>[k,quotas[k]]));
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(`quotas:${classId}`, JSON.stringify(clean));
  return mergeQuotaOverrides(clean);
}
