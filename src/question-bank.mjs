// 题库（I-25）：教师出题时的选题来源。题目为真实题目内容（高等数学 A1），
// 经 scripts/import-question-bank.mjs 显式导入，不在运行时自动播种。
// 导入幂等：按归一化题面去重，重复导入不产生副本；已入库且提示为空的
// 题目，导入时会按内置提示补填（I-28），已有提示不被覆盖。
import { randomUUID } from 'node:crypto';
import { ToolError } from './tools/dispatch.mjs';
import {MAX_REFERENCE_ANSWER_LENGTH} from './limits.mjs';
import { PYTHON_NESTED_LOOP_SEED } from './python-question-seed.mjs';
import { LEETCODE_SEED } from './leetcode-question-seed.mjs';
export { LEETCODE_BANK_UNIT, LEETCODE_BANK_SOURCE, LEETCODE_SEED } from './leetcode-question-seed.mjs';
export { PYTHON_BANK_UNIT, PYTHON_BANK_SOURCE, PYTHON_NESTED_LOOP_SEED } from './python-question-seed.mjs';

const now = () => new Date().toISOString();
const normPrompt = (p) => String(p ?? '').trim().replace(/\s+/g, ' ');

// 首批题库：高等数学 A1（同济上册第一至五章范围）
// 每题带一条提示（分层支持层）：只给方向、不直接给答案。
export const QUESTION_BANK_SEED = [
  // 函数与极限
  { unit: '函数与极限', prompt: '求极限 lim(x→0) (e^x − 1 − x) / x²', itemType: '计算', difficulty: '基础', hint: '把 e^x 展到二阶：e^x ≈ 1 + x + x²/2' },
  { unit: '函数与极限', prompt: '求极限 lim(x→∞) (3x² − 2x + 1) / (5x² + x − 4)', itemType: '计算', difficulty: '基础', hint: '分子分母同除以最高次 x²' },
  { unit: '函数与极限', prompt: '求极限 lim(x→0) (sin x − x) / x³', itemType: '计算', difficulty: '中等', hint: 'sin x 展到三阶：sin x ≈ x − x³/6' },
  { unit: '函数与极限', prompt: '求极限 lim(x→0) (1 − cos x) / (x · ln(1 + x))', itemType: '计算', difficulty: '中等', hint: '1 − cos x ~ x²/2，ln(1 + x) ~ x' },
  { unit: '函数与极限', prompt: '求极限 lim(x→0) (a^x − 1) / x（a > 0 且 a ≠ 1）', itemType: '计算', difficulty: '中等', hint: '把 a^x 写成 e^{x ln a} 再用等价无穷小' },
  { unit: '函数与极限', prompt: '求函数 f(x) = (x² − 1) / (x − 1) 在 x = 1 处的极限，并讨论 f 在 x = 1 处的连续性', itemType: '解答', difficulty: '基础', hint: '先约分：(x² − 1)/(x − 1) = x + 1（x ≠ 1）' },
  { unit: '函数与极限', prompt: '求极限 lim(x→0+) x^x', itemType: '计算', difficulty: '困难', examMethod: '指数化与重要极限', hint: '取对数：x^x = e^{x ln x}，先求 x ln x 的极限' },
  { unit: '函数与极限', prompt: '设 x₁ = √2，xₙ₊₁ = √(2 + xₙ)（n ≥ 1），证明数列 {xₙ} 收敛并求其极限', itemType: '证明', difficulty: '困难', examMethod: '单调有界准则', hint: '先用数学归纳法证单调有界，再设极限为 A 解方程' },
  // 导数与微分
  { unit: '导数与微分', prompt: '求函数 y = x³ · e^x 的导数', itemType: '计算', difficulty: '基础', hint: '乘积求导法则：(uv)′ = u′v + uv′' },
  { unit: '导数与微分', prompt: '求函数 y = ln(1 + x²) 的导数', itemType: '计算', difficulty: '基础', hint: '复合函数求导：外层 ln u，内层 1 + x²' },
  { unit: '导数与微分', prompt: '求曲线 y = x³ − 3x 在点 (1, −2) 处的切线方程', itemType: '解答', difficulty: '基础', hint: '先求导得切线斜率，再用点斜式' },
  { unit: '导数与微分', prompt: '设 y 由方程 xy + e^y = 1 所确定，求 dy/dx', itemType: '计算', difficulty: '中等', hint: '两边对 x 求导，把 y 看作 x 的函数' },
  { unit: '导数与微分', prompt: '求函数 y = (sin x)^x（sin x > 0）的导数', itemType: '计算', difficulty: '中等', hint: '取对数化为 x ln(sin x) 再求导' },
  { unit: '导数与微分', prompt: '设曲线由参数方程 x = t − sin t，y = 1 − cos t 给出，求 t = π/2 处的 dy/dx 与 d²y/dx²', itemType: '计算', difficulty: '中等', hint: 'dy/dx = (dy/dt)/(dx/dt)，二阶导再对 x 求一次导' },
  { unit: '导数与微分', prompt: '求函数 y = x² · e^x 的 20 阶导数 y^(20)', itemType: '计算', difficulty: '困难', examMethod: '莱布尼茨公式', hint: '莱布尼茨公式：(x²·e^x)^(20) 只需 x² 的 0、1、2 阶导' },
  // 中值定理与导数应用
  { unit: '中值定理与导数应用', prompt: '验证函数 f(x) = x² − 2x 在区间 [0, 2] 上满足罗尔定理的条件，并求出定理中的 ξ', itemType: '解答', difficulty: '基础', hint: '先验连续可导与端点值相等，再解 f′(ξ) = 0' },
  { unit: '中值定理与导数应用', prompt: '求函数 f(x) = x³ − 3x² + 1 的单调区间与极值', itemType: '解答', difficulty: '中等', hint: '先求导、找驻点，再列表看导数符号' },
  { unit: '中值定理与导数应用', prompt: '用拉格朗日中值定理证明：当 x > 0 时，ln(1 + x) > x / (1 + x)', itemType: '证明', difficulty: '中等', hint: '对 ln(1 + x) 在 [0, x] 上用拉格朗日中值定理' },
  { unit: '中值定理与导数应用', prompt: '求极限 lim(x→0) (tan x − x) / (x − sin x)', itemType: '计算', difficulty: '中等', hint: '分子分母都展到三阶，或两次洛必达' },
  { unit: '中值定理与导数应用', prompt: '证明方程 x⁵ + x − 1 = 0 在区间 (0, 1) 内有唯一的实根', itemType: '证明', difficulty: '困难', examMethod: '零点定理与单调性', hint: '零点定理证存在，单调性证唯一' },
  { unit: '中值定理与导数应用', prompt: '设 f(x) 在 [0, 1] 上连续、在 (0, 1) 内可导，且 f(0) = f(1) = 0，证明存在 ξ ∈ (0, 1)，使 f′(ξ) + f(ξ) = 0', itemType: '证明', difficulty: '困难', examMethod: '辅助函数法', hint: '构造辅助函数 F(x) = e^x·f(x)，对它用罗尔定理' },
  // 不定积分
  { unit: '不定积分', prompt: '求不定积分 ∫ (3x² − 2/x + e^x) dx', itemType: '计算', difficulty: '基础', hint: '逐项积分：幂函数、1/x 与 e^x 都是基本积分' },
  { unit: '不定积分', prompt: '求不定积分 ∫ x · e^(x²) dx', itemType: '计算', difficulty: '基础', hint: '凑微分：x dx = (1/2)d(x²)' },
  { unit: '不定积分', prompt: '求不定积分 ∫ sin²x dx', itemType: '计算', difficulty: '基础', hint: '先降幂：sin²x = (1 − cos 2x)/2' },
  { unit: '不定积分', prompt: '求不定积分 ∫ x · ln x dx', itemType: '计算', difficulty: '中等', hint: '分部积分：把 x 留作 dv 的部分' },
  { unit: '不定积分', prompt: '求不定积分 ∫ dx / (x² + 4x + 5)', itemType: '计算', difficulty: '中等', hint: '先配方：x² + 4x + 5 = (x + 2)² + 1，再凑 arctan' },
  { unit: '不定积分', prompt: '求不定积分 ∫ e^x · sin x dx', itemType: '计算', difficulty: '困难', examMethod: '分部积分循环法', hint: '分部积分两次，循环后移项解出' },
  // 定积分
  { unit: '定积分', prompt: '计算定积分 ∫₀¹ (x² + 1) dx', itemType: '计算', difficulty: '基础', hint: '先求原函数，再用牛顿—莱布尼茨公式' },
  { unit: '定积分', prompt: '设 F(x) = ∫₀^x e^(−t²) dt，求 F′(x)', itemType: '计算', difficulty: '基础', hint: '变上限积分求导：上限代入被积函数' },
  { unit: '定积分', prompt: '计算定积分 ∫₀^π x · sin x dx', itemType: '计算', difficulty: '中等', hint: '分部积分：u 取 x，dv 取 sin x dx' },
  { unit: '定积分', prompt: '计算定积分 ∫₁^e (ln x) / x dx', itemType: '计算', difficulty: '中等', hint: '凑微分：(ln x)′ = 1/x，令 t = ln x' },
  { unit: '定积分', prompt: '求由曲线 y = x² 与直线 y = x 所围成图形的面积', itemType: '解答', difficulty: '中等', hint: '先求交点定积分限，面积 = ∫(上 − 下)dx' },
  { unit: '定积分', prompt: '计算定积分 ∫₀^(π/2) ln(sin x) dx', itemType: '计算', difficulty: '困难', examMethod: '对称性与区间再现公式', hint: '令 I 为所求积分，用 x → π/2 − x 对称与区间再现' },
];

export function importQuestionBank(db, items = QUESTION_BANK_SEED) {
  const existing = new Map(
    db.prepare('SELECT prompt, hint FROM question_bank WHERE owner_teacher_id IS NULL').all()
      .map((r) => [normPrompt(r.prompt), r.hint ?? '']),
  );
  const insert = db.prepare(
    'INSERT INTO question_bank (id, unit, prompt, item_type, difficulty, exam_method, hint, created_at) VALUES (?,?,?,?,?,?,?,?)',
  );
  const backfill = db.prepare("UPDATE question_bank SET hint = ? WHERE prompt = ? AND owner_teacher_id IS NULL AND reference_answer = ''");
  let added = 0;
  let backfilled = 0;
  db.exec('BEGIN');
  try {
    for (const q of items) {
      const key = normPrompt(q.prompt);
      if (!key) continue;
      if (!existing.has(key)) {
        existing.set(key, q.hint ?? '');
        insert.run(randomUUID(), q.unit ?? '', q.prompt, q.itemType, q.difficulty, q.examMethod ?? null, q.hint ?? '', now());
        added += 1;
      } else if ((q.hint ?? '') && !existing.get(key)) {
        // 已入库但提示为空：按内置提示补填；已有提示不覆盖
        backfill.run(q.hint, q.prompt);
        existing.set(key, q.hint);
        backfilled += 1;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { added, total: existing.size, backfilled };
}

// Explicit opt-in. Unlike the legacy hint-backfill importer, never change an
// existing row, even if a teacher created a matching prompt with empty hints.
// Only these exact curated seed rows get an automatic workflow source marker.
export function importPythonQuestionBank(db) { return importCuratedBank(db,PYTHON_NESTED_LOOP_SEED); }
export function importLeetCodeQuestionBank(db) { return importCuratedBank(db,LEETCODE_SEED); }

function importCuratedBank(db,seed) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = new Set(db.prepare('SELECT prompt FROM question_bank WHERE owner_teacher_id IS NULL').all().map(r=>normPrompt(r.prompt)));
    const insert = db.prepare('INSERT INTO question_bank (id,unit,prompt,item_type,difficulty,exam_method,hint,created_at,reference_answer,source,concept) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    let added = 0;
    for (const q of seed) {
      const key = normPrompt(q.prompt);
      if (existing.has(key)) continue;
      insert.run(randomUUID(),q.unit,q.prompt,q.itemType,q.difficulty,q.examMethod,q.hint,now(),q.referenceAnswer,q.source,q.concept);
      existing.add(key);
      added++;
    }
    db.exec('COMMIT');
    return {added,total:existing.size,backfilled:0};
  } catch(e) {db.exec('ROLLBACK');throw e;}
}

// ---- 界面管理（I-31）：教师在出题页增改删题库题目 ----
// 去重口径与导入一致：按归一化题面判重，重复题面不允许第二条。
// 删除只删题库行；已发布作业的题目是快照（assignment_items），不受影响。
function validateQuestion(q) {
  if(q?.referenceAnswer!==undefined&&(typeof q.referenceAnswer!=='string'||q.referenceAnswer.length>MAX_REFERENCE_ANSWER_LENGTH))
    throw new ToolError('invalid_params',`参考答案须为 ${MAX_REFERENCE_ANSWER_LENGTH} 字以内的文字`);
  const clean = {
    unit: String(q?.unit ?? '').trim(),
    prompt: String(q?.prompt ?? '').trim(),
    itemType: String(q?.itemType ?? '').trim(),
    difficulty: String(q?.difficulty ?? '').trim(),
    examMethod: String(q?.examMethod ?? '').trim() || null,
    hint: String(q?.hint ?? '').trim(),
    referenceAnswer: String(q?.referenceAnswer ?? '').trim(),
  };
  if (!clean.prompt) throw new ToolError('invalid_params', '题面不能为空');
  if (!clean.itemType) throw new ToolError('invalid_params', '题型不能为空');
  if (!clean.difficulty) throw new ToolError('invalid_params', '难度不能为空');
  if (clean.difficulty === '困难' && !clean.examMethod) {
    throw new ToolError('invalid_params', '困难题须带考法类别');
  }
  return clean;
}


export function curatedSeedForUnit(unit) {
  return [PYTHON_NESTED_LOOP_SEED,LEETCODE_SEED].find(seed=>seed[0]?.unit===unit)??[];
}
export function isCuratedSeed(row) {
  if(!row||row.owner_teacher_id)return false;
  return curatedSeedForUnit(row.unit).some(s=>s.source===row.source&&s.unit===row.unit&&s.prompt===row.prompt&&s.itemType===row.item_type&&s.difficulty===row.difficulty&&
      (s.examMethod??null)===row.exam_method&&(s.hint??'')===row.hint&&(s.referenceAnswer??'')===row.reference_answer&&s.concept===row.concept);
}
function publicLegacy(row) {return !row.owner_teacher_id&&!row.reference_answer&&!row.source;}
function canRead(row,teacherId) {
  return !!row&&(row.owner_teacher_id?row.owner_teacher_id===teacherId:publicLegacy(row)||isCuratedSeed(row));
}
function canEdit(row,teacherId) {
  return !!row&&(row.owner_teacher_id?row.owner_teacher_id===teacherId:publicLegacy(row));
}
function visibleRows(db,teacherId) {
  return db.prepare('SELECT * FROM question_bank WHERE owner_teacher_id IS NULL OR owner_teacher_id=? ORDER BY unit,difficulty,prompt')
    .all(teacherId??null).filter(row=>canRead(row,teacherId));
}
function requireTeacher(db,teacherId) {
  if(typeof teacherId!=='string'||!db.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher'").get(teacherId))
    throw new ToolError('forbidden','仅教师可以管理个人题库');
}
function assertPromptUnique(db,teacherId,prompt,excludeId=null) {
  if(visibleRows(db,teacherId).some(r=>r.id!==excludeId&&normPrompt(r.prompt)===normPrompt(prompt)))
    throw new ToolError('invalid_params','题库已有相同题面');
}
function rowToQuestion(r) {
  return {
    id:r.id,unit:r.unit,prompt:r.prompt,itemType:r.item_type,difficulty:r.difficulty,examMethod:r.exam_method,
    hint:r.hint??'',referenceAnswer:r.reference_answer??'',source:r.source??'',concept:r.concept??'',
    personal:!!r.owner_teacher_id,editable:!isCuratedSeed(r),
  };
}
export function createQuestion(db,q,teacherId) {
  requireTeacher(db,teacherId);
  const clean=validateQuestion(q);
  assertPromptUnique(db,teacherId,clean.prompt);
  const id=randomUUID();
  db.prepare('INSERT INTO question_bank (id,unit,prompt,item_type,difficulty,exam_method,hint,created_at,reference_answer,owner_teacher_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id,clean.unit,clean.prompt,clean.itemType,clean.difficulty,clean.examMethod,clean.hint,now(),clean.referenceAnswer,teacherId);
  return rowToQuestion(db.prepare('SELECT * FROM question_bank WHERE id=?').get(id));
}

export function updateQuestion(db,id,q,teacherId) {
  requireTeacher(db,teacherId);
  const row=db.prepare('SELECT * FROM question_bank WHERE id=?').get(id);
  if(!canRead(row,teacherId)) throw new ToolError('not_found','题目不存在');
  if(!canEdit(row,teacherId)) throw new ToolError('forbidden','合成公共素材不可编辑，请在草稿中改编');
  const clean=validateQuestion(q);
  // Historical public entries remain editable, but reference answers must
  // not be introduced to public shared storage by a teacher.
  if(!row.owner_teacher_id&&clean.referenceAnswer)
    throw new ToolError('forbidden','公共题的私人参考答案请在个人题目或草稿中录入');
  if(normPrompt(clean.prompt)!==normPrompt(row.prompt))assertPromptUnique(db,teacherId,clean.prompt,id);
  db.prepare("UPDATE question_bank SET unit=?,prompt=?,item_type=?,difficulty=?,exam_method=?,hint=?,reference_answer=?,source='',concept='' WHERE id=?")
    .run(clean.unit,clean.prompt,clean.itemType,clean.difficulty,clean.examMethod,clean.hint,
      q.referenceAnswer===undefined&&row.prompt===clean.prompt?row.reference_answer:clean.referenceAnswer,id);
  return rowToQuestion(db.prepare('SELECT * FROM question_bank WHERE id=?').get(id));
}
export function deleteQuestion(db,id,teacherId) {
  requireTeacher(db,teacherId);
  const row=db.prepare('SELECT * FROM question_bank WHERE id=?').get(id);
  if(!canRead(row,teacherId)) throw new ToolError('not_found','题目不存在');
  if(!canEdit(row,teacherId)) throw new ToolError('forbidden','合成公共素材不可删除');
  db.prepare('DELETE FROM question_bank WHERE id=?').run(id);
  return {deleted:id};
}
export function listQuestionBank(db,{unit,difficulty,q}={},teacherId=null) {
  return visibleRows(db,teacherId).filter(r=>(!unit||r.unit===unit)&&(!difficulty||r.difficulty===difficulty)&&(!q||r.prompt.includes(q))).map(rowToQuestion);
}
