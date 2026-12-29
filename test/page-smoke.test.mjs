// 全页面前端启动冒烟（I-39）：I-25 出题页曾因调了不存在的壳接口 hsMount
// 整页白屏，而接口测试全绿——前端启动没有自动化检查。
// 本文件把全部教师页与学生端在 Node 的 vm 里真实跑起来：取真页面、
// 跑真脚本、走真服务端接口，断言启动无未捕获错误、关键容器已渲染。
// 只用 Node 内置模块，不引第三方依赖；DOM 是本文件自带的最小实现，
// 够跑这 8 个页面的启动路径（innerHTML 挂载、壳渲染、异步 boot）。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { importQuestionBank } from '../src/question-bank.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { gradingHandlers } from '../src/grading.mjs';
import { checkHandlers } from '../src/check.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import { createAppServer } from '../src/server.mjs';

// vm 里 async boot 抛错不会同步冒出来，而是变成未捕获的 rejection；
// Node 的测试运行器会把未捕获的 rejection 直接记为测试失败。
// 所以 runPage 把各页脚本末尾的 boot(); 包起来（见 captureBoot），
// 把它的 rejection 接进沙箱里的 __smokeErrors，结算时再断言，
// 既不让运行器先崩，也不让启动错悄悄溜走。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeEntities(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#10;/g, '\n');
}

function parseAttrs(str) {
  const attrs = new Map();
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(str))) attrs.set(m[1], decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  return attrs;
}

class Style {
  constructor() { this._props = new Map(); }
  setProperty(k, v) { this._props.set(k, String(v)); }
  getPropertyValue(k) { return this._props.get(k) ?? ''; }
  removeProperty(k) { this._props.delete(k); }
  set cssText(v) {
    this._props.clear();
    for (const part of String(v).split(';')) {
      const i = part.indexOf(':');
      if (i > 0) this._props.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
  }
  get cssText() { return [...this._props].map(([k, v]) => `${k}: ${v}`).join('; '); }
}

class TextNode {
  constructor(text) { this.nodeType = 3; this.text = String(text); this.parent = null; }
  get textContent() { return this.text; }
  set textContent(v) { this.text = String(v ?? ''); }
}

function parseFragment(html) {
  const root = { children: [] };
  const stack = [root];
  const cur = () => stack[stack.length - 1];
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[5] !== undefined) {
      if (m[5]) { const t = new TextNode(m[5]); t.parent = cur().el ?? null; cur().children.push(t); }
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (closing) {
      while (stack.length > 1) { const top = stack.pop(); if (top.el && top.el.tagName.toLowerCase() === tag) break; }
      continue;
    }
    const el = new El(tag);
    for (const [k, v] of parseAttrs(m[3] || '')) el.setAttribute(k, v);
    el.parent = cur().el ?? null;
    cur().children.push(el);
    if (m[4] !== '/' && !VOID_TAGS.has(tag)) stack.push({ el, children: el.children });
  }
  return root.children;
}

function serialize(nodes) {
  let out = '';
  for (const n of nodes) {
    if (n instanceof TextNode) { out += n.text; continue; }
    const attrs = [...n.attributes].map(([k, v]) => ` ${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join('');
    if (VOID_TAGS.has(n.tagName.toLowerCase())) out += `<${n.tagName.toLowerCase()}${attrs}>`;
    else out += `<${n.tagName.toLowerCase()}${attrs}>${serialize(n.children)}</${n.tagName.toLowerCase()}>`;
  }
  return out;
}

function parseCompound(s) {
  const out = { tag: null, id: null, classes: [], attrs: [], pseudo: null };
  const m = s.match(/^([a-zA-Z][\w-]*)?/);
  if (m[1]) out.tag = m[1].toUpperCase();
  const re = /#([\w-]+)|\.([\w-]+)|\[([^\]]+)\]|:([\w-]+)/g;
  let t;
  while ((t = re.exec(s))) {
    if (t[1]) out.id = t[1];
    else if (t[2]) out.classes.push(t[2]);
    else if (t[3]) {
      const eq = t[3].indexOf('=');
      out.attrs.push(eq === -1 ? [t[3], null] : [t[3].slice(0, eq), t[3].slice(eq + 1).replace(/^["']|["']$/g, '')]);
    } else if (t[4]) out.pseudo = t[4];
  }
  return out;
}

function matchesCompound(el, c) {
  if (!(el instanceof El)) return false;
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute('id') !== c.id) return false;
  for (const cl of c.classes) if (!el._classes.has(cl)) return false;
  for (const [n, v] of c.attrs) {
    const av = el.getAttribute(n);
    if (av === null) return false;
    if (v !== null && av !== v) return false;
  }
  if (c.pseudo === 'last-child' || c.pseudo === 'first-child') {
    if (!el.parent) return false;
    const sibs = el.parent.children.filter((x) => x instanceof El);
    if (c.pseudo === 'last-child' && sibs[sibs.length - 1] !== el) return false;
    if (c.pseudo === 'first-child' && sibs[0] !== el) return false;
  }
  return true;
}

function walkDescendants(root, fn) {
  for (const child of root.children || []) {
    if (child instanceof El) { fn(child); walkDescendants(child, fn); }
  }
}

function queryAllIn(root, selector) {
  const out = [];
  for (const group of String(selector).split(',')) {
    const parts = group.trim().split(/\s+/).filter(Boolean).map(parseCompound);
    if (!parts.length) continue;
    const candidates = [];
    walkDescendants(root, (el) => { if (matchesCompound(el, parts[parts.length - 1])) candidates.push(el); });
    for (const el of candidates) {
      let cur = el;
      let ok = true;
      for (let i = parts.length - 2; i >= 0; i--) {
        cur = cur.parent;
        let found = false;
        while (cur) { if (matchesCompound(cur, parts[i])) { found = true; break; } cur = cur.parent; }
        if (!found) { ok = false; break; }
      }
      if (ok && !out.includes(el)) out.push(el);
    }
  }
  return out;
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parent = null;
    this.attributes = new Map();
    this._classes = new Set();
    this.style = new Style();
    this._listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this.onclick = null;
    this.onchange = null;
    this.oninput = null;
    this._t = undefined;
  }
  get classList() {
    const self = this;
    return {
      add: (...cs) => { for (const c of cs) self._classes.add(c); self.attributes.set('class', [...self._classes].join(' ')); },
      remove: (...cs) => { for (const c of cs) self._classes.delete(c); self.attributes.set('class', [...self._classes].join(' ')); },
      toggle: (c, force) => {
        const on = force !== undefined ? force : !self._classes.has(c);
        if (on) self._classes.add(c); else self._classes.delete(c);
        self.attributes.set('class', [...self._classes].join(' '));
        return on;
      },
      contains: (c) => self._classes.has(c),
    };
  }
  get dataset() {
    const self = this;
    return new Proxy({}, {
      get: (_, k) => self.getAttribute(`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
      set: (_, k, v) => { self.setAttribute(`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(v)); return true; },
    });
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) {
    this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    this.attributes.set('class', this.className);
  }
  get textContent() {
    let out = '';
    for (const n of this.children) out += n instanceof TextNode ? n.text : n.textContent;
    return out;
  }
  set textContent(v) {
    const t = new TextNode(String(v ?? ''));
    t.parent = this;
    this.children = [t];
  }
  get innerHTML() { return serialize(this.children); }
  set innerHTML(v) {
    const nodes = parseFragment(String(v ?? ''));
    for (const n of nodes) n.parent = this;
    this.children = nodes;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === 'class') this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
    if (k === 'hidden') this.hidden = true;
    if (k === 'disabled') this.disabled = true;
    if (k === 'checked') this.checked = true;
    if (k === 'value') this.value = String(v);
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); if (k === 'hidden') this.hidden = false; }
  insertBefore(child,ref) {
    const i=this.children.indexOf(ref);if(i<0)throw Error('invalid reference');
    if(child.parent)child.remove();child.parent=this;this.children.splice(i,0,child);return child;
  }
  appendChild(node) {
    if (typeof node === 'string') node = new TextNode(node);
    if (node.parent) node.parent.children = node.parent.children.filter((x) => x !== node);
    node.parent = this;
    this.children.push(node);
    return node;
  }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this);
    this.parent = null;
  }
  querySelector(sel) { return queryAllIn(this, sel)[0] || null; }
  querySelectorAll(sel) { return queryAllIn(this, sel); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    if (!this._listeners.has(type)) return;
    this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn));
  }
  click() {
    const e = { target: this, preventDefault() {}, stopPropagation() {} };
    if (typeof this.onclick === 'function') this.onclick(e);
    for (const fn of this._listeners.get('click') || []) fn(e);
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { width: 320, height: 40, top: 0, left: 0, right: 320, bottom: 40, x: 0, y: 0 }; }
}

class Doc {
  constructor() {
    this.documentElement = new El('html');
    this.head = new El('head');
    this.body = new El('body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this._listeners = new Map();
  }
  createElement(tag) { return new El(tag); }
  getElementById(id) { return this.querySelector(`#${id}`); }
  querySelector(sel) { return queryAllIn(this.documentElement, sel)[0] || null; }
  querySelectorAll(sel) { return queryAllIn(this.documentElement, sel); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    if (!this._listeners.has(type)) return;
    this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn));
  }
}

function makeStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    clear: () => { m.clear(); },
  };
}

async function fixture(bridgeToken,autoDraft=false,revisionProposals=false) {
  const db = openDb(':memory:');
  importQuestionBank(db);
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const cls = A.createClass(db, t.id, '一班');
  A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw' }]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const standard = C.createStandard(db, { title: '一元一次方程' });
  C.createGoal(db, { unit: '一元一次方程', name: '列式求解', kind: 'unit_target', standardId: standard.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const items = Array.from({ length: 8 }, (_, i) => ({ prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础' }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, { classId: cls.id });
  d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, { classId: cls.id });
  const server = createAppServer({ db, vika: bridgeToken ? {teacher:t.id,classroom:cls.id,token:bridgeToken,autoDraft,revisionProposals,proposalScope:revisionProposals?"synthetic-demo":undefined} : null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return { db, server, base, cls, tokT: await login('t1', 'pw1'), tokS: await login('s1', 'pw') };
}

async function fetchText(base, path, kind) {
  const res = await fetch(base + path);
  assert.equal(res.status, 200, `${path} 应 200，实 ${res.status}`);
  if (kind === 'js') assert.match(res.headers.get('content-type') || '', /javascript/, `${path} 应为 JS`);
  return res.text();
}

// 各页脚本都以顶格的 boot(); 收尾；把它包起来接住 rejection，
// 否则 async boot 的抛错会变成未捕获 rejection，测试运行器直接判失败，
// 冒烟网连自己的报错都贴不出来。只包最后一次出现的那行。
function captureBoot(code) {
  const needle = '\nboot();';
  const idx = code.lastIndexOf(needle);
  if (idx === -1) return code;
  return code.slice(0, idx)
    + '\n__smokeBoot = boot();\nif (__smokeBoot && typeof __smokeBoot.catch === "function") __smokeBoot.catch((e) => __smokeErrors.push(e));'
    + code.slice(idx + needle.length);
}

// 在 vm 里真实跑一页：取真 HTML、按 <script src> 顺序跑真脚本、
// fetch 走真服务端。ready 为启动完成的标志；超时或启动期出现
// 未捕获错误都算冒烟失败，并把当时的页面文本贴进报错里。
async function runPage(fx, spec) {
  const { page, scripts, tokenKind = 'teacher', search = '', ready, mutate,sessionStore=null } = spec;
  const html = await fetchText(fx.base, `/${page}.html`);
  const sources = [];
  for (const src of scripts) {
    let code = await fetchText(fx.base, src, 'js');
    if (mutate) code = mutate(src, code);
    sources.push(captureBoot(code));
  }
  const doc = new Doc();
  const bodyHtml = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? '';
  doc.body.innerHTML = bodyHtml;
  const initial = tokenKind === 'teacher'
    ? { hs_teacher_token: fx.tokT, hs_current_class: fx.cls.id }
    : tokenKind === 'student'
      ? { hs_student_token: fx.tokS, hs_student_name: '学生甲' }
      : {};
  const sandbox = {
    console,
    document: doc,
    localStorage: makeStorage(initial),sessionStorage:sessionStore??makeStorage({}),crypto:webcrypto,TextEncoder,
    location: { href: `${fx.base}/${page}.html${search}`, search, reload() {} },
    setTimeout, clearTimeout,
    URL, URLSearchParams,
    __smokeErrors: [],
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    fetch: (url, opts) => fetch(typeof url === 'string' && url.startsWith('/') ? fx.base + url : url, opts),
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  Object.defineProperty(sandbox, 'innerWidth', { value: 1280 });
  vm.runInContext('var __smokeBoot = null;', ctx);
  const syncErrors = [];
  for (const code of sources) {
    try { vm.runInContext(code, ctx, { filename: `${page}.js` }); }
    catch (e) { syncErrors.push(e); }
  }
  const $ = (id) => doc.getElementById(id);
  const deadline = Date.now() + 3000;
  let ok = false;
  while (Date.now() < deadline) {
    try { if (ready({ doc, $ })) { ok = true; break; } } catch { /* 未就绪就继续等 */ }
    if (syncErrors.length || sandbox.__smokeErrors.length) break; // 启动已炸，不必等满 3s
    await sleep(25);
  }
  await sleep(200);
  const newErrors = [...syncErrors, ...sandbox.__smokeErrors];
  const snapshot = `gate=${($('gate')?.textContent || '').slice(0, 80)} body=${doc.body.textContent.replace(/\s+/g, ' ').slice(0, 160)}`;
  assert.ok(ok, `${page} 启动 3s 内未就绪（${snapshot}；启动错误：${newErrors.map((e) => e.message).join(' | ') || '无'}）`);
  assert.equal(newErrors.length, 0, `${page} 启动期有未捕获错误：${newErrors.map((e) => e.message).join(' | ')}（${snapshot}）`);
  return { doc, $, sandbox };
}

const TEACHER_SCRIPTS = (page) => ['/shell.js', ...(['compose','quotas'].includes(page)?['/quota-form.js']:[]), `/${page}.js`];

test('S1 教师会话页启动：左栏＋命令补全＋会话视图就绪', async () => {
  const fx = await fixture();
  try {
    const { doc, $ } = await runPage(fx, {
      page: 'teacher', scripts: TEACHER_SCRIPTS('teacher'),
      ready: ({ doc, $ }) => !$('chatView').hidden && $('cmdList').innerHTML.includes('/check')
        && $('sidebar').textContent.includes('出题') && $('hsUserName').textContent === '师一',
    });
    assert.equal($('gate').textContent.trim(), '');
    assert.deepEqual(doc.querySelectorAll('#quickChips button').map(b=>b.textContent.trim()),['根据错题生成分层练习','查看讲评与学情']);
  } finally { fx.server.close(); }
});

test('S2 出题页启动：共享壳＋题库 33 道＋草稿区就绪（C5 白屏的真启动版）', async () => {
  const fx = await fixture();
  try {
    const { doc, $ } = await runPage(fx, {
      page: 'compose', scripts: TEACHER_SCRIPTS('compose'),
      ready: ({ doc, $ }) => $('composeRoot').textContent.includes('题库')
        && doc.querySelectorAll('.bank-item').length >= 10
        && $('countLine').textContent.includes('已选 0 题'),
    });
    assert.ok($('addBlank'), '出题页应有手编入口');
    assert.ok($('draftList'), '出题页应有草稿区');
  } finally { fx.server.close(); }
});

test('S3 看板启动：统计卡＋进度＋逐题列表就绪', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'dashboard', scripts: TEACHER_SCRIPTS('dashboard'),
      ready: ({ $ }) => !$('boardWrap').hidden && $('statRow').textContent.includes('应交')
        && $('progressText').textContent.includes('已交'),
    });
    assert.ok($('itemList').textContent.includes('第 1 题'));
    const roster=$('studentReviewList').querySelectorAll('[data-review-student]');
    assert.equal(roster.length,1,'未交学生也必须有详情入口');
    await roster[0].onclick();
    assert.ok($('drawerBody').textContent.includes('当前轮未作答'));
  } finally { fx.server.close(); }
});

test('看板所有学生可进入批改：没有错因代表的待判作答也能手判',async()=>{
  const fx=await fixture();
  try{
    const assignment=fx.db.prepare('SELECT * FROM assignments LIMIT 1').get();
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const item=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignment.id);
    submitAnswers(fx.db,student.id,assignment.id,{[item.id]:'需要第一次批改'});
    const {$}=await runPage(fx,{page:'dashboard',scripts:TEACHER_SCRIPTS('dashboard'),ready:({$})=>$('studentReviewList').textContent.includes('待批 1')});
    assert.equal($('itemList').textContent.includes('看该生详情'),false);
    await $('studentReviewList').querySelector('[data-review-student]').onclick();
    assert.ok($('drawerBody').textContent.includes('需要第一次批改'));
    const button=[...$('drawerBody').querySelectorAll('button')].find(b=>b.textContent==='手判');
    assert.ok(button,'待判作答必须有手判入口');
    await button.onclick();
    assert.equal(fx.db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,1);
  }finally{fx.server.close();}
});

test('S4 作业页启动：已发布作业列表就绪', async () => {
  const fx = await fixture();
  try {
    const { doc, $ } = await runPage(fx, {
      page: 'assignments', scripts: TEACHER_SCRIPTS('assignments'),
      ready: ({ doc }) => doc.querySelectorAll('#list .row-item').length >= 1,
    });
    assert.ok($('list').textContent.includes('练习'));
  } finally { fx.server.close(); }
});

test('S5 班级页启动：独立班级与学生视图、创建入口和名单就绪', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'classes', scripts: TEACHER_SCRIPTS('classes'),
      ready: ({ $ }) => $('createClassOpen').textContent.includes('新建班级')
        && $('detail').textContent.includes('学生甲'),
    });
    assert.ok($('classList').textContent.includes('一班'));
    assert.equal($('classPanelStudent').hidden,true);
    $('classTabStudent').onclick();
    assert.equal($('classPanelClass').hidden,true);
    assert.equal($('classPanelStudent').hidden,false);
    assert.ok($('studentClassSelect').textContent.includes('一班'));
  } finally { fx.server.close(); }
});

test('S6 判据页启动：带单元参数时当前版本＋时间线就绪', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'criteria', scripts: TEACHER_SCRIPTS('criteria'), search: '?unit=一元一次方程',
      ready: ({ $ }) => $('body').textContent.includes('当前 v1'),
    });
    assert.ok($('body').textContent.includes('列式完整'));
  } finally { fx.server.close(); }
});

test('S7 账号页启动：身份卡＋改密入口就绪', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'account', scripts: TEACHER_SCRIPTS('account'),
      ready: ({ $ }) => $('infoCard').textContent.includes('师一') && $('infoCard').textContent.includes('@t1'),
    });
    assert.ok($('changeBtn'), '账号页应有改密按钮');
  } finally { fx.server.close(); }
});

test('S8 学生端启动：登录态下作业列表就绪', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'student', scripts: ['/shell.js','/student.js'], tokenKind: 'student',
      ready: ({ $ }) => !$('listView').hidden && $('listView').textContent.includes('练习')
        && $('who').textContent.includes('学生甲'),
    });
    assert.equal($('loginView').hidden, true);
  } finally { fx.server.close(); }
});

test('S9 未登录教师页启动：登录卡渲染，不是一片空白', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'teacher', scripts: TEACHER_SCRIPTS('teacher'), tokenKind: 'none',
      ready: ({ $ }) => $('gate').textContent.includes('Homework Studio') && !!$('hsLoginBtn'),
    });
    assert.ok($('gate').textContent.includes('Homework Studio'), '登录入口显示正式品牌');
  } finally { fx.server.close(); }
});

test('登录角色切换：未登录双端入口，按服务器角色跳转且跨端 API 拒绝', async () => {
  const fx = await fixture();
  try {
    const teacher = await runPage(fx, {
      page: 'teacher', scripts: TEACHER_SCRIPTS('teacher'), tokenKind: 'none',
      ready: ({ $ }) => !!$('hsLoginBtn'),
    });
    const student = await runPage(fx, {
      page: 'student', scripts: ['/shell.js','/student.js'], tokenKind: 'none',
      ready: ({ $ }) => !$('loginView').hidden && !!$('loginBtn'),
    });
    const checkNav = ({doc}, active) => {
      assert.equal(doc.body.classList.contains('hs-authenticated'), false);
      assert.equal(doc.querySelector('.login-card h1').textContent, 'Homework Studio');
      assert.ok(doc.querySelector('.login-card .logo svg'));
      const links = doc.querySelectorAll('.login-role-switch a');
      assert.deepEqual(links.map(a => a.getAttribute('href')), ['/teacher.html', '/student.html']);
      assert.equal(links.find(a => a.getAttribute('aria-current') === 'page').getAttribute('href'), active);
    };
    checkNav(teacher, '/teacher.html');
    checkNav(student, '/student.html');
    teacher.$('hsLoginUser').value = 's1';
    teacher.$('hsLoginPass').value = 'pw';
    await teacher.$('hsLoginBtn').onclick();
    assert.equal(teacher.sandbox.location.href, '/student.html');
    assert.equal(teacher.sandbox.localStorage.getItem('hs_teacher_token'), null);
    const studentToken = teacher.sandbox.localStorage.getItem('hs_student_token');
    assert.ok(studentToken);
    assert.equal((await fetch(fx.base + '/api/teacher/me', {headers:{authorization:'Bearer '+studentToken}})).status,403);
    student.$('username').value = 't1';
    student.$('password').value = 'pw1';
    await student.$('loginBtn').onclick();
    assert.equal(student.sandbox.location.href, '/teacher.html');
    assert.equal(student.sandbox.localStorage.getItem('hs_student_token'), null);
    const teacherToken = student.sandbox.localStorage.getItem('hs_teacher_token');
    assert.ok(teacherToken);
    assert.equal((await fetch(fx.base + '/api/student/assignments', {headers:{authorization:'Bearer '+teacherToken}})).status,403);
  } finally { fx.server.close(); }
});

test('S11 出题页高级设置：同一表单保存班级默认，不改冻结稿，旧页面兼容', async () => {
  const fx=await fixture();
  try{
    const teacher=fx.db.prepare("SELECT * FROM users WHERE role='teacher'").get();
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers(),gradingHandlers(),checkHandlers()]});
    const items=Array.from({length:8},(_,i)=>({prompt:'冻结题 '+i,itemType:'解答',difficulty:'基础'}));
    const saved=d.dispatch(teacher,'homework_build','save_draft',{title:'冻结稿',unit:'一元一次方程',items},{classId:fx.cls.id});
    const before=fx.db.prepare('SELECT quotas FROM drafts WHERE id=?').get(saved.draftId).quotas;
    const published=fx.db.prepare('SELECT quotas FROM drafts WHERE status=?').get('published').quotas;
    const {$}=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),ready:({$})=>$('totalIn')?.value==='8'&&$('diffBase').value==='4'});
    assert.equal($('sidebar').querySelector('[data-href="/quotas.html"]'),null);
    assert.equal(Boolean($('quotaSettings').open),false);$('quotaSettings').open=true;
    assert.ok($('saveBtn')&&!$('saveBtn').disabled);
    $('totalIn').value='10';$('minIn').value='9';$('maxIn').value='12';$('diffBase').value='5';$('diffMid').value='3';$('diffHard').value='2';
    await $('saveBtn').onclick();
    assert.match($('quotaSaved').textContent,/已保存/);assert.match($('countLine').textContent,/至少 9 题/);
    assert.equal(fx.db.prepare('SELECT quotas FROM drafts WHERE id=?').get(saved.draftId).quotas,before);
    assert.equal(fx.db.prepare('SELECT quotas FROM drafts WHERE status=?').get('published').quotas,published);
    const newer=d.dispatch(teacher,'homework_build','save_draft',{title:'新草稿',unit:'一元一次方程',items:[...items,{...items[0],prompt:'新增题'}]},{classId:fx.cls.id});
    assert.equal(JSON.parse(fx.db.prepare('SELECT quotas FROM drafts WHERE id=?').get(newer.draftId).quotas).minItems,9);
    const legacy=await runPage(fx,{page:'quotas',scripts:TEACHER_SCRIPTS('quotas'),ready:({$})=>$('totalIn')?.value==='10'});
    assert.equal(legacy.$('sidebar').querySelector('[data-href="/quotas.html"]'),null);
    assert.equal(legacy.$('minIn').value,'9');assert.equal(legacy.$('diffHard').value,'2');
  }finally{fx.server.close();}
});
test('S12 通知页启动：共享壳＋通知列表就绪（I-36）', async () => {
  const fx = await fixture();
  try {
    const { $ } = await runPage(fx, {
      page: 'notifications', scripts: TEACHER_SCRIPTS('notifications'),
      ready: ({ $ }) => $('notifRoot') && $('notifRoot').textContent.includes('暂无通知')
        && $('sidebar').textContent.includes('通知'),
    });
    assert.ok($('notifRoot').textContent.includes('没有未读通知'), '通知页应显示未读状态');
  } finally { fx.server.close(); }
});

test('S10 冒烟网自证：把出题页的 hsInitShell 换成不存在的 hsMount，同一流程必须报红', async () => {
  const fx = await fixture();
  try {
    let threw = null;
    try {
      await runPage(fx, {
        page: 'compose', scripts: TEACHER_SCRIPTS('compose'),
        mutate: (src, code) => (src === '/compose.js' ? code.replace("hsInitShell('compose'", "hsMount('compose'") : code),
        ready: ({ $ }) => $('composeRoot').textContent.includes('题库'),
      });
    } catch (e) { threw = e; }
    assert.ok(threw, '换成不存在的接口后冒烟必须失败，否则这张网是摆设');
    assert.match(threw.message, /hsMount|未就绪|未捕获错误/, '失败原因应指向不存在的接口或未就绪');
  } finally { fx.server.close(); }
});

async function chooseChatTarget($,id){
  const sel=$('clarifyTarget');assert.ok(sel);sel.value=id;sel.onchange();return $('clarifyConfirm').onclick();
}
async function sendChatTo($,id){
  await $('sendBtn').onclick();if(!$('chatClarification').hidden&&$('chatClarification').querySelector('.clarify-original')){$('input').value='一班';await $('sendBtn').onclick();}
}
test('教师聊天真实页面：发送、查看 AI 建议、确认保存草稿而不发布',async()=>{
  const token='dedicated-test-connector-token-not-production';
  const fx=await fixture(token);
  try {
    const {doc,$}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),
      ready:({$})=>!$('chatView').hidden && $('cmdList').innerHTML.includes('/check')});
    const post=async(path,body)=>(await fetch(fx.base+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)})).json();
    $('input').value='拟一份分层作业'; await sendChatTo($,fx.cls.id);
    const {event}=await post('poll',{}); assert.equal(event.text,'拟一份分层作业');
    const items=Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础'}));
    await post('reply',{id:event.id,key:'ui-check',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'测试提议',items}})});
    const until=Date.now()+8000; let button;
    while (Date.now()<until && !button) {
      button=doc.querySelectorAll('#messages button').find(x=>x.textContent.includes('确认执行'));
      if (!button) await sleep(60);
    }
    assert.ok(button,'收到有审阅按钮的提议');
    assert.equal(fx.db.prepare("SELECT count(*) AS n FROM drafts WHERE title='测试提议'").get().n,0);
    await button.onclick();
    assert.equal(fx.db.prepare("SELECT status FROM drafts WHERE title='测试提议'").get().status,'draft');
    const draftId=fx.db.prepare("SELECT id FROM drafts WHERE title='测试提议'").get().id;
    $('input').value='给一班准备发布草稿，草稿编号 '+draftId; await sendChatTo($,fx.cls.id);
    const publishEvent=(await post('poll',{})).event;
    await post('reply',{id:publishEvent.id,key:'ui-publish',text:JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId}})});
    let publishButton;
    for(let i=0;i<100&&!publishButton;i++) {
      publishButton=doc.querySelectorAll('#messages button').find(x=>x.textContent.includes('确认发布给 1 人'));
      if(!publishButton) await sleep(60);
    }
    assert.ok(publishButton,'确认按钮必须标明实际人数');
    assert.match($('messages').textContent,/草稿：测试提议/);
    assert.match($('messages').textContent,/班级：一班/);
    assert.match($('messages').textContent,/全班 1 人/);
    assert.match($('messages').textContent,/学生甲/);
    assert.equal(fx.db.prepare("SELECT status FROM drafts WHERE id=?").get(draftId).status,'draft');
    await publishButton.onclick();
    assert.equal(fx.db.prepare("SELECT status FROM drafts WHERE id=?").get(draftId).status,'published');
    $('input').value='给一班发一个无回执请求';await sendChatTo($,fx.cls.id);
    const missing=(await post('poll',{})).event;
    fx.db.prepare('UPDATE vika_jobs SET first_delivered_at=? WHERE id=?').run(Date.now()-6*60*1000,missing.id);
    for(let i=0;i<100&&!$('messages').textContent.includes('结果未知');i++) await sleep(60);
    assert.match($('messages').textContent,/结果未知/);
    assert.match($('messages').textContent,/不会自动重做/);

  } finally {fx.server.close();}
});


test('教师实际会话脚本：自动讲评结果和已存草稿可见，不自动发布',async()=>{
  const token='test-only-automatic-workflow-token';
  const fx=await fixture(token,true);
  try {
    const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const assignment=fx.db.prepare('SELECT id FROM assignments LIMIT 1').get();
    const item=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignment.id);
    submitAnswers(fx.db,student.id,assignment.id,{[item.id]:'Incorrect answer'});
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers(),gradingHandlers(),checkHandlers()]});
    const answer=fx.db.prepare('SELECT id FROM answers LIMIT 1').get();
    d.dispatch(teacher,'homework_check','manual_judge',{answerId:answer.id,verdict:'wrong',cause:'synthetic error'},{classId:fx.cls.id});
    const {doc,$,sandbox}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),
      ready:({$})=>!$('chatView').hidden && $('cmdList').innerHTML.includes('/check')});
    const post=async(path,body)=>(await fetch(fx.base+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)})).json();
    const call=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
    const quick=[...$('quickChips').querySelectorAll('button')].find(b=>b.textContent.includes('根据错题生成分层练习'));
    assert.ok(quick);quick.onclick();assert.match($('input').value,/最近一次作业/);await sendChatTo($,fx.cls.id);
    let e=(await post('poll',{})).event;
    assert.equal(e.automation,true);assert.match(e.text,/最近一次作业.*分层|最近一次作业.*三层/);const firstJob=e.id;
    await post('reply',{id:e.id,key:'check',text:call('homework_check','review_summary',{})});
    e=(await post('poll',{})).event;
    const r=JSON.parse(e.text);assert.ok(r.ok);
    const items=Array.from({length:10},(_,i)=>({prompt:'新题'+i,itemType:'解答',difficulty:'基础',sourceItemId:item.id,variantKey:i<6?'base':i<8?'support':'challenge'}));
    await post('reply',{id:e.id,key:'invalid-save',text:call('homework_build','save_draft',{reviewId:'wrong-review-id',title:'Invalid draft',items})});
    e=(await post('poll',{})).event;assert.equal(JSON.parse(e.text).ok,false);
    await vm.runInContext('loadHistory(true)',sandbox);
    assert.equal($('messages').querySelectorAll('.draft-artifact').length,0,'失败不能渲染草稿成功卡');
    await post('reply',{id:e.id,key:'save',text:call('homework_build','save_draft',{reviewId:r.resultId,title:'自动分层草稿',items})});
    e=(await post('poll',{})).event;
    const saved=JSON.parse(e.text);assert.ok(saved.ok);
    await post('reply',{id:e.id,key:'end',text:'已根据错题保存草稿，尚未发布'});
    for(let i=0;i<100&&!$('messages').textContent.includes('草稿已保存');i++) await sleep(60);
    assert.match($('messages').textContent,/应交 1 人 · 已交 1 人/);
    assert.match($('messages').textContent,/草稿已保存/);
    assert.equal(fx.db.prepare("SELECT status FROM drafts WHERE id=?").get(saved.result.draftId).status,'draft');
    assert.equal(fx.db.prepare("SELECT count(*) n FROM assignments WHERE draft_id=?").get(saved.result.draftId).n,0);
    const repaired=[...$('messages').querySelectorAll('.msg')].find(x=>x.className.includes('tool-repaired'));
    assert.ok(repaired);assert.match(repaired.textContent,/已修正/);
    assert.equal(repaired.querySelector('details').open,false);
    const href='/compose.html?draftId='+saved.result.draftId;
    const link=[...$('messages').querySelectorAll('a')].find(a=>a.getAttribute('href')===href);
    assert.ok(link);assert.match(link.textContent,/查看草稿并编辑/);
    const turn=$('messages').querySelector('.chat-turn'),artifact=turn.querySelector('.draft-artifact');
    assert.ok(artifact);assert.match(artifact.textContent,/自动分层草稿/);
    await vm.runInContext('loadHistory(true)',sandbox);
    assert.equal($('messages').querySelectorAll('.draft-artifact').length,1,'增量重放不得重复草稿卡');
    const replay=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>!!$('messages').querySelector('.draft-artifact')});
    assert.equal(replay.$('messages').querySelectorAll('.draft-artifact').length,1);
    assert.equal(replay.$('messages').querySelectorAll('.motion-arrival').length,0,'历史重放不得伪造新消息动效');
    assert.match(artifact.textContent,/support 层 8 题/);assert.match(artifact.textContent,/challenge 层 8 题/);
    assert.match(artifact.textContent,/公共题 6 道/);
    assert.equal(artifact.textContent.includes(saved.result.draftId),false);
    assert.ok(turn.querySelector('.turn-steps'));assert.equal(turn.querySelector('.turn-steps').open,false);
    assert.match(turn.querySelector('.msg.assistant').textContent,/已根据错题保存草稿/);
    const compose=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),search:'?draftId='+saved.result.draftId,
      ready:({$})=>$('detailTitle')?.textContent.includes('自动分层草稿')});
    assert.equal(compose.$('detailCard').style.display,'');
    assert.ok(compose.$('recipientList').querySelectorAll('[data-recipient]').length>0);
    const history=await (await fetch(fx.base+'/api/conversations/'+fx.db.prepare('SELECT conversation_id FROM messages WHERE id=?').get(firstJob).conversation_id+'/messages',{headers:{authorization:'Bearer '+fx.tokT}})).json();
    const workflowTools=history.messages.filter(m=>m.role==='tool');
    assert.ok(workflowTools.every(m=>m.workflow?.jobId===firstJob));
    assert.deepEqual(workflowTools.map(m=>m.workflow.ordinal),[1,2,3]);
    // Another request ending in a failure must stay visibly failed, not inherit prior success.
    $('input').value='再生成巩固练习';await sendChatTo($,fx.cls.id);
    e=(await post('poll',{})).event;assert.notEqual(e.id,firstJob);
    const nextJob=e.id;
    await post('reply',{id:e.id,key:'second-error',text:call('homework_build','save_draft',{reviewId:'unknown',title:'Invalid draft',items})});
    e=(await post('poll',{})).event;assert.equal(JSON.parse(e.text).ok,false);
    await post('reply',{id:e.id,key:'second-end',text:'本次生成失败，未保存草稿。'});
    for(let i=0;i<100&&!$('messages').querySelectorAll('.msg').some(x=>x.className.includes('tool-failed'));i++) await sleep(60);
    const failed=[...$('messages').querySelectorAll('.msg')].filter(x=>x.className.includes('tool-failed'));
    assert.equal(failed.length,1);assert.match(failed[0].textContent,/操作未成功/);
    assert.equal($('messages').querySelectorAll('.msg').filter(x=>x.className.includes('tool-repaired')).length,1);
    const latestTurn=$('messages').querySelectorAll('.chat-turn').at(-1);
    assert.equal(latestTurn.querySelector('.turn-steps').open,false);
    assert.equal(latestTurn.querySelector('.turn-failure').hidden,false);
    assert.ok(latestTurn.querySelector('.turn-failure').textContent.trim());
    const published=d.dispatch(teacher,'homework_assign','publish',{draftId:saved.result.draftId,recipients:[{studentId:student.id,variantKey:'support'}]},{classId:fx.cls.id});
    const refreshed=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>$('messages').textContent.includes('已发布的作业')});
    const publishedLink=refreshed.$('messages').querySelectorAll('a').find(a=>a.getAttribute('href')==='/assignments.html?classId='+encodeURIComponent(fx.cls.id)+'&assignmentId='+published.assignmentId);
    assert.ok(publishedLink);assert.match(publishedLink.textContent,/查看已发布作业/);
    const assignmentPage=await runPage(fx,{page:'assignments',scripts:TEACHER_SCRIPTS('assignments'),search:'?assignmentId='+published.assignmentId,
      ready:({$})=>$('detail').textContent.includes('自动分层草稿')});
    assert.match(assignmentPage.$('detail').textContent,/自动分层草稿/);

  } finally {fx.server.close();}
});

test('教师真实出题页：选择 A/B/C 学生，预览、取消、修改和确认，未选学生不发布',async()=>{
  const fx=await fixture();
  try {
    const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
    A.importStudents(fx.db,teacher.id,fx.cls.id,[{username:'s2',displayName:'学生乙',password:'pw'},{username:'s3',displayName:'学生丙',password:'pw'},{username:'s4',displayName:'学生丁',password:'pw'}]);
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
    const items=Array.from({length:12},(_,i)=>({prompt:'分层题'+i,itemType:'解答',difficulty:'基础',hint:'提示'+i,variantKey:i<6?'base':i<8?'A':i<10?'B':'C'}));
    const draftId=d.dispatch(teacher,'homework_build','save_draft',{title:'逐生分配',items},{classId:fx.cls.id}).draftId;
    const {doc,$}=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),
      ready:({$})=>!!$('draftList')?.querySelector('[data-open="'+draftId+'"]')});
    await $('draftList').querySelector('[data-open="'+draftId+'"]').onclick();
    const rows=[...$('recipientList').querySelectorAll('[data-recipient]')];
    assert.equal(rows.length,4);
    const bPreview=$('tierPreview').querySelector('[data-tier="B"]');
    assert.equal(bPreview.querySelectorAll('li').length,8);
    assert.ok(bPreview.textContent.includes('分层题8'));
    assert.ok(!bPreview.textContent.includes('分层题6'));
    assert.ok(rows.every(r=>!r.querySelector('[data-selected]').checked));
    assert.ok(rows.every(r=>!r.querySelector('[data-variant]').innerHTML.includes('value="base"')));
    const count=()=>fx.db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draftId).n;
    // Empty and missing variant cannot open a confirm view.
    await $('publishBtn').onclick();assert.ok($('publishPreview').hidden);assert.equal(count(),0);
    rows[0].querySelector('[data-selected]').checked=true;
    await $('publishBtn').onclick();assert.ok($('publishPreview').hidden);assert.equal(count(),0);
    for(let i=0;i<3;i++){
      rows[i].querySelector('[data-selected]').checked=true;
      rows[i].querySelector('[data-variant]').value=['A','B','C'][i];
      rows[i].querySelector('[data-hints]').checked=i!==1;
    }
    await $('publishBtn').onclick();assert.equal(count(),0);
    assert.equal($('publishPreview').hidden,false);assert.match($('publicationSummary').textContent,/逐生分配.*3 人/);
    assert.match($('publicationSummary').textContent,/B · 8 题 · 无提示支持/);
    await $('cancelPublish').onclick();
    await $('confirmPublish').onclick();assert.equal(count(),0);
    await $('publishBtn').onclick();
    rows[0].querySelector('[data-variant]').value='C';
    await rows[0].querySelector('[data-variant]').onchange();
    assert.ok($('publishPreview').hidden);await $('confirmPublish').onclick();assert.equal(count(),0);
    rows[0].querySelector('[data-variant]').value='A';
    await $('publishBtn').onclick();await $('confirmPublish').onclick();
    assert.equal(count(),1);
    const recipients=fx.db.prepare('SELECT student_id,variant_key,support FROM assignment_recipients WHERE assignment_id=(SELECT id FROM assignments WHERE draft_id=?) ORDER BY variant_key').all(draftId);
    assert.deepEqual(recipients.map(r=>r.variant_key),['A','B','C']);
    assert.deepEqual(recipients.map(r=>JSON.parse(r.support).hints),[true,false,true]);
    assert.ok(!recipients.some(r=>r.student_id===rows[3].dataset.recipient));
  } finally {fx.server.close();}
});

test('教师真实草稿编辑：修改题面和参考答案、删除新增题、版本保护及预览冻结',async()=>{
  const fx=await fixture();
  try {
    const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
    const items=Array.from({length:8},(_,i)=>({prompt:'待修改 '+i,itemType:'解答',difficulty:'基础'}));
    const draftId=d.dispatch(teacher,'homework_build','save_draft',{title:'原始草稿',unit:'一元一次方程',items},{classId:fx.cls.id}).draftId;
    const request=async(path,method='GET',body,token=fx.tokT)=>{const r=await fetch(fx.base+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};};
    const path='/api/teacher/drafts/'+draftId;
    const before=(await request(path)).data;
    const {$}=await runPage(fx,{page:'compose',search:'?draftId='+draftId,scripts:TEACHER_SCRIPTS('compose'),ready:({$})=>$('detailTitle')?.textContent==='原始草稿'});
    $('editDraftTitle').value='教师修订后的草稿';$('editDraftTitle').oninput();
    let row=$('detailItems').querySelector('[data-draft-row="0"]');
    const prompt=row.querySelector('[data-draft-field="prompt"]');prompt.value='替换题面';prompt.oninput();
    const answer=row.querySelector('[data-draft-field="referenceAnswer"]');answer.value='仅教师可见的参考答案';answer.oninput();
    const hint=row.querySelector('[data-draft-field="hint"]');hint.value='学生可见提示';hint.oninput();
    $('detailItems').querySelector('[data-draft-row="7"]').querySelector('[data-draft-delete]').onclick();
    $('addDraftItem').onclick();
    row=$('detailItems').querySelector('[data-draft-row="7"]');
    const add=row.querySelector('[data-draft-field="prompt"]');add.value='新增题目';add.oninput();
    assert.ok($('publishBtn').disabled,'未保存内容时禁止发布');
    await $('saveContentBtn').onclick();
    const after=(await request(path)).data;
    assert.equal(after.draft.title,'教师修订后的草稿');
    assert.equal(after.draft.revision,1);assert.equal(after.items.length,8);
    assert.equal(after.draft.criteria_version_id,before.draft.criteria_version_id);
    assert.equal(after.draft.quotas,before.draft.quotas);
    assert.equal(after.items[0].id,before.items[0].id);assert.equal(after.items[0].prompt,'替换题面');
    assert.equal(after.items[0].reference_answer,'仅教师可见的参考答案');
    assert.equal(after.items[7].prompt,'新增题目');assert.notEqual(after.items[7].id,before.items[7].id);
    const old=JSON.parse(fx.db.prepare('SELECT snapshot FROM draft_revisions WHERE draft_id=? AND revision=0').get(draftId).snapshot);
    assert.equal(old.items[0].prompt,'待修改 0');
    const payload={expectedRevision:0,title:'旧页面修改',items};
    assert.equal((await request(path,'PUT',payload)).status,409);
    const normalized=after.items.map(it=>({id:it.id,prompt:it.prompt,itemType:it.item_type,difficulty:it.difficulty,variantKey:it.variant_key,hint:it.hint,referenceAnswer:it.reference_answer}));
    assert.equal((await request(path,'PUT',{expectedRevision:1,title:'删除至配额不足',items:normalized.slice(0,1)})).status,400);
    assert.equal(fx.db.prepare('SELECT revision FROM drafts WHERE id=?').get(draftId).revision,1);
    const pubParams={recipients:[{studentId:student.id,variantKey:'base',support:{hints:true}}]};
    const pubPreview=await request(path+'/preview-publish','POST',pubParams);
    assert.equal(pubPreview.status,200);
    // A later edit invalidates the previous publication confirmation.
    const updated=await request(path,'PUT',{expectedRevision:1,title:'再修订草稿',items:normalized});
    assert.equal(updated.status,200);
    assert.equal((await request(path+'/publish-confirmed','POST',{...pubParams,confirmation:pubPreview.data.preview.confirmation})).status,409);
    const preview2=await request(path+'/preview-publish','POST',pubParams);
    const pub=await request(path+'/publish-confirmed','POST',{...pubParams,confirmation:preview2.data.preview.confirmation});
    assert.equal(pub.status,200);
    assert.equal(fx.db.prepare("SELECT reference_answer FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1").get(pub.data.assignmentId).reference_answer,'仅教师可见的参考答案');
    const paper=await request('/api/student/assignments/'+pub.data.assignmentId,'GET',undefined,fx.tokS);
    assert.equal(paper.status,200);
    assert.equal(paper.data.items[0].hint,'学生可见提示');
    assert.ok(!JSON.stringify(paper.data).includes('仅教师可见的参考答案'));
    assert.equal((await request(path,'GET',undefined,fx.tokS)).status,403);
    assert.equal((await request(path,'PUT',{expectedRevision:2,title:'发布后不可改',items:normalized})).status,409);
  }finally{fx.server.close();}
});
test('批改异步完成后不覆盖已切换的另一名学生详情',async()=>{
  const fx=await fixture();
  try{
    const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get();
    const first=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const second=A.importStudents(fx.db,teacher.id,fx.cls.id,[{username:'s2',displayName:'学生乙',password:'pw'}])[0];
    const assignment=fx.db.prepare('SELECT id FROM assignments LIMIT 1').get();
    fx.db.prepare("INSERT INTO assignment_recipients(id,assignment_id,student_id,variant_key,support) VALUES(?,?,?,?,?)").run('extra-recipient',assignment.id,second.id,'base','{}');
    const item=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignment.id);
    submitAnswers(fx.db,first.id,assignment.id,{[item.id]:'甲的待判作答'});
    const {$,sandbox}=await runPage(fx,{page:'dashboard',scripts:TEACHER_SCRIPTS('dashboard'),ready:({$})=>$('studentReviewList').textContent.includes('学生乙')});
    await $('studentReviewList').querySelector('[data-review-student="'+first.id+'"]').onclick();
    const button=[...$('drawerBody').querySelectorAll('button')].find(b=>b.textContent==='手判');
    let release;
    const gate=new Promise(r=>release=r),original=sandbox.fetch;
    sandbox.fetch=async(url,opts)=>{if(String(url).includes('/api/teacher/judge'))await gate;return original(url,opts);};
    const judging=button.onclick();
    await $('studentReviewList').querySelector('[data-review-student="'+second.id+'"]').onclick();
    assert.equal($('drawerName').textContent,'学生乙');
    release();await judging;await sleep(50);
    assert.equal($('drawerName').textContent,'学生乙');
    assert.equal(fx.db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,1);
  }finally{fx.server.close();}
});
test('教师单一持续会话，旧会话完整回显并保留实际请求、迟到回复归属',async()=>{
  const token='history-single-fixture-token',fx=await fixture(token,true);
  try{
    const api=async(path,body)=>{const r=await fetch(fx.base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+fx.tokT,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(r.ok,true);return r.json();};
    const post=async(path,body)=>(await fetch(fx.base+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)})).json();
    const original=(await api('/api/conversations',{classId:fx.cls.id,title:'旧会话一'})).conversation.id;
    const fresh=(await api('/api/conversations',{classId:fx.cls.id,title:'旧会话二'})).conversation.id;
    await api('/api/conversations/'+original+'/messages',{content:'原来第一条请求'});
    let e=(await post('poll',{})).event;assert.equal(e.conversationId,original);
    await post('reply',{id:e.id,key:'first',text:'原来第一条回复'});
    await api('/api/conversations/'+fresh+'/messages',{content:'原来第二个聊天的请求'});
    const pending=(await post('poll',{})).event;assert.equal(pending.conversationId,fresh);
    const {$}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>$('messages').textContent.includes('原来第二个聊天的请求')});
    const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'另一班');
    const otherId=(await api('/api/conversations',{classId:other.id,title:'其他班会话'})).conversation.id;
    await api('/api/conversations/'+otherId+'/messages',{content:'另一班机密'});
    assert.equal($('hsClassSelect'),null);
    assert.equal($('newConversation'),null);assert.equal($('conversationSelect'),null);assert.equal($('refreshConversation'),null);
    assert.ok($('messages').textContent.includes('原来第一条回复'));
    assert.ok(!$('messages').textContent.includes('另一班机密'));
    const send=async text=>{$('input').value=text;await sendChatTo($,fx.cls.id);};
    await send('继续刚刚的作业');
    await post('reply',{id:pending.id,key:'second',text:'旧会话迟到回复'});
    const waitFor=async(s)=>{for(let i=0;i<100&&!$('messages').textContent.includes(s);i++)await sleep(60);assert.ok($('messages').textContent.includes(s),s);};
    await waitFor('旧会话迟到回复');
    e=(await post('poll',{})).event;assert.equal(e.conversationId,original);
    await post('reply',{id:e.id,key:'third',text:'这次持续对话的回复'});
    await waitFor('这次持续对话的回复');
    const turns=$('messages').querySelectorAll('.chat-turn');
    assert.equal(turns.length,4);
    const older=turns.find(t=>t.textContent.includes('原来第二个聊天的请求')),newer=turns.find(t=>t.textContent.includes('继续刚刚的作业'));
    assert.match(older.textContent,/原来第二个聊天的请求.*旧会话迟到回复/s);
    assert.ok(!newer.textContent.includes('旧会话迟到回复'));
    assert.match(newer.textContent,/继续刚刚的作业.*这次持续对话的回复/s);
    assert.ok($('messages').textContent.includes('另一班机密'),'同教师已授权另一班历史应进入同一时间线');
    assert.equal(fx.db.prepare('SELECT count(*) n FROM conversations WHERE class_id=?').get(fx.cls.id).n,2);
    const canonical=await Promise.all([api('/api/teacher/conversation',{classId:fx.cls.id}),api('/api/teacher/conversation',{classId:fx.cls.id})]);
    assert.ok(canonical.every(x=>x.conversation.id===original));
    const empty=A.createClass(fx.db,teacher.id,'空班');
    const initial=await Promise.all([api('/api/teacher/conversation',{classId:empty.id}),api('/api/teacher/conversation',{classId:empty.id})]);
    assert.equal(initial[0].conversation.id,initial[1].conversation.id);
    assert.equal(fx.db.prepare('SELECT count(*) n FROM conversations WHERE class_id=?').get(empty.id).n,1);
  }finally{fx.server.close();}
});
test('统一聊天流中的旧会话人工确认仍走真实原会话，不会串到 canonical',async()=>{
  const token='legacy-approval-fixture-token',fx=await fixture(token);
  try{
    const call=async(path,auth,body)=>{const res=await fetch(fx.base+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(res.ok,true);return res.json();};
    const canonical=(await call('/api/teacher/conversation',fx.tokT,{classId:fx.cls.id})).conversation.id;
    const legacy=(await call('/api/conversations',fx.tokT,{classId:fx.cls.id,title:'历史二'})).conversation.id;
    assert.notEqual(legacy,canonical);
    await call('/api/conversations/'+legacy+'/messages',fx.tokT,{content:'旧会话中请求一份草稿'});
    const {event}=await call('/api/vika/poll',token,{});
    await call('/api/vika/reply',token,{id:event.id,key:'legacy-proposal',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'旧会话确认草稿',items:Array.from({length:8},(_,i)=>({prompt:'Legacy '+i,itemType:'解答',difficulty:'基础'}))}})});
    const {doc,$}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({doc})=>doc.querySelectorAll('#messages button').some(x=>x.textContent.includes('确认执行'))});
    const button=doc.querySelectorAll('#messages button').find(x=>x.textContent.includes('确认执行'));
    assert.ok(button);assert.equal(fx.db.prepare("SELECT count(*) n FROM drafts WHERE title='旧会话确认草稿'").get().n,0);
    await button.onclick();assert.match($('messages').textContent,/草稿已保存/);
    assert.equal(fx.db.prepare("SELECT status FROM drafts WHERE title='旧会话确认草稿'").get().status,'draft');
    assert.ok(fx.db.prepare('SELECT applied FROM vika_jobs WHERE id=?').get(event.id).applied);
    assert.equal(fx.db.prepare("SELECT count(*) n FROM assignments").get().n,1);
  }finally{fx.server.close();}
});
test('会话发送期间的新输入不会被异步成功响应清空,失去班级归属不显示历史预览',async()=>{
  const fx=await fixture('delayed-input-fixture',true);
  try{
    const {$,sandbox}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>!$('sendBtn').disabled});
    const original=sandbox.fetch;
    let release;const gate=new Promise(r=>release=r);
    sandbox.fetch=async(url,opts)=>{if(String(url).includes('/messages')&&opts?.method==='POST')await gate;return original(url,opts);};
    $('input').value='给一班发送原来的内容';const sending=$('sendBtn').onclick();
    for(let i=0;i<80&&!$('input').disabled;i++)await sleep(10);
    assert.ok($('input').disabled);
    $('input').value='异步期间新输入';release();await sending;
    assert.equal($('input').value,'异步期间新输入');
    const teacher2=A.createUser(fx.db,{role:'teacher',username:'replacement',displayName:'另一教师',password:'pw'});
    fx.db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(teacher2.id,fx.cls.id);
    const list=await(await fetch(fx.base+'/api/conversations',{headers:{authorization:'Bearer '+fx.tokT}})).json();
    assert.equal(list.conversations.length,0);
    const active=fx.db.prepare('SELECT id FROM conversations WHERE class_id=?').get(fx.cls.id).id;
    const history=await fetch(fx.base+'/api/conversations/'+active+'/messages',{headers:{authorization:'Bearer '+fx.tokT}});
    assert.equal(history.status,403);const aggregate=await fetch(fx.base+'/api/teacher/conversation/messages?classId='+fx.cls.id,{headers:{authorization:'Bearer '+fx.tokT}});assert.equal(aggregate.status,403);
    await vm.runInContext('loadHistory(true)',sandbox);assert.ok(!$('messages').textContent.includes('给一班发送原来的内容'));assert.equal($('sendBtn').disabled,false);assert.equal($('attachBtn').disabled,true);
    // Stop the browser timer; no real model called.
    clearTimeout(sandbox.hsVikaPoll);sandbox.hsVikaPoll=null;
  }finally{fx.server.close();}
});
test('学生真实页面：层卷连续编号、回执丢失重试不重复提交、空白不误标待批改',async()=>{
  const fx=await fixture();
  try{
    const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const other=A.importStudents(fx.db,teacher.id,fx.cls.id,[{username:'s2',displayName:'学生乙',password:'pw'}])[0];
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
    const items=Array.from({length:10},(_,i)=>({prompt:'分层答题 '+i,itemType:'解答',difficulty:'基础',hint:'提示 '+i,variantKey:i<6?'base':i<8?'A':'B'}));
    const draft=d.dispatch(teacher,'homework_build','save_draft',{title:'分层学生卷面',items},{classId:fx.cls.id});
    const pub=d.dispatch(teacher,'homework_assign','publish',{draftId:draft.draftId,recipients:[{studentId:student.id,variantKey:'B',support:{hints:true}},{studentId:other.id,variantKey:'A'}]},{classId:fx.cls.id});
    const aid=pub.assignmentId;
    const {$,sandbox}=await runPage(fx,{page:'student',tokenKind:'student',scripts:['/shell.js','/student.js'],ready:({$})=>$('listView').textContent.includes('分层学生卷面')});
    const card=[...$('listView').querySelectorAll('.item-row')].find(el=>el.textContent.includes('分层学生卷面'));
    await card.querySelector('button').onclick();
    assert.ok($('detailBody').textContent.includes('第 8 题'));
    assert.ok(!$('detailBody').textContent.includes('第 10 题'));
    const fields=$('detailBody').querySelectorAll('textarea');
    assert.equal(fields.length,8);
    fields[0].value='作答一次';
    const hint=$('detailBody').querySelector('details');hint.open=true;hint.ontoggle();
    const original=sandbox.fetch;
    let first=true,requestBody;
    sandbox.fetch=async(url,opts)=>{
      if(String(url).includes('/submit')){
        const data=JSON.parse(opts.body);
        if(first){requestBody=data;first=false;await original(url,opts);throw new Error('模拟回执丢失');}
        assert.deepEqual(data,requestBody);
      }
      return original(url,opts);
    };
    const submit=[...$('detailBody').querySelectorAll('button')].find(b=>b.textContent==='提交');
    await submit.onclick();
    assert.match($('detailBody').textContent,/提交结果未确认/);
    const num=()=>fx.db.prepare('SELECT count(*) n FROM submissions WHERE assignment_id=? AND student_id=?').get(aid,student.id).n;
    assert.equal(num(),1);assert.ok(fields[0].disabled);
    // The original receipt remains recoverable even after the deadline.
    fx.db.prepare('UPDATE assignments SET due_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z',aid);
    await submit.onclick();assert.match($('detailBody').textContent,/已提交，回执已生成/);
    assert.equal(num(),1);
    const firstRow=fx.db.prepare('SELECT * FROM submissions WHERE assignment_id=? AND student_id=?').get(aid,student.id);
    assert.equal(firstRow.hint_seen,1);assert.equal(firstRow.request_key,requestBody.requestKey);
    assert.equal(fx.db.prepare("SELECT count(*) n FROM ai_tasks t JOIN answers a ON a.id=t.answer_id WHERE a.submission_id=?").get(firstRow.id).n,1);
    const post=async(body,token=fx.tokS)=>{const r=await original(fx.base+'/api/student/assignments/'+aid+'/submit',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const altered={...requestBody,answers:{...requestBody.answers,[Object.keys(requestBody.answers)[0]]:'不同内容'}};
    assert.equal((await post(altered)).status,400);
    assert.equal((await post({...requestBody,requestKey:'new-initial-request-key'})).status,400);
    assert.equal((await post({...requestBody,kind:'revision'})).status,400);
    fx.db.prepare('UPDATE assignments SET revision_open=1 WHERE id=?').run(aid);
    const login=await original(fx.base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'s2',password:'pw'})});
    const tokOther=(await login.json()).token;
    const otherItem=fx.db.prepare("SELECT id FROM assignment_items WHERE assignment_id=? AND variant_key='A'").get(aid);
    assert.equal((await post({answers:{[otherItem.id]:'没有初答'},kind:'revision',requestKey:'other-invalid-revision'},tokOther)).status,400);
    // Restore transport and view the stored actual feedback.
    sandbox.fetch=original;
    await $('detailBody').querySelector('#backToList').onclick();
    const card2=[...$('listView').querySelectorAll('.item-row')].find(el=>el.textContent.includes('分层学生卷面'));
    await card2.querySelector('button').onclick();
    assert.match($('detailBody').textContent,/待教师批改/);
    assert.match($('detailBody').textContent,/本轮未作答/);
    const data=await(await original(fx.base+'/api/student/assignments/'+aid,{headers:{authorization:'Bearer '+fx.tokS}})).json();
    assert.deepEqual(data.items.map(i=>i.paperOrdinal),[1,2,3,4,5,6,7,8]);
    assert.equal(data.items[7].ordinal,10);
  }finally{fx.server.close();}
});
test('订正回执丢失后刷新从本人提交编号恢复，不复制答案到浏览器存储',async()=>{
  const fx=await fixture();
  try{
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const assignment=fx.db.prepare('SELECT id FROM assignments LIMIT 1').get();
    const item=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignment.id);
    submitAnswers(fx.db,student.id,assignment.id,{[item.id]:'历史首答'});
    fx.db.prepare('UPDATE assignments SET revision_open=1 WHERE id=?').run(assignment.id);
    const sessionStore=makeStorage({});
    const spec={page:'student',tokenKind:'student',scripts:['/shell.js','/student.js'],sessionStore,ready:({$})=>$('listView').textContent.includes('练习')};
    const first=await runPage(fx,spec);
    await first.$('listView').querySelector('button').onclick();
    first.$('detailBody').querySelector('textarea').value='本次订正的私密原答';
    const transport=first.sandbox.fetch;
    first.sandbox.fetch=async(url,opts)=>{if(String(url).includes('/submit')){await transport(url,opts);throw new Error('回执在网络丢失');}return transport(url,opts);};
    const submit=[...first.$('detailBody').querySelectorAll('button')].find(b=>b.textContent==='提交');
    await submit.onclick();assert.match(first.$('detailBody').textContent,/提交结果未确认/);
    const key='hs_pending_submission:'+student.id+':'+assignment.id;
    const pending=JSON.parse(sessionStore.getItem(key));
    assert.equal(pending.kind,'revision');assert.match(pending.hash,/^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(pending).includes('私密原答'));
    const num=()=>fx.db.prepare('SELECT count(*) n FROM submissions WHERE assignment_id=? AND student_id=?').get(assignment.id,student.id).n;
    assert.equal(num(),2);
    const reloaded=await runPage(fx,spec);
    await reloaded.$('listView').querySelector('button').onclick();
    assert.match(reloaded.$('detailBody').textContent,/已恢复上次提交回执/);
    assert.equal(num(),2);assert.equal(sessionStore.getItem(key),null);
    const receiptPath=fx.base+'/api/student/assignments/'+assignment.id+'/receipt/'+pending.requestKey;
    const wrong=await fetch(receiptPath,{headers:{authorization:'Bearer '+fx.tokT}});
    assert.equal(wrong.status,403);
    const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get();
    const other=A.importStudents(fx.db,teacher.id,fx.cls.id,[{username:'s2',displayName:'另一学生',password:'pw'}])[0];
    fx.db.prepare("INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)").run('other-receipt-test',assignment.id,other.id);
    const login=await fetch(fx.base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'s2',password:'pw'})});
    const otherToken=(await login.json()).token;
    assert.equal((await fetch(receiptPath,{headers:{authorization:'Bearer '+otherToken}})).status,404);
    const own=await fetch(receiptPath,{headers:{authorization:'Bearer '+fx.tokS}});
    assert.equal(own.status,200);assert.ok(!(await own.text()).includes('私密原答'));
  }finally{fx.server.close();}
});

test('刷新后未入库的提交：不同正文不得重用，重输相同内容原编号可提交',async()=>{
  const fx=await fixture();
  try{
    const student=fx.db.prepare("SELECT id FROM users WHERE role='student'").get();
    const assignment=fx.db.prepare('SELECT id FROM assignments LIMIT 1').get();
    const sessionStore=makeStorage({});
    const spec={page:'student',tokenKind:'student',scripts:['/shell.js','/student.js'],sessionStore,ready:({$})=>$('listView').textContent.includes('练习')};
    const first=await runPage(fx,spec);
    await first.$('listView').querySelector('button').onclick();
    first.$('detailBody').querySelector('textarea').value='原本要提交的答案';
    const transport=first.sandbox.fetch;
    first.sandbox.fetch=async(url,opts)=>{if(String(url).includes('/submit'))throw Error('发送前断网');return transport(url,opts);};
    await [...first.$('detailBody').querySelectorAll('button')].find(b=>b.textContent==='提交').onclick();
    const num=()=>fx.db.prepare('SELECT count(*) n FROM submissions WHERE assignment_id=?').get(assignment.id).n;
    assert.equal(num(),0);
    const key='hs_pending_submission:'+student.id+':'+assignment.id;
    const original=JSON.parse(sessionStore.getItem(key));
    const reloaded=await runPage(fx,spec);
    await reloaded.$('listView').querySelector('button').onclick();
    const field=reloaded.$('detailBody').querySelector('textarea');field.value='不同答案';
    const button=[...reloaded.$('detailBody').querySelectorAll('button')].find(b=>b.textContent==='提交');
    await button.onclick();assert.match(reloaded.$('detailBody').textContent,/本次作答与上次不同/);
    assert.equal(num(),0);assert.equal(JSON.parse(sessionStore.getItem(key)).requestKey,original.requestKey);
    field.value='原本要提交的答案';
    await button.onclick();assert.match(reloaded.$('detailBody').textContent,/已提交，回执已生成/);
    assert.equal(num(),1);assert.equal(sessionStore.getItem(key),null);
  }finally{fx.server.close();}
});
test('教师实际页面主动选题→模型形状修订提案→人工确认原子改稿，不自动发布',async()=>{
  const bridgeToken='synthetic-revision-fixture-token';const fx=await fixture(bridgeToken,true,true);
  try{
    const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
    const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
    const items=Array.from({length:8},(_,i)=>({prompt:'合成原题 '+i,itemType:'解答',difficulty:'基础',referenceAnswer:'教师参考 '+i}));
    const draftId=d.dispatch(teacher,'homework_build','save_draft',{title:'AI修订演示',unit:'一元一次方程',items},{classId:fx.cls.id}).draftId;
    const original=fx.db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(draftId);
    const {$}=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),search:'?draftId='+draftId,ready:({$})=>$('detailTitle')?.textContent==='AI修订演示'});
    assert.equal($('aiRevisionSection').hidden,false);
    const check=$('detailItems').querySelector('[data-ai-revision-item]');check.checked=true;
    $('aiRevisionIntent').value='把所选题改为条件更清楚的题目';
    const n=()=>fx.db.prepare('SELECT count(*) n FROM ai_proposal_requests').get().n;
    await $('aiRevisionSend').onclick();assert.equal(n(),0,'无明确同意不得送模型');
    $('aiRevisionConsent').checked=true;await $('aiRevisionSend').onclick();assert.equal(n(),1);
    const post=async(path,body)=>{const r=await fetch(fx.base+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const event=(await post('poll',{})).data.event;assert.equal(event.proposalRequest,'revision');
    const input=JSON.parse(event.text);assert.equal(input.selected.length,1);assert.equal(input.selected[0].id,original[0].id);
    assert.ok(!event.text.includes('教师参考 1'));
    const response={type:'homework.revision_proposal',version:1,requestId:input.requestId,draftId,baseRevision:0,changes:[{itemId:original[0].id,prompt:'合成改题：条件完整',referenceAnswer:'改后的教师参考'}]};
    const r=await post('reply',{id:event.id,key:'revision-reply',text:JSON.stringify(response)});assert.equal(r.status,200);
    assert.equal(fx.db.prepare('SELECT revision FROM drafts WHERE id=?').get(draftId).revision,0);
    assert.equal(fx.db.prepare('SELECT prompt FROM draft_items WHERE id=?').get(original[0].id).prompt,'合成原题 0');
    const history=await fetch(fx.base+'/api/conversations/'+event.conversationId+'/messages',{headers:{authorization:'Bearer '+fx.tokT}});
    const historyData=await history.json();assert.equal(historyData.messages.at(-1).revisionProposal.state,'pending');
    const second=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),search:'?draftId='+draftId+'&revisionProposalId='+input.requestId,ready:({$})=>!!$('revisionProposalPanel')?.textContent.includes('改前：合成原题 0')});
    assert.match(second.$('revisionProposalPanel').textContent,/改后：合成改题/);
    const apply=second.$('applyRevisionProposal');assert.ok(apply);
    await apply.onclick();
    assert.equal(fx.db.prepare('SELECT revision FROM drafts WHERE id=?').get(draftId).revision,1);
    const after=fx.db.prepare('SELECT * FROM draft_items WHERE id=?').get(original[0].id);
    assert.equal(after.prompt,'合成改题：条件完整');assert.equal(after.reference_answer,'改后的教师参考');
    assert.equal(after.variant_key,original[0].variant_key);assert.equal(after.goal_id,original[0].goal_id);
    assert.equal(fx.db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draftId).n,0);
    assert.equal(fx.db.prepare("SELECT state FROM ai_proposal_requests WHERE job_id=?").get(event.id).state,'confirmed');
    assert.equal(fx.db.prepare('SELECT count(*) n FROM draft_revisions WHERE draft_id=?').get(draftId).n,1);
  }finally{fx.server.close();}
});
test('聊天等待指示只显示在当前回复区域，真实领取、超时和迟到回复不会残留',async()=>{
  const token='waiting-loader-test-token',fx=await fixture(token,true);
  try{
    const call=async(path,auth,body)=>{const r=await fetch(fx.base+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.ok,true);return r.json();};
    const conv=(await call('/api/teacher/conversation',fx.tokT,{classId:fx.cls.id})).conversation.id;
    const sent=await call('/api/conversations/'+conv+'/messages',fx.tokT,{content:'自然请求'});
    const {$,sandbox}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>$('messages').querySelector('.message-delivery')?.getAttribute('data-state')==='queued'});
    const turn=$('messages').querySelector('.chat-turn'),status=turn.querySelector('.message-delivery');
    assert.equal(turn.querySelector('.msg.user').textContent,'自然请求');
    assert.equal(status.parent.className,'turn-response');assert.equal(status.getAttribute('role'),'status');assert.equal(status.hidden,false);
    assert.match(status.textContent,/暂时离线/);assert.equal(status.getAttribute('data-connected'),'false');assert.equal(turn.querySelector('.msg.user').classList.contains('motion-arrival'),false);
    const {event}=await call('/api/vika/poll',token,{});
    assert.equal(event.id,sent.messageId);
    await vm.runInContext('loadHistory(true)',sandbox);
    assert.equal(status.getAttribute('data-state'),'delivered');assert.equal(status.hidden,false);
    assert.equal(status.textContent,'已领取，等待回复');assert.equal(status.getAttribute('data-connected'),'true');
    fx.db.prepare('UPDATE vika_jobs SET first_delivered_at=? WHERE id=?').run(Date.now()-360000,event.id);
    await vm.runInContext('loadHistory(true)',sandbox);
    assert.equal(status.getAttribute('data-state'),'outcome_unknown');assert.equal(status.hidden,false);assert.match(status.textContent,/结果未知/);
    await call('/api/vika/reply',token,{id:event.id,key:'late',text:'迟到回复'});
    await vm.runInContext('loadHistory(true)',sandbox);
    assert.equal(status.getAttribute('data-state'),'replied');assert.equal(status.hidden,true);assert.equal(status.textContent,'');
    assert.ok(turn.textContent.includes('迟到回复'));assert.equal(turn.querySelector('.msg.user').textContent,'自然请求');
    clearTimeout(sandbox.hsVikaPoll);sandbox.hsVikaPoll=null;
  }finally{fx.server.close();}
});

test('统一会话启动不建空会话；无班级任务只澄清，选本轮对象不清历史或草稿',async()=>{
  const fx=await fixture('chat-no-context-fixture',true);
  try{
    const single=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>!$('sendBtn').disabled});
    assert.equal(single.$('taskClassSelect'),null);assert.equal(single.$('chatTargetSelect'),null);assert.equal(fx.db.prepare('SELECT count(*) n FROM conversations').get().n,0);
    single.$('input').value='生成练习';await single.$('sendBtn').onclick();assert.equal(single.$('chatClarification').hidden,false);assert.equal(fx.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'另一个班');
    const multiple=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>!$('sendBtn').disabled});
    assert.equal(multiple.$('chatTargetSelect'),null);
    multiple.$('input').value='一份未发送草稿';
    assert.equal(fx.db.prepare('SELECT count(*) n FROM conversations').get().n,0);
    multiple.$('input').value='继续处理作业';await multiple.$('sendBtn').onclick();assert.equal(fx.db.prepare('SELECT count(*) n FROM conversations').get().n,0);
    assert.equal(multiple.$('clarifyTarget'),null);multiple.$('input').value=other.name;await multiple.$('sendBtn').onclick();
    assert.equal(fx.db.prepare('SELECT class_id FROM conversations').get().class_id,other.id);
    assert.equal(fx.db.prepare('SELECT count(*) n FROM messages').get().n,1);
    assert.match(multiple.$('messages').textContent,/继续处理作业/);
    const compose=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),ready:({$})=>!!$('taskClassSelect')&&$('taskClassSelect').children.length===3});
    assert.equal(compose.$('taskClassSelect').value,'');assert.equal(compose.$('sidebar').querySelector('select'),null);
  }finally{fx.server.close();}
});

test('切班往返期间保存默认配额，回到原班后必须重新读取实际提交的新值',async()=>{
  const fx=await fixture();
  try{
    const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'另一个班');
    const {$,sandbox}=await runPage(fx,{page:'compose',scripts:TEACHER_SCRIPTS('compose'),ready:({$})=>!!$('taskClassSelect')&&!!$('saveBtn')});
    $('taskClassSelect').value=fx.cls.id;$('taskClassSelect').onchange();
    for(let i=0;i<50&&$('saveBtn').disabled;i++)await sleep(20);
    assert.equal($('totalIn').value,'8');
    let release,started;
    const gate=new Promise(r=>release=r),hasStarted=new Promise(r=>started=r),original=sandbox.fetch;
    sandbox.fetch=async(url,opts)=>{if(String(url).endsWith('/api/teacher/quotas')&&opts?.method==='PUT'){started();await gate;}return original(url,opts);};
    $('totalIn').value='10';$('minIn').value='9';$('maxIn').value='12';
    const saving=$('saveBtn').onclick();await hasStarted;
    $('taskClassSelect').value=other.id;$('taskClassSelect').onchange();await sleep(80);
    $('taskClassSelect').value=fx.cls.id;$('taskClassSelect').onchange();await sleep(80);
    assert.equal($('totalIn').value,'8');assert.equal($('saveBtn').disabled,true);
    release();await saving;
    assert.equal($('totalIn').value,'10');assert.equal($('minIn').value,'9');assert.equal($('saveBtn').disabled,false);
    const otherSettings=await fetch(fx.base+'/api/teacher/quotas?classId='+other.id,{headers:{authorization:'Bearer '+fx.tokT}}).then(r=>r.json());
    assert.equal(otherSettings.quotas.total,8);
  }finally{fx.server.close();}
});

test('全教师页面共享导航无全局范围；单班隐藏，多班仅真实业务页面显示一个班级选择',async()=>{
  const fx=await fixture();
  try{
    for(const page of ['compose','dashboard','assignments','quotas']){
      const {$}=await runPage(fx,{page,scripts:TEACHER_SCRIPTS(page),ready:({$})=>!!$('hsUserName')&&$('taskClassScope').hidden&&(
        page==='compose'?$('totalIn')?.value==='8':page==='dashboard'?!!$('assignmentSelect').children.length:page==='assignments'?!!$('list').textContent:!!$('totalIn')?.value)});
      assert.equal($('sidebar').querySelector('select'),null);assert.equal($('taskClassSelect'),null);
    }
    const teacher=fx.db.prepare("SELECT * FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'二班');
    for(const page of ['compose','dashboard','assignments','quotas']){
      const {$}=await runPage(fx,{page,scripts:TEACHER_SCRIPTS(page),ready:({$})=>!!$('taskClassSelect')});
      assert.equal($('sidebar').querySelector('select'),null);assert.equal($('taskClassSelect').value,'');
      assert.equal($('taskClassScope').querySelectorAll('select').length,1);
      $('taskClassSelect').value=other.id;$('taskClassSelect').onchange();
      if(page==='compose'||page==='quotas'){for(let i=0;i<100&&$('saveBtn').disabled;i++)await sleep(20);assert.equal($('totalIn').value,'8');}
      if(page==='dashboard')assert.equal($('assignmentSelect').disabled,true);
    }
    for(const page of ['classes','criteria','notifications','account']){
      const {$}=await runPage(fx,{page,scripts:TEACHER_SCRIPTS(page),ready:({$})=>!$('wrap').hidden});
      assert.equal($('sidebar').querySelector('select'),null);assert.equal($('taskClassSelect'),null);
      if(page==='classes'){assert.equal($('setCurrentBtn'),null);assert.ok(!$('classList').textContent.includes('当前班级'));}
    }
  }finally{fx.server.close();}
});

test('批改名单分页：20 名收件人、筛选重置页码、切页不丢当前详情',async()=>{
 const fx=await fixture();
 try{
   const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
   const students=A.importStudents(fx.db,teacher.id,fx.cls.id,Array.from({length:19},(_,i)=>({username:'pager'+i,displayName:'合成学生 '+String(i+1).padStart(2,'0'),password:'pw'})));
   const existing=fx.db.prepare("SELECT id FROM users WHERE role='student' AND username='s1'").get();
   const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
   const draft=d.dispatch(teacher,'homework_build','save_draft',{title:'分页回归作业',unit:'分页单元',items:Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础',variantKey:'base'}))},{classId:fx.cls.id});
   const pub=d.dispatch(teacher,'homework_assign','publish',{draftId:draft.draftId,recipients:[existing,...students].map(st=>({studentId:st.id,variantKey:'base'}))},{classId:fx.cls.id});
   const item=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(pub.assignmentId);
   submitAnswers(fx.db,existing.id,pub.assignmentId,{[item.id]:'合成提交'});
   const {$,sandbox}=await runPage(fx,{page:'dashboard',scripts:TEACHER_SCRIPTS('dashboard'),ready:({$})=>!!$('studentReviewList').querySelector('[data-review-student]')});
   await vm.runInContext('load('+JSON.stringify(pub.assignmentId)+')',sandbox);
   const list=$('studentReviewList'),pager=$('studentReviewPager');
   const ids=()=>list.querySelectorAll('[data-review-student]').map(b=>b.getAttribute('data-review-student'));
   assert.equal(ids().length,10);const first=ids();assert.match(pager.textContent,/共 20 条/);
   await list.querySelector('[data-review-student="'+existing.id+'"]').onclick();
   const input=$('drawerBody').querySelector('input');input.value='未保存说明';
   pager.querySelector('[data-page="2"]').onclick();
   assert.equal(ids().length,10);assert.equal(new Set([...first,...ids()]).size,20);assert.equal($('drawerBody').querySelector('input'),input);assert.equal(input.value,'未保存说明');
   $('reviewFilter').value='submitted';$('reviewFilter').onchange();assert.equal(ids().length,1);assert.equal(ids()[0],existing.id);assert.ok(pager.textContent.includes('第 1/1 页'));
   $('reviewFilter').value='all';$('reviewQuery').value='19';$('reviewQuery').oninput();assert.equal(ids().length,1);
 }finally{fx.server.close();}
});

test('分页回归：教师班级名单、作业历史、学生作业和通知',async()=>{
 const fx=await fixture();
 try {
   const teacher=fx.db.prepare("SELECT id,role FROM users WHERE role='teacher'").get();
   const existing=fx.db.prepare("SELECT id FROM users WHERE role='student' AND username='s1'").get();
   A.importStudents(fx.db,teacher.id,fx.cls.id,Array.from({length:11},(_,i)=>({username:'pageclass'+i,displayName:'合成学生'+i,password:'pw'})));
   const d=createDispatcher({db:fx.db,handlers:[buildHandlers(),assignHandlers()]});
   for(let j=0;j<12;j++){
      const draft=d.dispatch(teacher,'homework_build','save_draft',{title:'分页作业 '+j,unit:'分页单元',items:Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'简答',difficulty:'基础',variantKey:'base'}))},{classId:fx.cls.id});
      d.dispatch(teacher,'homework_assign','publish',{draftId:draft.draftId,recipients:[{studentId:existing.id,variantKey:'base'}]},{classId:fx.cls.id});
   }
   const classes=await runPage(fx,{page:'classes',scripts:TEACHER_SCRIPTS('classes'),ready:({$})=>!!$('studentRows')?.querySelector('[data-reset]')});
   const rows=classes.$('studentRows'),pager=classes.$('studentPager');
   assert.equal(rows.querySelectorAll('[data-reset]').length,10);
   rows.querySelector('[data-reset]').onclick();
   const pass=classes.$('newPass');pass.value='unsaved';
   pager.querySelector('[data-page="2"]').onclick();
   assert.equal(rows.querySelectorAll('[data-reset]').length,2);
   assert.equal(classes.$('newPass'),pass);assert.equal(pass.value,'unsaved');
   const assignments=await runPage(fx,{page:'assignments',scripts:TEACHER_SCRIPTS('assignments'),ready:({$})=>!!$('list').querySelector('.row-item')});
   const list=assignments.$('list');
   assert.equal(list.querySelectorAll('.row-item').length,10);
   list.querySelector('[data-page="2"]').onclick();
   assert.equal(list.querySelectorAll('.row-item').length,3);
   const student=await runPage(fx,{page:'student',tokenKind:'student',scripts:['/shell.js','/student.js'],ready:({$})=>!!$('listView').querySelector('.item-row')});
   const studentList=student.$('listView');
   assert.equal(studentList.querySelectorAll('.item-row').length,10);
   studentList.querySelector('[data-page="2"]').onclick();
   assert.equal(studentList.querySelectorAll('.item-row').length,3);
   await student.$('notifBtn').onclick();
   const notices=student.$('notifView');
   assert.ok(notices.querySelector('[data-page="2"]'));
   notices.querySelector('[data-page="2"]').onclick();
   assert.match(notices.querySelector('.roster-pager').textContent,/2\/2/);
 } finally {fx.server.close();}
});

test('统一会话选择本轮对象不清历史；发送失败先核实、附件捕获原目标',async()=>{
 const fx=await fixture();
 try{
  const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'合成另一班');
  const call=async(path,body)=>{const r=await fetch(fx.base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+fx.tokT,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.ok(r.ok);return r.json();};
  const a=(await call('/api/teacher/conversation',{classId:fx.cls.id})).conversation.id,b=(await call('/api/teacher/conversation',{classId:other.id})).conversation.id;
  await call('/api/conversations/'+a+'/messages',{content:'历史A'});await call('/api/conversations/'+b+'/messages',{content:'历史B'});
  const {$,sandbox}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),ready:({$})=>!$('sendBtn').disabled&&$('messages').textContent.includes('历史A')&&$('messages').textContent.includes('历史B')});
  assert.equal($('chatTargetSelect'),null);
  const original=sandbox.fetch;let failRelease,failStarted;const gate=new Promise(r=>failRelease=r),started=new Promise(r=>failStarted=r);let target;
  sandbox.fetch=async(url,opts)=>{if(String(url).endsWith('/api/teacher/chat/messages')&&opts?.method==='POST'){target=JSON.parse(opts.body).classId;failStarted();await gate;return new Response(JSON.stringify({error:'合成发送失败'}),{status:500});}return original(url,opts);};
  $('input').value='给一班保留未确认发送';const sending=$('sendBtn').onclick();await started;assert.equal($('input').disabled,true);assert.equal(target,fx.cls.id);
  failRelease();await sending;assert.equal($('input').value,'给一班保留未确认发送');assert.ok($('sendStatus').textContent.includes('发送未确认'));assert.equal($('sendBtn').disabled,true);
  assert.match($('messages').textContent,/历史A/);assert.match($('messages').textContent,/历史B/);
  sandbox.fetch=original;await vm.runInContext('openTimeline()',sandbox);assert.equal($('sendBtn').disabled,false);assert.equal($('input').value,'给一班保留未确认发送');
  let bufRelease,bufStarted;const bufGate=new Promise(r=>bufRelease=r),bufReady=new Promise(r=>bufStarted=r);let attachPath;
  sandbox.fetch=async(url,opts)=>{if(String(url).endsWith('/attachments')){attachPath=String(url);return new Response(JSON.stringify({error:'合成拒绝附件'}),{status:500});}return original(url,opts);};
  $('attachBtn').onclick();await chooseChatTarget($,other.id);const uploading=$('attach').onchange({target:{files:[{name:'fixture.txt',type:'text/plain',size:1,arrayBuffer:async()=>{bufStarted();await bufGate;return new Uint8Array([65]).buffer;}}],value:'fixture'}});
  await bufReady;assert.equal($('input').disabled,true);bufRelease();await uploading;
  assert.ok(attachPath.includes('/api/conversations/'+b+'/attachments'));assert.ok($('sendStatus').textContent.includes('附件上传失败'));
  assert.equal($('input').value,'给一班保留未确认发送');assert.match($('messages').textContent,/历史A/);assert.match($('messages').textContent,/历史B/);assert.equal(fx.db.prepare('SELECT count(*) n FROM messages').get().n,2);
 }finally{fx.server.close();}
});

test('统一会话加载失败禁输入且可重试；旧会话人工确认不受本轮对象变化影响',async()=>{
 const token='class-confirm-synthetic-token',fx=await fixture(token);
 try{
  const call=async(path,auth,body)=>{const r=await fetch(fx.base+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify(body)});assert.ok(r.ok);return r.json();};
  const teacher=fx.db.prepare("SELECT id FROM users WHERE role='teacher'").get(),other=A.createClass(fx.db,teacher.id,'合成班B');
  const canonical=(await call('/api/teacher/conversation',fx.tokT,{classId:fx.cls.id})).conversation.id;
  const legacy=(await call('/api/conversations',fx.tokT,{classId:fx.cls.id,title:'合成旧会话'})).conversation.id;
  await call('/api/conversations/'+legacy+'/messages',fx.tokT,{content:'旧班请求草稿'});const {event}=await call('/api/vika/poll',token,{});
  await call('/api/vika/reply',token,{id:event.id,key:'scope-legacy',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'合成确认草稿',items:Array.from({length:8},(_,i)=>({prompt:'Fixture '+i,itemType:'解答',difficulty:'基础'}))}})});
  const {doc,$,sandbox}=await runPage(fx,{page:'teacher',scripts:TEACHER_SCRIPTS('teacher'),mutate:(src,code)=>src==='/teacher.js'?'let __failOnce=true;\n'+code.replace('const epoch=sendEpoch,view=viewEpoch,cursor=onlyReplies?replyCursor:0;','if(__failOnce){__failOnce=false;throw Error("合成历史失败");}const epoch=sendEpoch,view=viewEpoch,cursor=onlyReplies?replyCursor:0;'):code,ready:({$})=>!$('retryChatScope').hidden&&$('sendBtn').disabled});
  assert.equal($('attachBtn').disabled,true);assert.equal(fx.db.prepare("SELECT count(*) n FROM drafts WHERE title='合成确认草稿'").get().n,0);
  await vm.runInContext('openTimeline()',sandbox);assert.equal($('sendBtn').disabled,false);
  const button=doc.querySelectorAll('#messages button').find(x=>x.textContent.includes('确认执行'));assert.ok(button);
  assert.equal($('chatTargetSelect'),null);
  let release,started;const gate=new Promise(r=>release=r),hasStarted=new Promise(r=>started=r);let confirmedPath;const original=sandbox.fetch;
  sandbox.fetch=async(url,opts)=>{if(String(url).includes('/confirm/')){confirmedPath=String(url);started();await gate;}return original(url,opts);};
  const confirming=button.onclick();await hasStarted;assert.equal($('input').disabled,true);assert.ok(confirmedPath.includes('/api/conversations/'+legacy+'/confirm/'));assert.ok(!confirmedPath.includes(canonical));release();await confirming;
  const saved=fx.db.prepare("SELECT class_id FROM drafts WHERE title='合成确认草稿'").get();assert.equal(saved.class_id,fx.cls.id);assert.equal($('input').disabled,false);
  assert.ok($('messages').textContent.includes('合成确认草稿'));
 }finally{fx.server.close();}
});

test('历史错误配额在共享编辑器明确提示，修正前不写入',async()=>{
  const fx=await fixture();
  try{
    const key='quotas:'+fx.cls.id,raw='{"minItems":10}';
    fx.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,raw);
    const {$}=await runPage(fx,{page:'quotas',scripts:TEACHER_SCRIPTS('quotas'),ready:({$})=>$('totalIn')?.value==='8'&&$('minIn').value==='10'});
    assert.match($('quotaErr').textContent,/历史配额无效/);
    assert.equal(fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key).value,raw);
    await $('saveBtn').onclick();assert.match($('quotaErr').textContent,/总题量须在题量上下限之间/);
    assert.equal(fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key).value,raw);
    $('totalIn').value='10';await $('saveBtn').onclick();
    assert.match($('quotaSaved').textContent,/已保存/);assert.equal($('quotaErr').textContent,'');
  }finally{fx.server.close();}
});

test('历史异常题型配比必须显式清空后提交，已有合法配比不被静默移除',async()=>{
  const fx=await fixture();
  try{
    const key='quotas:'+fx.cls.id,raw='{"typeMix":{"解答":-1}}';
    const setRaw=value=>fx.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value);
    const stored=()=>fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key).value;
    setRaw(raw);
    const {$}=await runPage(fx,{page:'quotas',scripts:TEACHER_SCRIPTS('quotas'),ready:({$})=>$('totalIn')?.value==='8'&&!$('saveBtn').disabled});
    assert.equal($('typeMixRepair').hidden,false);assert.match($('quotaErr').textContent,/历史配额无效/);
    await $('saveBtn').onclick();assert.match($('quotaErr').textContent,/明确选择清空/);assert.equal(stored(),raw);
    $('resetTypeMix').onclick();assert.equal(stored(),raw);assert.match($('typeMixStatus').textContent,/保存后生效/);
    await $('saveBtn').onclick();assert.deepEqual(JSON.parse(stored()).typeMix,{});assert.equal($('typeMixRepair').hidden,true);
    setRaw('{"typeMix":{"解答":4}}');
    const valid=await runPage(fx,{page:'quotas',scripts:TEACHER_SCRIPTS('quotas'),ready:({$})=>$('totalIn')?.value==='8'&&!$('saveBtn').disabled});
    assert.equal(valid.$('typeMixRepair').hidden,true);
    valid.$('totalIn').value='9';await valid.$('saveBtn').onclick();assert.deepEqual(JSON.parse(stored()).typeMix,{解答:4});
  }finally{fx.server.close();}
});
