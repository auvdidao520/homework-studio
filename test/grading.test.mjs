import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { gradingHandlers, applyTeacherCorrection, getEffectiveJudgment, failTask, retryTask } from '../src/grading.mjs';
import { submitAnswers,setRevisionOpen } from '../src/submissions.mjs';

function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1] = A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw' }]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers()] });
  const ctx = { classId: cls.id };
  const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础' }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, ctx);
  const pub = d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, ctx);
  const paper = db.prepare('SELECT * FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub.assignmentId);
  return { db, t, cls, s1, d, ctx, pub, paper };
}

test('G1 断模型不挡收答：提交立即回执，非空题进待批、空白不进', () => {
  const { db, s1, pub, paper } = fixture();
  const answers = { [paper[0].id]: '设书包 x 元，列式 3x+5=50', [paper[1].id]: '   ' };
  const receipt = submitAnswers(db, s1.id, pub.assignmentId, answers);
  assert.ok(receipt.submissionId);
  assert.equal(receipt.queuedCount, 1);
  const tasks = db.prepare('SELECT * FROM ai_tasks').all();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'pending');
});

test('G2 fetch_pending 附冻结判据；record_judgment 逐字引文才落库', () => {
  const { db, t, d, ctx, s1, pub, paper } = fixture();
  submitAnswers(db, s1.id, pub.assignmentId, { [paper[0].id]: '3x+5=50，解得 x=15' });
  const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].criteria.content, { rules: ['列式完整'] });
  const ok = d.dispatch(t, 'homework_check', 'record_judgment',
    { answerId: tasks[0].answerId, verdict: 'correct', evidenceQuote: '3x+5=50' }, ctx);
  assert.equal(ok.recorded, true);
  assert.equal(getEffectiveJudgment(db, tasks[0].answerId).verdict, 'correct');
});

test('G3 伪造引文落不了库：只落暂无法判断', () => {
  const { db, t, d, ctx, s1, pub, paper } = fixture();
  submitAnswers(db, s1.id, pub.assignmentId, { [paper[0].id]: '随便写点什么' });
  const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
  const r = d.dispatch(t, 'homework_check', 'record_judgment',
    { answerId: tasks[0].answerId, verdict: 'wrong', evidenceQuote: '原文里根本没有的话', cause: '列式错误' }, ctx);
  assert.equal(r.recorded, false);
  assert.equal(r.unjudgeable, true);
  const eff = getEffectiveJudgment(db, tasks[0].answerId);
  assert.equal(eff.verdict, 'unjudgeable');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM judgments WHERE verdict = 'wrong'").get().n, 0);
});

test('G4 教师改判后，迟到的自动判断不覆盖；失败任务可重试', () => {
  const { db, t, d, ctx, s1, pub, paper } = fixture();
  submitAnswers(db, s1.id, pub.assignmentId, { [paper[0].id]: '答案文本 abc' });
  const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
  const answerId = tasks[0].answerId;
  applyTeacherCorrection(db, { teacherId: t.id, answerId, verdict: 'wrong', reason: '教师核对：列式漏条件' });
  const late = d.dispatch(t, 'homework_check', 'record_judgment',
    { answerId, verdict: 'correct', evidenceQuote: '答案文本' }, ctx);
  assert.equal(late.recorded, false);
  assert.equal(late.reason, 'teacher_corrected');
  assert.equal(getEffectiveJudgment(db, answerId).verdict, 'wrong');
  // 失败/重试：初次作答已经完成，通过实际开放订正创建下一轮任务。
  setRevisionOpen(db,t.id,pub.assignmentId,true);
  submitAnswers(db, s1.id, pub.assignmentId, { [paper[1].id]: '第二题作答 xyz' },{kind:'revision'});
  const second = db.prepare('SELECT * FROM ai_tasks WHERE status = ?').all('pending')[0];
  failTask(db, second.answer_id, '模型超时');
  assert.equal(db.prepare('SELECT status FROM ai_tasks WHERE answer_id = ?').get(second.answer_id).status, 'failed');
  retryTask(db, second.answer_id);
  assert.equal(db.prepare('SELECT status FROM ai_tasks WHERE answer_id = ?').get(second.answer_id).status, 'pending');
});

test('持久通知故障回滚整份提交，重试只存一份作答与通知',()=>{
  const {db,s1,t,pub,paper}=fixture();
  const answers={[paper[0].id]:'待批作答'},key='durable-notification-test-key';
  db.exec("CREATE TRIGGER fail_notification BEFORE INSERT ON notifications WHEN NEW.type='submission_received' BEGIN SELECT RAISE(ABORT,'notification unavailable'); END");
  assert.throws(()=>submitAnswers(db,s1.id,pub.assignmentId,answers,{requestKey:key}),/notification unavailable/);
  for(const table of ['submissions','answers','ai_tasks'])assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0);
  db.exec('DROP TRIGGER fail_notification');
  const receipt=submitAnswers(db,s1.id,pub.assignmentId,answers,{requestKey:key});
  const again=submitAnswers(db,s1.id,pub.assignmentId,answers,{requestKey:key});
  assert.equal(again.submissionId,receipt.submissionId);
  assert.equal(db.prepare('SELECT count(*) n FROM submissions').get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM notifications WHERE user_id=? AND type='submission_received'").get(t.id).n,1);
});