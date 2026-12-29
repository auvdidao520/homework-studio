// 看板改判入口（I-23）：POST /api/teacher/correct 落更正链、跨教师拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { gradingHandlers } from '../src/grading.mjs';
import { checkHandlers } from '../src/check.mjs';
import { submitAnswers } from '../src/submissions.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw2' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1] = A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw' }]);
  const standard = C.createStandard(db, { title: '一元一次方程' });
  const goal = C.createGoal(db, { unit: '一元一次方程', name: '列式求解', kind: 'unit_target', standardId: standard.id });
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const ctx = { classId: cls.id };
  const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础', goalId: goal.id }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, ctx);
  const pub = d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, ctx);
  const rows = db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub.assignmentId);
  submitAnswers(db, s1.id, pub.assignmentId, { [rows[0].id]: '列式 3x' });
  const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
  for (const task of tasks) {
    d.dispatch(t, 'homework_check', 'record_judgment',
      { answerId: task.answerId, verdict: 'wrong', evidenceQuote: '列式 3x', cause: '列式漏条件' }, ctx);
  }
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return { db, t, cls, s1, server, base, pub, tok1: await login('t1', 'pw1'), tok2: await login('t2', 'pw2') };
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('C1 改判入口：抽屉同源数据改判后，详情里判断变教师改判且更正链 +1', async () => {
  const fx = await fixture();
  try {
    const detailPath = `/api/teacher/student-detail?classId=${fx.cls.id}&studentId=${fx.s1.id}&assignmentId=${fx.pub.assignmentId}`;
    const before = (await call(fx.base, 'GET', detailPath, fx.tok1)).data;
    const round = before.items[0].rounds.at(-1);
    assert.equal(round.judgment.verdict, 'wrong');
    const { status } = await call(fx.base, 'POST', '/api/teacher/correct', fx.tok1,
      { answerId: round.answerId, verdict: 'correct', reason: '复核后成立' });
    assert.equal(status, 200);
    const after = (await call(fx.base, 'GET', detailPath, fx.tok1)).data;
    const round2 = after.items[0].rounds.at(-1);
    assert.equal(round2.judgment.verdict, 'correct');
    assert.equal(round2.judgment.source, 'teacher');
    assert.equal(round2.corrections.length, 1);
    assert.equal(round2.corrections[0].reason, '复核后成立');
  } finally { fx.server.close(); }
});

test('C2 改判入口：他人作业改判被拒（forbidden）且不落库', async () => {
  const fx = await fixture();
  try {
    const detailPath = `/api/teacher/student-detail?classId=${fx.cls.id}&studentId=${fx.s1.id}&assignmentId=${fx.pub.assignmentId}`;
    const before = (await call(fx.base, 'GET', detailPath, fx.tok1)).data;
    const round = before.items[0].rounds.at(-1);
    const { status, data } = await call(fx.base, 'POST', '/api/teacher/correct', fx.tok2,
      { answerId: round.answerId, verdict: 'correct', reason: '越权' });
    assert.equal(status, 400);
    assert.equal(data.code, 'forbidden');
    const after = (await call(fx.base, 'GET', detailPath, fx.tok1)).data;
    assert.equal(after.items[0].rounds.at(-1).corrections.length, 0);
  } finally { fx.server.close(); }
});

test('CAS correction conflicts never mutate judgments, notifications or cross-class records',async()=>{
  const fx=await fixture();
  try{
    const path=`/api/teacher/student-detail?classId=${fx.cls.id}&studentId=${fx.s1.id}&assignmentId=${fx.pub.assignmentId}`;
    const current=(await call(fx.base,'GET',path,fx.tok1)).data.items[0].currentRound;
    assert.equal(current.judgment.source,'auto');
    assert.ok(current.judgment.id);
    const body={classId:fx.cls.id,answerId:current.answerId,expectedJudgmentId:current.judgment.id,verdict:'correct',reason:'revision'};
    const counts=()=>['judgments','corrections','notifications','ai_tasks'].map(t=>fx.db.prepare('SELECT count(*) n FROM '+t).get().n);
    const before=counts();
    const other=A.createClass(fx.db,fx.t.id,'另一班');
    assert.equal((await call(fx.base,'POST','/api/teacher/correct',fx.tok1,{...body,classId:other.id})).status,403);
    assert.equal((await call(fx.base,'POST','/api/teacher/correct',fx.tok2,body)).status,403);
    assert.equal((await call(fx.base,'POST','/api/teacher/correct',fx.tok1,{...body,expectedJudgmentId:null})).status,409);
    assert.equal((await call(fx.base,'POST','/api/teacher/correct',fx.tok1,{...body,expectedJudgmentId:[] })).status,400);
    assert.deepEqual(counts(),before);
    fx.db.exec("CREATE TRIGGER fail_first_correction BEFORE INSERT ON notifications WHEN NEW.type='judgment_corrected' BEGIN SELECT RAISE(ABORT,'first correction failure'); END;");
    assert.equal((await call(fx.base,'POST','/api/teacher/correct',fx.tok1,body)).status,500);
    assert.deepEqual(counts(),before);
    assert.equal(fx.db.prepare('SELECT superseded FROM judgments WHERE id=?').get(current.judgment.id).superseded,0);
    fx.db.exec('DROP TRIGGER fail_first_correction');
    // Both clients submit the same visible baseline; exactly one may win.
    const results=await Promise.all([call(fx.base,'POST','/api/teacher/correct',fx.tok1,body),call(fx.base,'POST','/api/teacher/correct',fx.tok1,{...body,verdict:'partial'})]);
    assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
    assert.equal(results.find(x=>x.status===409).data.code,'stale_judgment');
    const winner=results.find(x=>x.status===200).data;
    assert.equal(winner.judgment.id,winner.judgmentId);
    assert.equal(winner.correctedFrom,current.judgment.id);
    const after=counts();
    assert.deepEqual(after,[before[0]+1,before[1]+1,before[2]+1,before[3]]);
    assert.equal(fx.db.prepare('SELECT superseded FROM judgments WHERE id=?').get(current.judgment.id).superseded,1);
    const latest=(await call(fx.base,'GET',path,fx.tok1)).data.items[0].currentRound;
    assert.equal(latest.judgment.id,winner.judgmentId);
    // Notification failure is inside the same transaction: do not persist any
    // new correction, effective judgment or notification.
    fx.db.exec("CREATE TRIGGER fail_correction_notification BEFORE INSERT ON notifications WHEN NEW.type='judgment_corrected' BEGIN SELECT RAISE(ABORT,'test notification failure'); END;");
    const failed=await call(fx.base,'POST','/api/teacher/correct',fx.tok1,{...body,expectedJudgmentId:winner.judgmentId});
    assert.equal(failed.status,500);
    assert.deepEqual(counts(),after);
    assert.equal((await call(fx.base,'GET',path,fx.tok1)).data.items[0].currentRound.judgment.id,winner.judgmentId);
  }finally{fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});
