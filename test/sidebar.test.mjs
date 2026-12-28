// 左栏布局（I-20）：上下文置顶、账号入口收敛、可拖动改宽、可折叠。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('SB1 共享壳左栏：班级切换置顶、无近期作业、账号不在导航组', async () => {
  const fx = await fixture();
  try {
    const shell = await (await fetch(`${fx.base}/shell.js`)).text();
    // 渲染顺序：品牌 → 上下文（当前班级）→ 导航块（${blocks}）→ 用户卡
    assert.ok(!shell.includes('hsClassSelect')&&!shell.includes('hs_current_class')&&!shell.includes('class-switcher'), '共享导航不得包含全局班级选择器');
    assert.ok(shell.includes('hsMountClassScope'), '业务页面复用独立班级范围选择');
    assert.ok(!shell.includes('hsRecent'), '左栏不应再有近期作业块');
    assert.ok(!shell.includes("label: '账号'"), '账号不应出现在导航组（入口收敛到用户卡）');
    assert.ok(shell.includes('hsUserCard'), '用户卡应作为账号入口');
  } finally { fx.server.close(); }
});

test('SB2 左栏可拖动改宽且持久化、双击折叠', async () => {
  const fx = await fixture();
  try {
    const shell = await (await fetch(`${fx.base}/shell.js`)).text();
    assert.ok(shell.includes('hsResizer'), '应有拖动手柄');
    assert.ok(shell.includes('hs_sidebar_width'), '宽度应存 localStorage');
    assert.ok(shell.includes('hs_sidebar_collapsed'), '折叠状态应存 localStorage');
    const css = await (await fetch(`${fx.base}/app.css`)).text();
    assert.ok(css.includes('.sb-resizer') && css.includes('col-resize'), '样式应含拖动手柄');
  } finally { fx.server.close(); }
});
