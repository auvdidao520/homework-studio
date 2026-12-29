// 会话历史回显（I-22）：GET /api/conversations/:id/messages 归属校验与顺序。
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
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw2' });
  const cls = A.createClass(db, t.id, '一班');
  A.importStudents(db,t.id,cls.id,[{username:'history-student',displayName:'Synthetic student',password:'pw'}]);
  // 让 /check 有可解析的已发布作业（空班时 review_summary 会抛错，工具消息不落库）
  const standard = C.createStandard(db, { title: '一元一次方程' });
  const goal = C.createGoal(db, { unit: '一元一次方程', name: '列式求解', kind: 'unit_target', standardId: standard.id });
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础', goalId: goal.id }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, { classId: cls.id });
  d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, { classId: cls.id });
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return { db, t, t2, cls, server, base, tok1: await login('t1', 'pw1'), tok2: await login('t2', 'pw2') };
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('H1 历史接口：发两条消息后按序读回（用户消息在前、工具结果在后）', async () => {
  const fx = await fixture();
  try {
    const { data: c } = await call(fx.base, 'POST', '/api/conversations', fx.tok1, { classId: fx.cls.id, title: '会话' });
    const cid = c.conversation.id;
    await call(fx.base, 'POST', `/api/conversations/${cid}/messages`, fx.tok1, { content: '先记一句' });
    await call(fx.base, 'POST', `/api/conversations/${cid}/messages`, fx.tok1, { content: '/check ' });
    const { status, data } = await call(fx.base, 'GET', `/api/conversations/${cid}/messages`, fx.tok1);
    assert.equal(status, 200);
    assert.equal(data.messages.length, 3);
    assert.equal(data.messages[0].role, 'user');
    assert.equal(data.messages[0].content, '先记一句');
    assert.equal(data.messages[1].role, 'user');
    assert.equal(data.messages[2].role, 'tool');
    const tool = JSON.parse(data.messages[2].content);
    assert.equal(tool.tool, 'homework_check');
    assert.ok(tool.result && typeof tool.result === 'object');
  } finally { fx.server.close(); }
});

test('H2 历史接口：别人的会话读不到（404）', async () => {
  const fx = await fixture();
  try {
    const { data: c } = await call(fx.base, 'POST', '/api/conversations', fx.tok1, { classId: fx.cls.id, title: '会话' });
    const { status } = await call(fx.base, 'GET', `/api/conversations/${c.conversation.id}/messages`, fx.tok2);
    assert.equal(status, 404);
  } finally { fx.server.close(); }
});
