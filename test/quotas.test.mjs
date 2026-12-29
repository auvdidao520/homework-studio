// 配额配置页（I-30）：数据层 getQuotas/setQuotas 已存在（I-08），
// 本文件只验 HTTP 层：读默认、写覆盖持久化、非法值被拒、越权被拒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createAppServer } from '../src/server.mjs';
import {DEFAULT_QUOTAS,setQuotas,QuotaValidationError} from '../src/config.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw2' });
  const cls = A.createClass(db, t.id, '一班');
  const cls2 = A.createClass(db, t2.id, '二班');
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return { db, server, base, cls, cls2, tokT: await login('t1', 'pw1'), tokT2: await login('t2', 'pw2') };
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('Q1 未配过：读到默认值（总 8、下限 8、上限 60、难度 4/3/1）', async () => {
  const fx = await fixture();
  try {
    const r = await call(fx.base, 'GET', `/api/teacher/quotas?classId=${fx.cls.id}`, fx.tokT);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.quotas, {
      total: 8, minItems: 8, maxItems: 60,
      difficultyMix: { '基础': 4, '中等': 3, '困难': 1 }, typeMix: {},
    });
  } finally { fx.server.close(); }
});

test('Q2 写覆盖持久化：再读即新值，只改本班', async () => {
  const fx = await fixture();
  try {
    const put = await call(fx.base, 'PUT', '/api/teacher/quotas', fx.tokT, {
      classId: fx.cls.id,
      quotas: { total: 10, minItems: 6, maxItems: 12, difficultyMix: { '基础': 5, '中等': 3, '困难': 2 } },
    });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.quotas.total, 10);
    assert.equal(put.data.quotas.minItems, 6);
    assert.deepEqual(put.data.quotas.difficultyMix, { '基础': 5, '中等': 3, '困难': 2 });
    const reread = await call(fx.base, 'GET', `/api/teacher/quotas?classId=${fx.cls.id}`, fx.tokT);
    assert.equal(reread.data.quotas.total, 10);
    const other = await call(fx.base, 'GET', `/api/teacher/quotas?classId=${fx.cls2.id}`, fx.tokT2);
    assert.equal(other.data.quotas.total, 8, '另一班不受影响');
  } finally { fx.server.close(); }
});

test('Q3 非法值被拒且不落库：总量 0、下限超上限、总量出界、难度负数、非整数、未知难度', async () => {
  const fx = await fixture();
  try {
    const bad = [
      { total: 0 },
      { total: 10, minItems: 10, maxItems: 6 },
      { total: 5, minItems: 8, maxItems: 60 },
      { total: 10, minItems: 6, maxItems: 12, difficultyMix: { '基础': -1 } },
      { total: 8.5 },
      { total: 10, minItems: 6, maxItems: 12, difficultyMix: { '超难': 1 } },
      { total: '10' },
    ];
    for (const quotas of bad) {
      const r = await call(fx.base, 'PUT', '/api/teacher/quotas', fx.tokT, { classId: fx.cls.id, quotas });
      assert.equal(r.status, 400, JSON.stringify({ quotas, r }));
      assert.ok(r.data.error);
    }
    const reread = await call(fx.base, 'GET', `/api/teacher/quotas?classId=${fx.cls.id}`, fx.tokT);
    assert.equal(reread.data.quotas.total, 8, '非法写入后仍为默认值');
  } finally { fx.server.close(); }
});

test('Q4 越权被拒：他人班级、缺 classId 均为 403', async () => {
  const fx = await fixture();
  try {
    const other = await call(fx.base, 'GET', `/api/teacher/quotas?classId=${fx.cls2.id}`, fx.tokT);
    assert.equal(other.status, 403);
    const putOther = await call(fx.base, 'PUT', '/api/teacher/quotas', fx.tokT,
      { classId: fx.cls2.id, quotas: { total: 10 } });
    assert.equal(putOther.status, 403);
    const noClass = await call(fx.base, 'GET', '/api/teacher/quotas', fx.tokT);
    assert.equal(noClass.status, 403);
  } finally { fx.server.close(); }
});

test('Q5 partial overrides replace stored override and validate the effective defaults; rejected writes are zero changes',async()=>{
  const fx=await fixture();
  try {
    const put=quotas=>call(fx.base,'PUT','/api/teacher/quotas',fx.tokT,{classId:fx.cls.id,quotas});
    const get=()=>call(fx.base,'GET','/api/teacher/quotas?classId='+fx.cls.id,fx.tokT);
    const key='quotas:'+fx.cls.id;
    const stored=()=>fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    for(const bad of [{minItems:10},{maxItems:4},{total:5},{unknown:1},[],false,'',12,{difficultyMix:null},{typeMix:[]},{minItems:null},{difficultyMix:{unknown:1}}]){
      assert.equal((await put(bad)).status,400,JSON.stringify(bad));
      assert.equal(stored(),undefined);
    }
    const complete=await put({total:12,minItems:10,maxItems:20,difficultyMix:{基础:5,中等:4,困难:3},typeMix:{解答:6}});
    assert.equal(complete.status,200);
    const before=stored();
    assert.equal((await put({minItems:10})).status,400,'must not merge previous total=12');
    assert.equal(stored(),before);
    const partial=await put({total:10,difficultyMix:{基础:7}});
    assert.equal(partial.status,200);
    assert.deepEqual(partial.data.quotas,{total:10,minItems:8,maxItems:60,difficultyMix:{基础:7,中等:3,困难:1},typeMix:{}});
    assert.deepEqual((await get()).data,partial.data);
    for(const reset of [{},null,undefined]){
      assert.equal((await put({total:10})).status,200);
      assert.deepEqual((await put(reset)).data.quotas,DEFAULT_QUOTAS);
    }
    assert.throws(()=>setQuotas(fx.db,fx.cls.id,{maxItems:4}),QuotaValidationError);
    assert.equal(stored(),'{}');
  } finally {fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});

test('Q6 historical invalid or malformed override stays unchanged until an explicit valid replacement; old drafts and assignments remain frozen',async()=>{
  const fx=await fixture();
  try{
    const key='quotas:'+fx.cls.id;
    const put=quotas=>call(fx.base,'PUT','/api/teacher/quotas',fx.tokT,{classId:fx.cls.id,quotas});
    const get=()=>call(fx.base,'GET','/api/teacher/quotas?classId='+fx.cls.id,fx.tokT);
    const save=title=>call(fx.base,'POST','/api/teacher/drafts',fx.tokT,{title,classId:fx.cls.id,items:Array.from({length:8},(_,i)=>({prompt:title+i,itemType:'解答',difficulty:'基础'}))});
    const draft=(await save('Frozen draft')).data.draftId;
    const pubDraft=(await save('Frozen assignment')).data.draftId;
    const actor=fx.db.prepare("SELECT id FROM users WHERE username='t1'").get();
    A.importStudents(fx.db,actor.id,fx.cls.id,[{username:'s1',displayName:'Student',password:'pw'}]);
    const publication=await call(fx.base,'POST','/api/teacher/drafts/'+pubDraft+'/publish',fx.tokT,{});
    assert.equal(publication.status,200);
    const snapshots=()=>({
      drafts:fx.db.prepare('SELECT * FROM drafts ORDER BY id').all(),
      assignments:fx.db.prepare('SELECT * FROM assignments ORDER BY id').all(),
      draftItems:fx.db.prepare('SELECT * FROM draft_items ORDER BY id').all(),
      assignmentItems:fx.db.prepare('SELECT * FROM assignment_items ORDER BY id').all(),
    });
    assert.ok(draft);
    const before=snapshots();
    for(const raw of ['{"minItems":10}','{"maxItems":4}','not json','null','{"difficultyMix":null}']){
      fx.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,raw);
      const legacy=await get();
      assert.equal(legacy.status,200);assert.match(legacy.data.warning,/历史配额无效/);
      assert.equal(fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key).value,raw);
      assert.equal((await put({maxItems:4})).status,400);
      assert.equal(fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key).value,raw);
      assert.deepEqual(snapshots(),before);
    }
    const fixed=await put({total:10,minItems:10,maxItems:20});
    assert.equal(fixed.status,200);assert.equal((await get()).data.warning,undefined);
    assert.deepEqual(snapshots(),before);
  }finally{fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});

test('Q7 legacy invalid quota blocks new drafts and planning; direct overrides cannot bypass the effective range',async()=>{
  const fx=await fixture();
  try{
    const actor=fx.db.prepare("SELECT * FROM users WHERE username='t1'").get(), key='quotas:'+fx.cls.id;
    const d=createDispatcher({db:fx.db,handlers:buildHandlers()});
    const ctx={classId:fx.cls.id};
    const items=Array.from({length:8},(_,i)=>({prompt:'Quota '+i,itemType:'解答',difficulty:'基础'}));
    const save=quotas=>d.dispatch(actor,'homework_build','save_draft',{title:'Draft',items,...(quotas===undefined?{}:{quotas})},ctx);
    const plan=quotas=>d.dispatch(actor,'homework_build','plan',{mode:'by_goal',...(quotas===undefined?{}:{quotas})},ctx);
    const count=()=>fx.db.prepare('SELECT count(*) AS n FROM drafts').get().n;
    const raw=()=>fx.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    for(const old of ['{"total":0}','{"minItems":10}','{"maxItems":4}','not json','{"typeMix":null}','{"difficultyMix":{"超难":2}}']){
      fx.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,old);
      const http=await call(fx.base,'POST','/api/teacher/drafts',fx.tokT,{classId:fx.cls.id,title:'Invalid',items});
      assert.equal(http.status,400,old);assert.equal(http.data.code,'invalid_params');
      assert.throws(()=>save({total:8,minItems:8,maxItems:60,typeMix:{}}),e=>e.code==='invalid_params');
      assert.throws(()=>plan(),e=>e.code==='invalid_params');
      assert.equal(count(),0);assert.equal(raw(),old);
      const context=await call(fx.base,'GET','/api/teacher/build-context?classId='+fx.cls.id+'&unit=test',fx.tokT);
      assert.equal(context.status,200);assert.match(context.data.quotaWarning,/班级配额无效/);
    }
    const fixed=await call(fx.base,'PUT','/api/teacher/quotas',fx.tokT,{classId:fx.cls.id,quotas:{total:10,minItems:6,maxItems:12,typeMix:{解答:4}}});
    assert.equal(fixed.status,200);const before=raw();
    for(const override of [{minItems:11},{maxItems:9},{total:5},{total:0},{maxItems:'60'},{typeMix:{解答:-1}},{difficultyMix:null},{unknown:1}]){
      assert.throws(()=>save(override),e=>e.code==='invalid_params',JSON.stringify(override));
      assert.throws(()=>plan(override),e=>e.code==='invalid_params',JSON.stringify(override));
      assert.equal(count(),0);assert.equal(raw(),before);
    }
    const built=save({total:8,difficultyMix:{基础:8}});
    assert.equal(count(),1);
    const frozen=JSON.parse(fx.db.prepare('SELECT quotas FROM drafts WHERE id=?').get(built.draftId).quotas);
    assert.deepEqual(frozen,{total:8,minItems:6,maxItems:12,difficultyMix:{基础:8},typeMix:{解答:4}});
    assert.deepEqual(plan({total:8,difficultyMix:{基础:8}}).quotas,frozen);
    assert.equal(raw(),before);
  }finally{fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});
