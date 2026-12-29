import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { gradingHandlers } from '../src/grading.mjs';
import { checkHandlers } from '../src/check.mjs';
import { createAppServer, parseSlashCommand, SLASH_COMMANDS } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw-t' });
  const clsA = A.createClass(db, t.id, '一班');
  const clsB = A.createClass(db, t.id, '二班');
  A.importStudents(db, t.id, clsA.id, [{ username: 's1', displayName: '学生甲', password: 'pw' }]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const publishIn = (cls) => {
    const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础' }));
    const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, { classId: cls.id });
    return d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, { classId: cls.id });
  };
  const pubA = publishIn(clsA);
  const uploadDir = mkdtempSync(join(tmpdir(), 'hs-up-'));
  const server = createAppServer({ db, uploadDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await call(base, '/api/login', { method: 'POST', body: { username: 't', password: 'pw-t' } });
  return { db, t, clsA, clsB, d, pubA, server, base, token: login.data.token, uploadDir };
}

async function call(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('TC1 斜杠命令与直接调工具结果一致；命令表可取', async () => {
  const fx = await fixture();
  assert.deepEqual(SLASH_COMMANDS.map((c) => c.command), ['/check', '/build', '/assign']);
  assert.deepEqual(parseSlashCommand('/check'), { tool: 'homework_check', action: 'review_summary', params: {} });
  const conv = await call(fx.base, '/api/conversations', {
    method: 'POST', token: fx.token, body: { classId: fx.clsA.id, title: '备课' },
  });
  const convId = conv.data.conversation.id;
  const viaSlash = await call(fx.base, `/api/conversations/${convId}/messages`, {
    method: 'POST', token: fx.token, body: { content: '/check' },
  });
  assert.equal(viaSlash.data.routed, 'tool');
  const direct = fx.d.dispatch(fx.t, 'homework_check', 'review_summary', {}, { classId: fx.clsA.id });
  assert.deepEqual(viaSlash.data.toolResult, direct);
  fx.server.close();
  rmSync(fx.uploadDir, { recursive: true, force: true });
});

test('TC2 自然语言只落库不假装执行；切班后 /check 召回范围随班变', async () => {
  const fx = await fixture();
  const convB = await call(fx.base, '/api/conversations', {
    method: 'POST', token: fx.token, body: { classId: fx.clsB.id, title: '二班会话' },
  });
  const nl = await call(fx.base, `/api/conversations/${convB.data.conversation.id}/messages`, {
    method: 'POST', token: fx.token, body: { content: '看看最近的作业' },
  });
  assert.equal(nl.data.routed, 'stored');
  assert.equal(nl.data.toolResult, null);
  // 二班没有已发布作业 → /check 在该班范围下找不到作业
  const chk = await call(fx.base, `/api/conversations/${convB.data.conversation.id}/messages`, {
    method: 'POST', token: fx.token, body: { content: '/check' },
  });
  assert.equal(chk.status, 400);
  // 会话列表是单一列表，不按班分区
  const list = await call(fx.base, '/api/conversations', { token: fx.token });
  assert.equal(list.data.conversations.length, 1);
  fx.server.close();
  rmSync(fx.uploadDir, { recursive: true, force: true });
});

test('TC3 附件上传：文件落盘、消息带附件记录', async () => {
  const fx = await fixture();
  const conv = await call(fx.base, '/api/conversations', {
    method: 'POST', token: fx.token, body: { classId: fx.clsA.id, title: '带附件' },
  });
  const up = await call(fx.base, `/api/conversations/${conv.data.conversation.id}/attachments`, {
    method: 'POST', token: fx.token,
    body: { name: '原卷.txt', mime: 'text/plain', contentBase64: Buffer.from('题面内容').toString('base64') },
  });
  assert.equal(up.status, 200);
  assert.equal(up.data.attachment.name, '原卷.txt');
  assert.ok(existsSync(up.data.attachment.storedPath));
  const msg = fx.db.prepare('SELECT * FROM messages WHERE conversation_id = ?').get(conv.data.conversation.id);
  assert.equal(JSON.parse(msg.attachments)[0].name, '原卷.txt');
  fx.server.close();
  rmSync(fx.uploadDir, { recursive: true, force: true });
});

test('TC4 教师页静态结构：走共享壳、左栏工作台、折叠状态脚本、命令补全', async () => {
  const fx = await fixture();
  try {
  const page = await (await fetch(`${fx.base}/teacher.html`)).text();
  assert.match(page, /src="\/shell\.js"/, '教师页应引用共享壳');
  assert.match(page, /id="sendStatus"/, '教师页应有发送状态行');
  // 判据从组卷的教学单元入口打开，不是常驻全局菜单。
  const shell = await (await fetch(`${fx.base}/shell.js`)).text();
  for (const marker of ['会话', '检查批改看板', '出题', '班级管理']) {
    assert.ok(shell.includes(marker), `共享壳缺 ${marker}`);
  }
  assert.ok(!shell.includes('hsClassSelect')&&!shell.includes('召回范围'));
  assert.ok(!shell.includes('判据管理'));
  const compose = await (await fetch(`${fx.base}/compose.js`)).text();
  assert.ok(compose.includes('criteriaBtn')&&compose.includes('/criteria.html?unit='));
  assert.ok(shell.includes('hs_sidebar_collapsed'));
  assert.ok(shell.includes('localStorage'));
  const js = await (await fetch(`${fx.base}/teacher.js`)).text();
  assert.ok(js.includes('hsInitShell'), '教师页应经共享壳初始化');
  assert.ok(js.includes('sendStatus'));
  } finally {
    fx.server.close();
    rmSync(fx.uploadDir, { recursive: true, force: true });
  }
});
