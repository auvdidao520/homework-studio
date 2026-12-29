// 教师账号创建入口（I-34）：账号页新建教师账号，复用 createUser 与用户名唯一约束。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 'admin-t', displayName: '管理员师', password: 'pw-admin' });
  const cls = A.createClass(db, t.id, '一班');
  A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw-s1' }]);
  const uploadDir = mkdtempSync(join(tmpdir(), 'hs-ta-'));
  const server = createAppServer({ db, uploadDir,teacherAccountAdminIds:[t.id] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await call(base, '/api/login', { method: 'POST', body: { username: 'admin-t', password: 'pw-admin' } });
  const sLogin = await call(base, '/api/login', { method: 'POST', body: { username: 's1', password: 'pw-s1' } });
  return { db, t, server, base, uploadDir, token: login.data.token, sToken: sLogin.data.token };
}

async function call(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function close(fx) {
  fx.server.close();
  rmSync(fx.uploadDir, { recursive: true, force: true });
}

test('TA1 新建教师可登录并建班', async () => {
  const fx = await fixture();
  try {
    const created = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.token,
      body: { username: 'wanglaoshi', displayName: '王老师', password: 'pw-wang' },
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.user.username, 'wanglaoshi');
    assert.equal(created.data.user.displayName, '王老师');

    const login = await call(fx.base, '/api/login', { method: 'POST', body: { username: 'wanglaoshi', password: 'pw-wang' } });
    assert.equal(login.status, 200);
    assert.equal(login.data.user.role, 'teacher');

    const cls = await call(fx.base, '/api/teacher/classes', {
      method: 'POST', token: login.data.token, body: { name: '王老师的班' },
    });
    assert.equal(cls.status, 200);
    assert.ok(cls.data.class.id);
  } finally { close(fx); }
});

test('TA2 重名被拒：与已有教师、已有学生同名都不行', async () => {
  const fx = await fixture();
  try {
    const dupTeacher = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.token,
      body: { username: 'admin-t', displayName: '冒名', password: 'pw-x' },
    });
    assert.equal(dupTeacher.status, 400);
    assert.match(dupTeacher.data.error, /已被占用/);

    const dupStudent = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.token,
      body: { username: 's1', displayName: '冒名学生', password: 'pw-x' },
    });
    assert.equal(dupStudent.status, 400);
    assert.match(dupStudent.data.error, /已被占用/);

    const list = await call(fx.base, '/api/teacher/accounts', { token: fx.token });
    assert.equal(list.data.teachers.length, 1, '被拒的创建不应落库');
  } finally { close(fx); }
});

test('TA3 校验：缺字段 400、初始密码过短 400', async () => {
  const fx = await fixture();
  try {
    const missing = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.token, body: { username: 'only-name' },
    });
    assert.equal(missing.status, 400);
    const short = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.token,
      body: { username: 'shorty', displayName: '短密', password: 'ab' },
    });
    assert.equal(short.status, 400);
    const list = await call(fx.base, '/api/teacher/accounts', { token: fx.token });
    assert.equal(list.data.teachers.length, 1);
  } finally { close(fx); }
});

test('TA4 列表只回公开字段；学生调教师账号接口 403', async () => {
  const fx = await fixture();
  try {
    const list = await call(fx.base, '/api/teacher/accounts', { token: fx.token });
    assert.equal(list.status, 200);
    assert.equal(list.data.teachers.length, 1);
    const row = list.data.teachers[0];
    assert.equal(row.username, 'admin-t');
    assert.equal(row.display_name, '管理员师');
    assert.equal(row.password_hash, undefined, '列表不应泄露密码哈希');

    const forbidden = await call(fx.base, '/api/teacher/accounts', { token: fx.sToken });
    assert.equal(forbidden.status, 403);
    const forbiddenPost = await call(fx.base, '/api/teacher/accounts', {
      method: 'POST', token: fx.sToken,
      body: { username: 'evil', displayName: '坏', password: 'pw-evil' },
    });
    assert.equal(forbiddenPost.status, 403);
  } finally { close(fx); }
});
