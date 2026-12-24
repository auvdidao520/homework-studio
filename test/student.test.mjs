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
import { setRevisionOpen } from '../src/submissions.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw-t' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1, s2] = A.importStudents(db, t.id, cls.id, [
    { username: 's1', displayName: '学生甲', password: 'pw-s1' },
    { username: 's2', displayName: '学生乙', password: 'pw-s2' },
  ]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const ctx = { classId: cls.id };
  const items = Array.from({ length: 12 }, (_, i) => ({
    prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础', variantKey: i<8 ? 'base' : 'support',
  }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, ctx);
  const pub = d.dispatch(t, 'homework_assign', 'publish', {
    draftId: draft.draftId,
    recipients: [
      { studentId: s1.id, variantKey: 'base' },
      { studentId: s2.id, variantKey: 'support', support: { hints: true } },
    ],
  }, ctx);
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, t, cls, s1, s2, d, ctx, pub, server, base };
}

async function call(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('ST1 学生独立走完：登录 → 待完成 → 只见自己变体 → 提交回执', async () => {
  const fx = await fixture();
  const login = await call(fx.base, '/api/login', { method: 'POST', body: { username: 's2', password: 'pw-s2' } });
  assert.equal(login.status, 200);
  const token = login.data.token;
  const list = await call(fx.base, '/api/student/assignments', { token });
  assert.equal(list.data.assignments.length, 1);
  assert.equal(list.data.assignments[0].submitted, false);
  const detail = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}`, { token });
  // support 变体学生：完整 base 8 题 + support 专属 4 题 = 12 题，但变体标记为 support
  assert.equal(detail.data.variantKey, 'support');
  assert.deepEqual(detail.data.support, { hints: true });
  const answers = {};
  for (const item of detail.data.items) answers[item.id] = `作答 ${item.ordinal}`;
  const submit = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}/submit`,
    { method: 'POST', token, body: { answers } });
  assert.equal(submit.status, 200);
  assert.ok(submit.data.receipt.submissionId);
  const list2 = await call(fx.base, '/api/student/assignments', { token });
  assert.equal(list2.data.assignments[0].submitted, true);
  // base 变体学生只见合法完整 base 8 题
  const login1 = await call(fx.base, '/api/login', { method: 'POST', body: { username: 's1', password: 'pw-s1' } });
  const detail1 = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}`, { token: login1.data.token });
  assert.equal(detail1.data.items.length, 8);
  fx.server.close();
});

test('ST2 看反馈 → 订正：批改后学生见判断；订正须开放，看过提示不算独立', async () => {
  const fx = await fixture();
  const login = await call(fx.base, '/api/login', { method: 'POST', body: { username: 's1', password: 'pw-s1' } });
  const token = login.data.token;
  const detail = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}`, { token });
  const item0 = detail.data.items[0];
  await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}/submit`,
    { method: 'POST', token, body: { answers: { [item0.id]: '列式 3x+5=50' } } });
  // 教师侧管线批改
  const { tasks } = fx.d.dispatch(fx.t, 'homework_check', 'fetch_pending', {}, fx.ctx);
  fx.d.dispatch(fx.t, 'homework_check', 'record_judgment',
    { answerId: tasks[0].answerId, verdict: 'wrong', evidenceQuote: '列式 3x', cause: '列式漏条件' }, fx.ctx);
  const detail2 = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}`, { token });
  const judged = detail2.data.rounds[0].answers.find((a) => a.itemId === item0.id);
  assert.equal(judged.judgment.verdict, 'wrong');
  assert.equal(judged.judgment.cause, '列式漏条件');
  // 未开放订正时提交被拒
  const early = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}/submit`,
    { method: 'POST', token, body: { answers: { [item0.id]: '订正 3x+5=50' }, kind: 'revision' } });
  assert.equal(early.status, 400);
  // 开放后可订正，hintSeen 落库
  setRevisionOpen(fx.db, fx.t.id, fx.pub.assignmentId, true);
  const rev = await call(fx.base, `/api/student/assignments/${fx.pub.assignmentId}/submit`,
    { method: 'POST', token, body: { answers: { [item0.id]: '订正 3x+5=50' }, kind: 'revision', hintSeen: true } });
  assert.equal(rev.status, 200);
  const revRow = fx.db.prepare("SELECT * FROM submissions WHERE kind = 'revision'").get();
  assert.equal(revRow.hint_seen, 1);
  fx.server.close();
});

test('ST3 未登录/教师账号进学生端被拒；页面与样式可取', async () => {
  const fx = await fixture();
  const noAuth = await call(fx.base, '/api/student/assignments');
  assert.equal(noAuth.status, 401);
  const teacherLogin = await call(fx.base, '/api/login', { method: 'POST', body: { username: 't', password: 'pw-t' } });
  const asTeacher = await call(fx.base, '/api/student/assignments', { token: teacherLogin.data.token });
  assert.equal(asTeacher.status, 403);
  const page = await fetch(`${fx.base}/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('学生端'));
  const css = await fetch(`${fx.base}/app.css`);
  assert.equal(css.status, 200);
  fx.server.close();
});
