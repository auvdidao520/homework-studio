// 登录限流与密码找回最小路径（I-37）：连续失败达阈值短时拒绝登录；
// 找回不做自助（无邮件通道），走已登录教师在账号管理重置（教师）/班级页重置（学生，见 I-33）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createLoginThrottle } from '../src/login-throttle.mjs';
import { LOGIN_THROTTLE } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';

test('LT1 限流单元：未达阈值不锁、达阈值锁定、锁定期满自动放行、成功清零', () => {
  let t = 1_000_000;
  const th = createLoginThrottle({ maxFailures: 3, windowMs: 60_000, lockMs: 5_000 }, () => t);
  const key = 'u|127.0.0.1';
  th.recordFailure(key);
  th.recordFailure(key);
  assert.equal(th.check(key).locked, false, '未达阈值不应锁定');
  th.recordFailure(key);
  assert.equal(th.check(key).locked, true, '达阈值应锁定');
  assert.ok(th.check(key).retryAfterMs > 0 && th.check(key).retryAfterMs <= 5_000);
  t += 5_001;
  assert.equal(th.check(key).locked, false, '锁定期满应自动放行');

  // 成功清零：失败 2 次后成功，再失败 2 次仍不锁（计数已清）
  th.recordFailure(key);
  th.recordFailure(key);
  th.recordSuccess(key);
  th.recordFailure(key);
  th.recordFailure(key);
  assert.equal(th.check(key).locked, false, '成功登录应清零失败计数');

  // 窗口外失败不累计：两次失败间隔超过 windowMs，不达阈值
  const key2 = 'v|127.0.0.1';
  th.recordFailure(key2);
  t += 61_000;
  th.recordFailure(key2);
  th.recordFailure(key2);
  assert.equal(th.check(key2).locked, false, '窗口外失败不应累计');

  // 默认配置存在且为正数
  assert.ok(LOGIN_THROTTLE.maxFailures >= 3 && LOGIN_THROTTLE.windowMs > 0 && LOGIN_THROTTLE.lockMs > 0);
});

async function fixture(limits) {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw-t1' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw-t2' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1] = A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw-s1' }]);
  const uploadDir = mkdtempSync(join(tmpdir(), 'hs-lt-'));
  const server = createAppServer({
    db, uploadDir,teacherAccountAdminIds:[t.id],
    loginThrottle: createLoginThrottle(limits ?? { maxFailures: 3, windowMs: 60_000, lockMs: 300 }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => call(base, '/api/login', { method: 'POST', body: { username: u, password: p } });
  return {
    db, t, t2, s1, server, base, uploadDir, login,
    tokT: (await login('t1', 'pw-t1')).data.token,
  };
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

test('LT2 达阈值后连正确密码也拒（429）；不连累其他账号；锁过期恢复', async () => {
  const fx = await fixture();
  try {
    for (let i = 0; i < 3; i++) {
      const bad = await fx.login('s1', '错密码');
      assert.equal(bad.status, 401);
    }
    const locked = await fx.login('s1', 'pw-s1');
    assert.equal(locked.status, 429, '锁定期间正确密码也应被拒');
    assert.match(locked.data.error, /稍后再试/);

    const other = await fx.login('t2', 'pw-t2');
    assert.equal(other.status, 200, '限流按账号隔离，不应连累其他账号');

    await new Promise((r) => setTimeout(r, 350));
    const after = await fx.login('s1', 'pw-s1');
    assert.equal(after.status, 200, '锁过期后应恢复正常登录');
  } finally { close(fx); }
});

test('LT3 阈值内失败后成功登录清零，后续失败重新计数', async () => {
  const fx = await fixture();
  try {
    assert.equal((await fx.login('s1', '错')).status, 401);
    assert.equal((await fx.login('s1', '错')).status, 401);
    assert.equal((await fx.login('s1', 'pw-s1')).status, 200, '未达阈值应可正常登录');
    assert.equal((await fx.login('s1', '错')).status, 401);
    assert.equal((await fx.login('s1', '错')).status, 401);
    assert.equal((await fx.login('s1', 'pw-s1')).status, 200, '成功已清零，两次新失败不应触发锁定');
  } finally { close(fx); }
});

test('LT4 找回最小路径：教师在账号管理重置其他教师密码；学生 id 与短密码被拒', async () => {
  const fx = await fixture();
  try {
    const ok = await call(fx.base, `/api/teacher/accounts/${fx.t2.id}/reset-password`, {
      method: 'POST', token: fx.tokT, body: { password: 'pw-found' },
    });
    assert.equal(ok.status, 200);
    const relogin = await fx.login('t2', 'pw-found');
    assert.equal(relogin.status, 200, '被重置的教师应用新密码登录');
    const oldGone = await fx.login('t2', 'pw-t2');
    assert.equal(oldGone.status, 401);

    const studentTarget = await call(fx.base, `/api/teacher/accounts/${fx.s1.id}/reset-password`, {
      method: 'POST', token: fx.tokT, body: { password: 'pw-x1' },
    });
    assert.equal(studentTarget.status, 400, '学生密码应走班级页重置，此处拒绝');
    const short = await call(fx.base, `/api/teacher/accounts/${fx.t2.id}/reset-password`, {
      method: 'POST', token: fx.tokT, body: { password: 'ab' },
    });
    assert.equal(short.status, 400);
    const ghost = await call(fx.base, '/api/teacher/accounts/no-such-id/reset-password', {
      method: 'POST', token: fx.tokT, body: { password: 'pw-x1' },
    });
    assert.equal(ghost.status, 404);
  } finally { close(fx); }
});
