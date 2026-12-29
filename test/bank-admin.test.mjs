// 题库界面管理（I-31）：增改删走 HTTP 接口，校验与去重同导入口径；
// 删除不影响已发布作业的题目快照。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { importQuestionBank, listQuestionBank, importPythonQuestionBank } from '../src/question-bank.mjs';
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  importQuestionBank(db);
  const t = A.createUser(db, { role: 'teacher', username: 't1', displayName: '师一', password: 'pw1' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1] = A.importStudents(db, t.id, cls.id, [{ username: 's1', displayName: '学生甲', password: 'pw' }]);
  const standard = C.createStandard(db, { title: '高等数学A1' });
  const goal = C.createGoal(db, { unit: '函数与极限', name: '极限计算', kind: 'unit_target', standardId: standard.id });
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return { db, server, base, cls, goal, tokT: await login('t1', 'pw1'), tokS: await login('s1', 'pw') };
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const NEW_Q = {
  unit: '函数与极限', prompt: '求极限 lim(x→0) (ln(1 + 2x)) / x',
  itemType: '计算', difficulty: '基础', hint: 'ln(1 + 2x) ~ 2x',
};

test('BA1 新增题目：接口创建后可搜索到，并能选题进草稿发布给学生', async () => {
  const fx = await fixture();
  try {
    const created = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, NEW_Q);
    assert.equal(created.status, 200);
    assert.ok(created.data.question.id);
    assert.equal(created.data.question.hint, NEW_Q.hint);
    const found = await call(fx.base, 'GET', '/api/teacher/question-bank?q=ln(1', fx.tokT);
    assert.ok(found.data.questions.some((q) => q.id === created.data.question.id));
    // 选题全链：新题 + 7 道种子题凑足下限 → 存草稿 → 发布 → 学生可见
    const bank = await call(fx.base, 'GET', '/api/teacher/question-bank?unit=函数与极限', fx.tokT);
    const picked = bank.data.questions.slice(0, 8).map((q) => ({
      prompt: q.prompt, itemType: q.itemType, difficulty: q.difficulty,
      examMethod: q.examMethod ?? undefined, goalId: fx.goal.id,
    }));
    assert.ok(picked.some((p) => p.prompt === NEW_Q.prompt));
    const saved = await call(fx.base, 'POST', '/api/teacher/drafts', fx.tokT, {
      classId: fx.cls.id, title: '极限练习', unit: '函数与极限', items: picked,
    });
    assert.equal(saved.status, 200);
    const pub = await call(fx.base, 'POST', `/api/teacher/drafts/${saved.data.draftId}/publish`, fx.tokT, {});
    assert.equal(pub.status, 200);
    const detail = await call(fx.base, 'GET', `/api/student/assignments/${pub.data.assignmentId}`, fx.tokS);
    assert.ok(detail.data.items.some((i) => i.prompt === NEW_Q.prompt));
  } finally { fx.server.close(); }
});

test('BA2 新增校验：题面重复（归一化判重）与字段缺失被拒', async () => {
  const fx = await fixture();
  try {
    await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, NEW_Q);
    const dup = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, {
      ...NEW_Q, prompt: '求极限  lim(x→0) (ln(1 + 2x)) / x ', // 仅空白差异，归一化后同题面
    });
    assert.equal(dup.status, 400);
    assert.match(dup.data.error, /相同题面/);
    const empty = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, { ...NEW_Q, prompt: '  ' });
    assert.equal(empty.status, 400);
    const hardNoMethod = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, {
      unit: '函数与极限', prompt: '一道没有考法的新难题', itemType: '证明', difficulty: '困难',
    });
    assert.equal(hardNoMethod.status, 400);
    assert.match(hardNoMethod.data.error, /考法/);
  } finally { fx.server.close(); }
});

test('BA3 编辑题目：字段更新生效；改成与他题相同的题面被拒；不存在返回错误', async () => {
  const fx = await fixture();
  try {
    const created = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, NEW_Q);
    const id = created.data.question.id;
    const updated = await call(fx.base, 'PUT', `/api/teacher/question-bank/${id}`, fx.tokT, {
      ...NEW_Q, difficulty: '中等', hint: '改后的提示',
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.question.difficulty, '中等');
    assert.equal(updated.data.question.hint, '改后的提示');
    const seed = listQuestionBank(fx.db, { unit: '定积分' })[0];
    const collide = await call(fx.base, 'PUT', `/api/teacher/question-bank/${id}`, fx.tokT, {
      ...NEW_Q, prompt: seed.prompt,
    });
    assert.equal(collide.status, 400);
    assert.match(collide.data.error, /相同题面/);
    const missing = await call(fx.base, 'PUT', '/api/teacher/question-bank/no-such-id', fx.tokT, NEW_Q);
    assert.equal(missing.status, 400);
    assert.match(missing.data.error, /不存在/);
  } finally { fx.server.close(); }
});

test('BA4 删除题目：删后列表不可见，重复删除报错', async () => {
  const fx = await fixture();
  try {
    const created = await call(fx.base, 'POST', '/api/teacher/question-bank', fx.tokT, NEW_Q);
    const id = created.data.question.id;
    const del = await call(fx.base, 'DELETE', `/api/teacher/question-bank/${id}`, fx.tokT);
    assert.equal(del.status, 200);
    assert.equal(listQuestionBank(fx.db).some((q) => q.id === id), false);
    const again = await call(fx.base, 'DELETE', `/api/teacher/question-bank/${id}`, fx.tokT);
    assert.equal(again.status, 400);
    assert.match(again.data.error, /不存在/);
  } finally { fx.server.close(); }
});

test('BA5 删除已发布题目的题库行：作业快照不变，学生仍能看到原题', async () => {
  const fx = await fixture();
  try {
    const bank = await call(fx.base, 'GET', '/api/teacher/question-bank?unit=函数与极限', fx.tokT);
    const picked = bank.data.questions.slice(0, 8);
    const saved = await call(fx.base, 'POST', '/api/teacher/drafts', fx.tokT, {
      classId: fx.cls.id, title: '极限练习', unit: '函数与极限',
      items: picked.map((q) => ({
        prompt: q.prompt, itemType: q.itemType, difficulty: q.difficulty,
        examMethod: q.examMethod ?? undefined, goalId: fx.goal.id,
      })),
    });
    const pub = await call(fx.base, 'POST', `/api/teacher/drafts/${saved.data.draftId}/publish`, fx.tokT, {});
    assert.equal(pub.status, 200);
    const victim = picked[0];
    const del = await call(fx.base, 'DELETE', `/api/teacher/question-bank/${victim.id}`, fx.tokT);
    assert.equal(del.status, 200);
    const detail = await call(fx.base, 'GET', `/api/student/assignments/${pub.data.assignmentId}`, fx.tokS);
    assert.equal(detail.data.items.length, 8);
    assert.ok(detail.data.items.some((i) => i.prompt === victim.prompt), '快照里的原题仍在');
  } finally { fx.server.close(); }
});

test('BA6 题库管理接口：未登录不可写', async () => {
  const fx = await fixture();
  try {
    const res = await call(fx.base, 'POST', '/api/teacher/question-bank', null, NEW_Q);
    assert.equal(res.status, 401);
  } finally { fx.server.close(); }
});

test('private teacher bank answers and prompts are scoped, public seeds remain readable, length is enforced',async()=>{
  const fx=await fixture();
  try{
    A.createUser(fx.db,{role:'teacher',username:'t2',displayName:'Second',password:'pw2'});
    const auth=await call(fx.base,'POST','/api/login',null,{username:'t2',password:'pw2'});
    const other=auth.data.token;
    const created=await call(fx.base,'POST','/api/teacher/question-bank',fx.tokT,{...NEW_Q,referenceAnswer:'PRIVATE-TEACHER-ANSWER',ownerTeacherId:'forged'});
    assert.equal(created.status,200);
    const id=created.data.question.id;
    const own=await call(fx.base,'GET','/api/teacher/question-bank',fx.tokT);
    assert.equal(own.data.questions.find(q=>q.id===id).referenceAnswer,'PRIVATE-TEACHER-ANSWER');
    assert.equal(own.data.questions.find(q=>q.id===id).personal,true);
    const foreign=await call(fx.base,'GET','/api/teacher/question-bank',other);
    assert.equal(foreign.data.questions.some(q=>q.id===id),false);
    assert.doesNotMatch(JSON.stringify(foreign.data),/PRIVATE-TEACHER-ANSWER/);
    assert.equal((await call(fx.base,'PUT','/api/teacher/question-bank/'+id,other,{...NEW_Q,referenceAnswer:'foreign'})).status,400);
    assert.equal((await call(fx.base,'DELETE','/api/teacher/question-bank/'+id,other)).status,400);
    assert.equal(fx.db.prepare('SELECT reference_answer FROM question_bank WHERE id=?').get(id).reference_answer,'PRIVATE-TEACHER-ANSWER');
    // Both teachers may make an identical private prompt; no existence oracle.
    const otherMade=await call(fx.base,'POST','/api/teacher/question-bank',other,{...NEW_Q,referenceAnswer:'OTHER'});
    assert.equal(otherMade.status,200);
    assert.notEqual(otherMade.data.question.id,id);
    const tooLong='a'.repeat(8001);
    assert.equal((await call(fx.base,'POST','/api/teacher/question-bank',other,{...NEW_Q,prompt:'long',referenceAnswer:tooLong})).status,400);
    assert.equal((await call(fx.base,'PUT','/api/teacher/question-bank/'+id,fx.tokT,{...NEW_Q,referenceAnswer:tooLong})).status,400);
    assert.equal((await call(fx.base,'POST','/api/teacher/question-bank',other,{...NEW_Q,prompt:'wrong type',referenceAnswer:{nested:'secret'}})).status,400);
    const max=await call(fx.base,'PUT','/api/teacher/question-bank/'+id,fx.tokT,{...NEW_Q,referenceAnswer:'a'.repeat(8000)});
    assert.equal(max.status,200);
    assert.equal(max.data.question.referenceAnswer.length,8000);
    const legacy=foreign.data.questions[0];
    assert.equal(legacy.personal,false);
    assert.equal((await call(fx.base,'PUT','/api/teacher/question-bank/'+legacy.id,other,{...legacy,referenceAnswer:'private into public'})).status,400);
    assert.equal(fx.db.prepare('SELECT reference_answer FROM question_bank WHERE id=?').get(legacy.id).reference_answer,'');
    importPythonQuestionBank(fx.db);
    const pub=(await call(fx.base,'GET','/api/teacher/question-bank?unit='+encodeURIComponent('Python 嵌套循环'),other)).data.questions;
    assert.equal(pub.length,24);
    assert.ok(pub.every(q=>q.referenceAnswer&&q.editable===false&&!q.personal));
    assert.equal((await call(fx.base,'PUT','/api/teacher/question-bank/'+pub[0].id,other,{...pub[0],referenceAnswer:'tampered'})).status,400);
    assert.equal((await call(fx.base,'DELETE','/api/teacher/question-bank/'+pub[0].id,other)).status,400);
  }finally{fx.server.close();}
});
