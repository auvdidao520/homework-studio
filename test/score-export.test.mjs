// 看板成绩导出 CSV（I-35）：与看板同一口径——判定汇总看逐题最近一次
// 提交，参考分看首次提交（learning 现算）；无可判题参考分留空而非 0。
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
import { createAppServer } from '../src/server.mjs';

async function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw-t' });
  const t2 = A.createUser(db, { role: 'teacher', username: 't2', displayName: '师二', password: 'pw-t2' });
  const cls = A.createClass(db, t.id, '一班');
  const [s1, s2, s3] = A.importStudents(db, t.id, cls.id, [
    { username: 's1', displayName: '学生甲', password: 'pw' },
    { username: 's2', displayName: '学生乙', password: 'pw' },
    { username: 's3', displayName: '学生丙', password: 'pw' },
  ]);
  const standard = C.createStandard(db, { title: '一元一次方程' });
  const goal = C.createGoal(db, { unit: '一元一次方程', name: '列式求解', kind: 'unit_target', standardId: standard.id });
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()] });
  const ctx = { classId: cls.id };
  const items = Array.from({ length: 8 }, (_, i) => ({
    prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础', goalId: goal.id,
  }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft', { title: '练习', unit: '一元一次方程', items }, ctx);
  const pub = d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, ctx);
  const rows = db.prepare('SELECT id FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub.assignmentId);
  const judgeAll = (verdicts) => {
    const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
    for (const task of tasks) {
      const v = verdicts[task.answerId];
      if (v) d.dispatch(t, 'homework_check', 'record_judgment', { answerId: task.answerId, ...v }, ctx);
    }
  };
  const answerIdOf = (studentId, itemId) => db.prepare(
    `SELECT an.id FROM answers an JOIN submissions s ON s.id = an.submission_id
     WHERE s.student_id = ? AND an.assignment_item_id = ? ORDER BY s.received_at DESC LIMIT 1`,
  ).get(studentId, itemId).id;
  // 甲：首次 item0 错、item1 对；订正后 item0 改对
  submitAnswers(db, s1.id, pub.assignmentId, { [rows[0].id]: '答甲错', [rows[1].id]: '答甲对' });
  judgeAll({
    [answerIdOf(s1.id, rows[0].id)]: { verdict: 'wrong', evidenceQuote: '答甲错', cause: '列式漏条件' },
    [answerIdOf(s1.id, rows[1].id)]: { verdict: 'correct', evidenceQuote: '答甲对' },
  });
  setRevisionOpen(db, t.id, pub.assignmentId, true);
  submitAnswers(db, s1.id, pub.assignmentId, { [rows[0].id]: '答甲改对' }, { kind: 'revision' });
  judgeAll({ [answerIdOf(s1.id, rows[0].id)]: { verdict: 'correct', evidenceQuote: '答甲改对' } });
  // 乙：交了但一份未判、一份空白；丙：未交
  submitAnswers(db, s2.id, pub.assignmentId, { [rows[0].id]: '答乙未判', [rows[1].id]: '' });
  const server = createAppServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  })).json()).token;
  return {
    db, t, d, ctx, server, base, cls, goal, s1, s2, s3, pub,
    tokT: await login('t', 'pw-t'), tokT2: await login('t2', 'pw-t2'), tokS: await login('s1', 'pw'),
  };
}

async function getCsv(fx, token, qs) {
  const res = await fetch(`${fx.base}/api/teacher/dashboard-export?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: res.status, type: res.headers.get('content-type') ?? '', text: await res.text() };
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split('\r\n').filter((l) => l.length);
  const header = lines[0].split(',');
  const rows = lines.slice(1).map((l) => {
    const cells = l.split(',');
    return Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']));
  });
  return { header, rows };
}

const qs = (fx) => `classId=${fx.cls.id}&assignmentId=${fx.pub.assignmentId}`;

test('EX1 导出成功：CSV 类型、BOM、表头含参考分列、每名收件人一行', async () => {
  const fx = await fixture();
  try {
    const { status, type, text } = await getCsv(fx, fx.tokT, qs(fx));
    assert.equal(status, 200);
    assert.match(type, /text\/csv/);
    const raw = await (await fetch(`${fx.base}/api/teacher/dashboard-export?${qs(fx)}`, {
      headers: { authorization: `Bearer ${fx.tokT}` },
    })).arrayBuffer();
    assert.deepEqual([...new Uint8Array(raw).slice(0, 3)], [0xef, 0xbb, 0xbf], '带 BOM，Excel 打开不乱码');
    const { header, rows } = parseCsv(text);
    for (const col of ['学生', '提交状态', '达到要求', '未达到', '待判断', '空白', '参考分·列式求解']) {
      assert.ok(header.includes(col), `表头缺 ${col}`);
    }
    assert.equal(rows.length, 3);
  } finally { fx.server.close(); }
});

test('EX2 甲：判定汇总仅看最近整份提交，参考分与看板学情同值（看首次）', async () => {
  const fx = await fixture();
  try {
    const { text } = await getCsv(fx, fx.tokT, qs(fx));
    const { rows } = parseCsv(text);
    const jia = rows.find((r) => r['学生'] === '学生甲');
    assert.equal(jia['提交状态'], '已交');
    assert.equal(jia['提交轮次'], '2');
    assert.equal(jia['达到要求'], '1'); // 只有订正轮次的 item0，旧 item1 不再补入
    assert.equal(jia['未达到'], '0'); // 首次的错已被订正轮次覆盖（讲评口径）
    const dashRes = await fetch(`${fx.base}/api/teacher/dashboard?classId=${fx.cls.id}&assignmentId=${fx.pub.assignmentId}`, {
      headers: { authorization: `Bearer ${fx.tokT}` },
    });
    const dash = await dashRes.json();
    const g = dash.learning.students.find((s) => s.studentId === fx.s1.id).goals.find((x) => x.goalId === fx.goal.id);
    assert.equal(jia['参考分·列式求解'], g.score === null ? '' : String(g.score), '参考分与看板学情矩阵逐格一致');
    assert.notEqual(jia['参考分·列式求解'], '', '甲有可判题，参考分不应为空');
  } finally { fx.server.close(); }
});

test('EX3 乙：未判与空白分别计数，无可判题参考分留空而非 0', async () => {
  const fx = await fixture();
  try {
    const { text } = await getCsv(fx, fx.tokT, qs(fx));
    const { rows } = parseCsv(text);
    const yi = rows.find((r) => r['学生'] === '学生乙');
    assert.equal(yi['提交状态'], '已交');
    assert.equal(yi['待判断'], '1');
    assert.equal(yi['空白'], '1');
    assert.equal(yi['参考分·列式求解'], '');
  } finally { fx.server.close(); }
});

test('EX4 丙：未交学生一行齐全，参考分留空', async () => {
  const fx = await fixture();
  try {
    const { text } = await getCsv(fx, fx.tokT, qs(fx));
    const { rows } = parseCsv(text);
    const bing = rows.find((r) => r['学生'] === '学生丙');
    assert.equal(bing['提交状态'], '未交');
    assert.equal(bing['提交轮次'], '0');
    assert.equal(bing['参考分·列式求解'], '');
  } finally { fx.server.close(); }
});

test('EX5 权限与参数：他人班级 403、缺作业参数 400、学生不可导出', async () => {
  const fx = await fixture();
  try {
    assert.equal((await getCsv(fx, fx.tokT2, qs(fx))).status, 403);
    assert.equal((await getCsv(fx, fx.tokT, `classId=${fx.cls.id}`)).status, 400);
    assert.equal((await getCsv(fx, fx.tokS, qs(fx))).status, 403);
  } finally { fx.server.close(); }
});

test('CSV rows match dashboard and own paper for sparse revisions, teacher override, blank, partial and unjudgeable',async()=>{
  const fx=await fixture();
  try{
    const {db,t,d,ctx}=fx;
    const items=Array.from({length:8},(_,i)=>({prompt:'变体题 '+i,itemType:'解答',difficulty:'基础',variantKey:i<6?'base':'A',goalId:fx.goal.id}));
    items.push({prompt:'B 一',itemType:'解答',difficulty:'基础',variantKey:'B',goalId:fx.goal.id},{prompt:'B 二',itemType:'解答',difficulty:'基础',variantKey:'B',goalId:fx.goal.id});
    const draft=d.dispatch(t,'homework_build','save_draft',{title:'变体',unit:'一元一次方程',items},ctx);
    const pub=d.dispatch(t,'homework_assign','publish',{draftId:draft.draftId,recipients:[{studentId:fx.s1.id,variantKey:'A'},{studentId:fx.s2.id,variantKey:'B'}]},ctx);
    const list=variant=>db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? AND variant_key=? ORDER BY ordinal').all(pub.assignmentId,variant).map(r=>r.id);
    const base=list('base'),a=list('A'),b=list('B');
    const answer=(studentId,item)=>db.prepare(`SELECT an.id FROM answers an JOIN submissions s ON s.id=an.submission_id WHERE s.assignment_id=? AND s.student_id=? AND an.assignment_item_id=? ORDER BY s.received_at DESC,s.rowid DESC LIMIT 1`).get(pub.assignmentId,studentId,item).id;
    const manual=(studentId,item,verdict)=>d.dispatch(t,'homework_check','manual_judge',{answerId:answer(studentId,item),verdict,cause:'synthetic evidence'},ctx);
    submitAnswers(db,fx.s1.id,pub.assignmentId,{[base[0]]:'旧答正确',[a[0]]:'旧答错误'});
    manual(fx.s1.id,base[0],'correct');manual(fx.s1.id,a[0],'wrong');
    setRevisionOpen(db,t.id,pub.assignmentId,true);
    submitAnswers(db,fx.s1.id,pub.assignmentId,{[a[0]]:'订正正确',[a[1]]:'  ',[base[1]]:'待判断'},{kind:'revision'});
    const id=answer(fx.s1.id,a[0]);
    d.dispatch(t,'homework_check','record_judgment',{answerId:id,verdict:'wrong',evidenceQuote:'订正正确',cause:'synthetic'},ctx);
    d.dispatch(t,'homework_check','correct',{answerId:id,verdict:'correct',reason:'教师复核'},ctx);
    submitAnswers(db,fx.s2.id,pub.assignmentId,{[base[0]]:'部分正确',[b[0]]:'暂无法判断',[b[1]]:'错误',[base[2]]:'正确'});
    manual(fx.s2.id,base[0],'partial');manual(fx.s2.id,b[0],'unjudgeable');manual(fx.s2.id,b[1],'wrong');manual(fx.s2.id,base[2],'correct');
    const path=`classId=${fx.cls.id}&assignmentId=${pub.assignmentId}`;
    const csv=(await getCsv(fx,fx.tokT,path)).text,rows=parseCsv(csv).rows;
    const dash=await(await fetch(fx.base+'/api/teacher/dashboard?'+path,{headers:{authorization:'Bearer '+fx.tokT}})).json();
    assert.equal(rows.length,2);
    const columns=['达到要求','部分达到','未达到','暂无法判断','待判断','空白'];
    assert.deepEqual(columns.map(k=>rows.find(x=>x['学生']==='学生甲')[k]),['1','0','0','0','1','1']);
    assert.deepEqual(columns.map(k=>rows.find(x=>x['学生']==='学生乙')[k]),['1','1','1','1','0','0']);
    for(const row of dash.submissions){
      const csvRow=rows.find(x=>x['学生']===row.displayName);
      assert.equal(Number(csvRow['待判断']),row.pendingCount);
      assert.equal(Number(csvRow['暂无法判断']),row.reviewCount);
      assert.equal(columns.slice(0,3).reduce((n,k)=>n+Number(csvRow[k]),0),row.judgedCount);
    }
    const detail=await(await fetch(fx.base+'/api/teacher/student-detail?'+path+'&studentId='+fx.s1.id,{headers:{authorization:'Bearer '+fx.tokT}})).json();
    assert.equal(detail.items.find(x=>x.itemId===base[0]).currentRound,null);
    assert.equal(detail.items.find(x=>x.itemId===a[0]).currentRound.judgment.source,'teacher');
    assert.equal(detail.items.some(x=>b.includes(x.itemId)),false);
  }finally{fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});

test('formula markers and sneaky prefixes in textual CSV cells are neutralized; ordinary and numeric cells unchanged',async()=>{
  const {csvEscape,csvTextEscape,buildScoreCsv}=await import('../src/score-export.mjs');
  for(const text of ['=1+1','+1','-1','@formula','   =1','\t=1','\r=1','\n=1','\u0000+1','\u200b@x','＝1','\tplain']){
    assert.equal(csvTextEscape(text),csvEscape("'"+text));
  }
  for(const v of ['Normal name','普通用户','  ordinary','含,逗号"引号','2026-12-29T12:00:00Z'])assert.equal(csvTextEscape(v),csvEscape(v));
  assert.equal(csvEscape(-12),'-12');
  const fx=await fixture();
  try{
    fx.db.prepare('UPDATE users SET display_name=? WHERE id=?').run('  \t=1+1,"quoted"',fx.s1.id);
    fx.db.prepare('UPDATE goals SET name=? WHERE id=?').run('=SUM(1,2)',fx.goal.id);
    const response=await getCsv(fx,fx.tokT,qs(fx));
    assert.equal(response.status,200);
    assert.ok(response.text.includes(csvTextEscape('  \t=1+1,"quoted"')));
    assert.ok(response.text.includes(csvTextEscape('参考分·=SUM(1,2)')));
    const negative=buildScoreCsv(fx.db,{assignmentId:fx.pub.assignmentId,students:[{studentId:fx.s1.id,displayName:'-1',variantKey:'base',status:'received',rounds:1}],learning:{students:[{studentId:fx.s1.id,goals:[{goalId:'g',goalName:'g',score:-12}]}]}});
    assert.match(negative,/'-1,已交,1,/);
    assert.match(negative,/,-12\r\n$/);
  }finally{fx.server.closeAllConnections();fx.server.close();fx.db.close();}
});
