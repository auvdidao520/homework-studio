// 站内通知（I-36）：四个事件各产生一条通知，只发相关人；标已读后未读清零。
// I-40 续：改判事件（N8/N9）——改判后只通知作答学生本人。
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
import { submitAnswers, setRevisionOpen } from '../src/submissions.mjs';
import { listNotifications, unreadCount } from '../src/notifications.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw2' });
  const cls = A.createClass(db, t.id, '一班');
  const cls2 = A.createClass(db, t2.id, '二班');
  const [s1, s2] = A.importStudents(db, t.id, cls.id, [
    { username: 's1', displayName: '学生甲', password: 'pw' },
    { username: 's2', displayName: '学生乙', password: 'pw' },
  ]);
  const [outsider] = A.importStudents(db, t2.id, cls2.id, [
    { username: 's9', displayName: '外班学生', password: 'pw' },
  ]);
  const standard = C.createStandard(db, { title: '一元一次方程' });
  const goal = C.createGoal(db, { unit: '一元一次方程', name: '列式求解', kind: 'unit_target', standardId: standard.id });
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const ctx = { classId: cls.id };
  const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础', goalId: goal.id }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, ctx);
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return {
    db, server, base, d, ctx, t, s1, s2, outsider, draftId: draft.draftId,
    tokT: await login('t1', 'pw1'), tokS: await login('s1', 'pw'), tokS2: await login('s2', 'pw'),
  };
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const ofType = (db, userId, type) => listNotifications(db, userId).notifications.filter((n) => n.type === type);

test('N1 发布事件：每名收件学生各得一条，外班学生与教师都没有', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    assert.ok(pub.assignmentId);
    for (const s of [fx.s1, fx.s2]) {
      const list = ofType(fx.db, s.id, 'assignment_published');
      assert.equal(list.length, 1);
      assert.equal(list[0].assignmentId, pub.assignmentId);
      assert.equal(unreadCount(fx.db, s.id), 1);
    }
    assert.equal(ofType(fx.db, fx.outsider.id, 'assignment_published').length, 0);
    assert.equal(unreadCount(fx.db, fx.t.id), 0);
  } finally { fx.server.close(); }
});

test('N2 提交事件：学生提交后教师得一条，学生本人不新增', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    const itemId = fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal LIMIT 1').get(pub.assignmentId).id;
    const before = unreadCount(fx.db, fx.s1.id);
    const sub = await call(fx.base, 'POST', `/api/student/assignments/${pub.assignmentId}/submit`, fx.tokS,
      { answers: { [itemId]: '列式 3x=12' }, kind: 'initial' });
    assert.equal(sub.status, 200);
    const list = ofType(fx.db, fx.t.id, 'submission_received');
    assert.equal(list.length, 1);
    assert.match(list[0].body, /学生甲/);
    assert.equal(unreadCount(fx.db, fx.s1.id), before, '提交不应给学生本人发通知');
  } finally { fx.server.close(); }
});

test('N3 批改完成事件：自动判断与教师手判各通知学生一次，迟到判断不重复发', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    const itemIds = fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub.assignmentId).map((r) => r.id);
    submitAnswers(fx.db, fx.s1.id, pub.assignmentId, { [itemIds[0]]: '答案甲', [itemIds[1]]: '答案乙' });
    const answers = fx.db.prepare(
      `SELECT an.id FROM answers an JOIN submissions s ON s.id = an.submission_id
       WHERE s.assignment_id = ? AND s.student_id = ? ORDER BY an.created_at,an.rowid`,
    ).all(pub.assignmentId, fx.s1.id);
    assert.equal(answers.length, 2);
    // 自动判断落库 → 一条
    const rec = fx.d.dispatch(fx.t, 'homework_check', 'record_judgment',
      { answerId: answers[0].id, verdict: 'wrong', evidenceQuote: '答案甲', cause: '列式漏条件' }, fx.ctx);
    assert.equal(rec.recorded, true);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_done').length, 1);
    // 教师手判 → 再一条
    const man = fx.d.dispatch(fx.t, 'homework_check', 'manual_judge',
      { answerId: answers[1].id, verdict: 'correct', cause: '' }, fx.ctx);
    assert.ok(man.judgmentId);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_done').length, 2);
    // 迟到的自动判断被手判拦下（recorded=false）→ 不再发
    const late = fx.d.dispatch(fx.t, 'homework_check', 'record_judgment',
      { answerId: answers[1].id, verdict: 'wrong', evidenceQuote: '答案乙', cause: 'x' }, fx.ctx);
    assert.equal(late.recorded, false);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_done').length, 2);
  } finally { fx.server.close(); }
});

test('N4 订正开放事件：开放时全体收件学生各得一条，关闭不发', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    setRevisionOpen(fx.db, fx.t.id, pub.assignmentId, false);
    assert.equal(ofType(fx.db, fx.s1.id, 'revision_open').length, 0);
    const opened = await call(fx.base, 'POST', `/api/teacher/assignments/${pub.assignmentId}/revision`, fx.tokT, { open: true });
    assert.equal(opened.status, 200);
    for (const s of [fx.s1, fx.s2]) {
      assert.equal(ofType(fx.db, s.id, 'revision_open').length, 1);
    }
    assert.equal(ofType(fx.db, fx.outsider.id, 'revision_open').length, 0);
    setRevisionOpen(fx.db, fx.t.id, pub.assignmentId, false);
    assert.equal(ofType(fx.db, fx.s1.id, 'revision_open').length, 1, '关闭订正不应再发通知');
  } finally { fx.server.close(); }
});

test('N5 标已读：全部标已读后未读清零，单条标已读只动那一条', async () => {
  const fx = await fixture();
  try {
    fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    setRevisionOpen(fx.db, fx.t.id,
      fx.db.prepare('SELECT id FROM assignments LIMIT 1').get().id, true);
    const list = await call(fx.base, 'GET', '/api/notifications', fx.tokS);
    assert.equal(list.status, 200);
    assert.equal(list.data.unreadCount, 2);
    assert.equal(list.data.notifications.length, 2);
    // 单条标已读
    const one = await call(fx.base, 'POST', '/api/notifications/read', fx.tokS, { id: list.data.notifications[0].id });
    assert.equal(one.data.marked, 1);
    assert.equal(one.data.unreadCount, 1);
    // 全部标已读 → 清零，列表仍在且都为已读
    const all = await call(fx.base, 'POST', '/api/notifications/read', fx.tokS, {});
    assert.equal(all.data.unreadCount, 0);
    const after = await call(fx.base, 'GET', '/api/notifications', fx.tokS);
    assert.equal(after.data.unreadCount, 0);
    assert.ok(after.data.notifications.every((n) => n.read));
  } finally { fx.server.close(); }
});

test('N6 越权不可见：他人看不到、也代标不了别人的通知', async () => {
  const fx = await fixture();
  try {
    fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    const mine = await call(fx.base, 'GET', '/api/notifications', fx.tokS);
    assert.equal(mine.data.notifications.length, 1);
    const targetId = mine.data.notifications[0].id;
    // 学生乙的列表里没有学生甲的通知
    const other = await call(fx.base, 'GET', '/api/notifications', fx.tokS2);
    assert.ok(!other.data.notifications.some((n) => n.id === targetId));
    // 学生乙拿学生甲的通知 id 标已读：不动分毫
    const sneak = await call(fx.base, 'POST', '/api/notifications/read', fx.tokS2, { id: targetId });
    assert.equal(sneak.data.marked, 0);
    assert.equal(unreadCount(fx.db, fx.s1.id), 1);
  } finally { fx.server.close(); }
});

test('N7 未登录访问通知接口为 401', async () => {
  const fx = await fixture();
  try {
    assert.equal((await call(fx.base, 'GET', '/api/notifications', null)).status, 401);
    assert.equal((await call(fx.base, 'POST', '/api/notifications/read', null, {})).status, 401);
  } finally { fx.server.close(); }
});

test('N8 改判事件（I-40）：改判后作答学生收到恰好一条改判通知，不重发批改完成', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    const itemId = fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal LIMIT 1').get(pub.assignmentId).id;
    submitAnswers(fx.db, fx.s1.id, pub.assignmentId, { [itemId]: '答案甲' });
    const ans = fx.db.prepare(
      `SELECT an.id FROM answers an JOIN submissions s ON s.id = an.submission_id
       WHERE s.assignment_id = ? AND s.student_id = ? LIMIT 1`,
    ).get(pub.assignmentId, fx.s1.id);
    const rec = fx.d.dispatch(fx.t, 'homework_check', 'record_judgment',
      { answerId: ans.id, verdict: 'wrong', evidenceQuote: '答案甲', cause: '列式漏条件' }, fx.ctx);
    assert.equal(rec.recorded, true);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_done').length, 1);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_corrected').length, 0, '未改判不应有改判通知');
    const cor = fx.d.dispatch(fx.t, 'homework_check', 'correct',
      { answerId: ans.id, verdict: 'correct', reason: '复核后认定列式完整' }, fx.ctx);
    assert.ok(cor.judgmentId);
    const list = ofType(fx.db, fx.s1.id, 'judgment_corrected');
    assert.equal(list.length, 1, '一次改判恰好一条通知');
    assert.equal(list[0].assignmentId, pub.assignmentId);
    assert.match(list[0].title, /改判/);
    assert.match(list[0].body, /已被教师改判/);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_done').length, 1, '改判不重发批改完成通知');
  } finally { fx.server.close(); }
});

test('N9 改判通知只达本人：同班他人、外班学生、其他教师都收不到', async () => {
  const fx = await fixture();
  try {
    const pub = fx.d.dispatch(fx.t, 'homework_assign', 'publish', { draftId: fx.draftId }, fx.ctx);
    const itemId = fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal LIMIT 1').get(pub.assignmentId).id;
    submitAnswers(fx.db, fx.s1.id, pub.assignmentId, { [itemId]: '答案甲' });
    const ans = fx.db.prepare(
      `SELECT an.id FROM answers an JOIN submissions s ON s.id = an.submission_id
       WHERE s.assignment_id = ? AND s.student_id = ? LIMIT 1`,
    ).get(pub.assignmentId, fx.s1.id);
    fx.d.dispatch(fx.t, 'homework_check', 'record_judgment',
      { answerId: ans.id, verdict: 'wrong', evidenceQuote: '答案甲', cause: '列式漏条件' }, fx.ctx);
    fx.d.dispatch(fx.t, 'homework_check', 'correct',
      { answerId: ans.id, verdict: 'partial', reason: '部分步骤成立' }, fx.ctx);
    assert.equal(ofType(fx.db, fx.s1.id, 'judgment_corrected').length, 1);
    assert.equal(ofType(fx.db, fx.s2.id, 'judgment_corrected').length, 0, '同班他人不应收到');
    assert.equal(ofType(fx.db, fx.outsider.id, 'judgment_corrected').length, 0, '外班学生不应收到');
    assert.equal(ofType(fx.db, fx.t.id, 'judgment_corrected').length, 0, '改判教师本人不应收到');
  } finally { fx.server.close(); }
});
