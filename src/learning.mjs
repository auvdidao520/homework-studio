// 学情与掌握参考分（I-11）：全平台唯一一套规则——以 classroom-mastery
// 的 evaluateMastery 为引擎（按批计分、衰减、稳定性状态），旧
// learning-diagnosis 的「按目标汇总」由引擎的 stage/stability 文本承担，
// 两套口径就此合并为一套（旧文件随旧试点在 I-15 归档）。
// 口径：只认首次正式作答（initial 提交），订正不计分；无可计分题时
// 参考分为 null（空），不是 0；参考分是课堂规则，不是课标等级。
import { evaluateMastery } from './classroom-mastery.mjs';

const DIFFICULTY_MAP = { '基础': 'easy', '中等': 'medium', '困难': 'hard', easy: 'easy', medium: 'medium', hard: 'hard' };
const RESULT_MAP = { correct: 'met', wrong: 'gap' }; // partial 等不计分（引擎 usable 过滤）

function learningScope(scope={}) {
  const {teacherId=null,classId=null}=scope;
  if((teacherId===null)!==(classId===null))throw new Error('Incomplete learning scope');
  return teacherId===null?{sql:'',args:[]}:{sql:' AND a.teacher_id=? AND a.class_id=?',args:[teacherId,classId]};
}
export function collectGoalRows(db, studentId, goalId, scope={}) {
  const filter=learningScope(scope);
  const subs = db.prepare(
    `SELECT s.id,s.received_at FROM submissions s JOIN assignments a ON a.id=s.assignment_id
     WHERE s.student_id=? AND s.kind='initial'${filter.sql} ORDER BY s.received_at,s.rowid`,
  ).all(studentId,...filter.args);
  const seq = new Map(subs.map((s, i) => [s.id, i + 1]));
  const rows = db.prepare(
    `SELECT an.id AS answer_id, an.text, an.submission_id, s.assignment_id, s.received_at,
            ai.id AS item_id, ai.prompt, ai.difficulty, ai.exam_method, ai.ordinal, a.title
     FROM answers an
     JOIN submissions s ON s.id = an.submission_id
     JOIN assignments a ON a.id = s.assignment_id
     JOIN assignment_items ai ON ai.id = an.assignment_item_id
     WHERE s.student_id = ? AND s.kind = 'initial' AND ai.goal_id = ?${filter.sql}
     ORDER BY s.received_at, ai.ordinal`,
  ).all(studentId, goalId,...filter.args);
  return rows.map((r) => {
    const j = db.prepare(
      `SELECT verdict FROM judgments WHERE answer_id = ?
       ORDER BY (source = 'teacher') DESC, created_at DESC, rowid DESC LIMIT 1`,
    ).get(r.answer_id);
    return {
      difficulty: DIFFICULTY_MAP[r.difficulty] ?? '',
      family: r.exam_method ?? '',
      round: 1,
      original: r.text,
      result: RESULT_MAP[j?.verdict] ?? 'unjudged',
      item_key: r.item_id,
      prompt: r.prompt,
      assignment_id: r.assignment_id,
      submission_id: seq.get(r.submission_id) ?? 0,
      position: r.ordinal,
      submitted_at: r.received_at,
      title: r.title,
      firstIssue: null,
    };
  });
}

export function learningForStudent(db, studentId, { goalId = null,teacherId=null,classId=null } = {}) {
  const goals = goalId
    ? db.prepare('SELECT * FROM goals WHERE id = ?').all(goalId)
    : db.prepare('SELECT * FROM goals ORDER BY created_at').all();
  const result = [];
  for (const goal of goals) {
    const rows = collectGoalRows(db, studentId, goal.id,{teacherId,classId});
    if (!rows.length) continue;
    const evaluation = evaluateMastery(rows);
    result.push({
      goalId: goal.id, goalName: goal.name, unit: goal.unit,
      score: evaluation.score, // 无可计分题时为 null（空），不是 0
      state: evaluation.state,
      stage: evaluation.stage,
      stability: evaluation.stability,
      audit: evaluation.audit,
    });
  }
  return result;
}
