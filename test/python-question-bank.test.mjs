import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createUser} from '../src/accounts.mjs';
import {openDb,migrate,MIGRATIONS} from '../src/db.mjs';
import {importQuestionBank,importPythonQuestionBank,listQuestionBank,createQuestion,updateQuestion,PYTHON_NESTED_LOOP_SEED,PYTHON_BANK_UNIT,PYTHON_BANK_SOURCE} from '../src/question-bank.mjs';

test('Python 教学素材：新增24道、三级各8道、全部带教师答案与提示；历史题库不变',()=>{
  const db=openDb(':memory:');
  importQuestionBank(db);
  const old=db.prepare('SELECT * FROM question_bank ORDER BY id').all();
  assert.equal(old.length,33);
  assert.equal(importPythonQuestionBank(db).added,24);
  assert.equal(importPythonQuestionBank(db).added,0);
  const rows=listQuestionBank(db,{unit:PYTHON_BANK_UNIT});
  assert.equal(rows.length,24);
  const ids=new Set(rows.map(r=>r.id));
  assert.equal(ids.size,24);
  for(const difficulty of ['基础','中等','困难']){
    const tier=rows.filter(r=>r.difficulty===difficulty);
    assert.equal(tier.length,8);
    for(const r of tier){
      assert.ok(r.referenceAnswer&&r.hint&&r.concept);
      assert.equal(r.source,PYTHON_BANK_SOURCE);
      if(difficulty==='困难')assert.ok(r.examMethod);
    }
  }
  assert.deepEqual(db.prepare("SELECT * FROM question_bank WHERE source='' ORDER BY id").all(),old);
  db.close();
});

test('重名与编辑：原有题目不被覆盖，用户输入不能伪造可信来源',()=>{
  const db=openDb(':memory:');
  const seed=PYTHON_NESTED_LOOP_SEED[0];
  const teacher=createUser(db,{role:'teacher',username:'owner',displayName:'Owner',password:'pw'});
  const other=createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
  const original=createQuestion(db,{...seed,hint:'',referenceAnswer:'私有示例答案'},teacher.id);
  assert.equal(original.source,'');
  assert.equal(original.concept,'');
  assert.equal(importPythonQuestionBank(db).added,24,'private row must not suppress public seed');
  assert.deepEqual(listQuestionBank(db,{},teacher.id).find(r=>r.id===original.id),original);
  assert.equal(listQuestionBank(db,{},other.id).some(r=>r.id===original.id),false);
  const trusted=listQuestionBank(db,{},other.id).find(r=>r.source===PYTHON_BANK_SOURCE);
  assert.ok(trusted.referenceAnswer);
  assert.equal(trusted.editable,false);
  assert.throws(()=>updateQuestion(db,trusted.id,{...trusted,prompt:trusted.prompt+' (改编)'},teacher.id),/公共素材/);
  const edited=updateQuestion(db,original.id,{...original,referenceAnswer:'新的私有示例答案'},teacher.id);
  assert.equal(edited.referenceAnswer,'新的私有示例答案');
  db.close();
});

test('v10 升级至最新迁移：原始题面、提示与 ID 保持，默认安全字段为空',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
  for(const m of MIGRATIONS.filter(m=>m.version<=10)){
    db.exec(m.sql);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version,m.name,'old');
  }
  db.prepare('INSERT INTO question_bank(id,unit,prompt,item_type,difficulty,hint,created_at) VALUES (?,?,?,?,?,?,?)').run('old','unit','旧题','解答','基础','旧提示','old');
  migrate(db);migrate(db);
  assert.deepEqual({...db.prepare('SELECT id,prompt,hint,reference_answer,source,concept,owner_teacher_id FROM question_bank WHERE id=?').get('old')},{id:'old',prompt:'旧题',hint:'旧提示',reference_answer:'',source:'',concept:'',owner_teacher_id:null});
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  db.close();
});

test('强化题库参考答案：以独立枚举复核二维矩阵、组合计数、窗口与旋转示例',()=>{
  const row=(tier,concept)=>PYTHON_NESTED_LOOP_SEED.filter(r=>r.difficulty===tier&&r.concept===concept)[0];
  const arr=(n)=>Array.from({length:n},(_,i)=>i);
  const M=[[2,5,1],[8,3,4]];
  assert.ok(row('基础','执行顺序').referenceAnswer.includes(arr(3).flatMap(j=>arr(2).map(i=>M[i][j])).join('、')));
  const square=[[1,0,1],[1,1,0],[0,1,1]];
  const upper=square.flatMap((r,i)=>r.slice(i+1)).reduce((a,b)=>a+b,0);
  assert.equal(upper,1);
  assert.ok(row('中等','变量依赖').referenceAnswer.includes('结果为 '+upper));
  const adjacent=[[1,0,1,1],[0,1,1,0]].flatMap(r=>r.slice(0,-1).map((x,j)=>Number(x===1&&r[j+1]===1))).reduce((a,b)=>a+b);
  assert.equal(adjacent,2);
  assert.ok(row('中等','range边界').referenceAnswer.includes('答案 '+adjacent));
  const mask=arr(5).map(i=>arr(5).map(j=>i===0||j===0||i===4||j===4||i===j||i+j===4?'#':'.').join('')).join('\n');
  assert.ok(row('中等','分行输出').referenceAnswer.includes(mask));
  const pairs=arr(6).flatMap(i=>arr(6).filter(j=>i<j&&(i+j)%3===0).map(j=>[i,j]));
  assert.equal(pairs.length,5);
  assert.ok(row('中等','循环次数').referenceAnswer.includes('成功'+pairs.length+'次'));
  const base=[[0,1,0],[0,0,0],[1,0,0]];
  const marked=base.map((r,i)=>r.map((_,j)=>Number(r.includes(1)||base.some(x=>x[j]===1))));
  assert.ok(row('困难','循环次数').referenceAnswer.includes(JSON.stringify(marked).replaceAll(',',',')));
  const vals=[1,2,4,5,8,10], count=vals.flatMap((x,i)=>vals.slice(i+1).filter(y=>x+y<=10)).length;
  assert.equal(count,8);
  assert.ok(row('困难','循环控制').referenceAnswer.includes('结果'+count));
  const triples=arr(7).map(x=>x+1).flatMap(a=>arr(7).map(x=>x+1).filter(b=>a<b&&a+b<=7).map(b=>[a,b,a+b]));
  assert.equal(triples.length,9);
  for(const a of triples)assert.ok(row('困难','变量依赖').referenceAnswer.includes('('+a.join(',')+')'));
  const grid=[[2,-3,4],[-1,5,-2],[3,0,1]], windows=arr(2).flatMap(i=>arr(2).map(j=>grid[i][j]+grid[i][j+1]+grid[i+1][j]+grid[i+1][j+1]));
  assert.deepEqual(windows,[3,4,7,4]);
  assert.ok(row('困难','累加器').referenceAnswer.includes(windows.join('、')));
  const letters=[['A','B','C'],['D','E','F']];
  const rotated=arr(3).map(j=>arr(2).reverse().map(i=>letters[i][j]));
  assert.ok(row('困难','分行输出').referenceAnswer.includes(JSON.stringify(rotated).replaceAll('"',"'")));
  const original=[[1,2,3],[4,5,6],[7,8,9]],transposed=arr(3).map(j=>arr(3).map(i=>original[i][j]));
  assert.ok(row('困难','range边界').referenceAnswer.includes(JSON.stringify(transposed)));
});

test('v11 的无主私人答案保留但不可访问；公共无答案旧题仍共享',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
  for(const m of MIGRATIONS.filter(m=>m.version<=11)){
    db.exec(m.sql);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version,m.name,'old');
  }
  const insert=db.prepare('INSERT INTO question_bank(id,unit,prompt,item_type,difficulty,hint,created_at,reference_answer) VALUES (?,?,?,?,?,?,?,?)');
  insert.run('unknown','unit','旧私人答案题','解答','基础','','old','SECRET-ORPHAN');
  insert.run('legacy','unit','旧公共题','解答','基础','','old','');
  migrate(db);
  const teacher=createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
  const visible=listQuestionBank(db,{},teacher.id);
  assert.deepEqual(visible.map(r=>r.id),['legacy']);
  assert.equal(db.prepare('SELECT reference_answer FROM question_bank WHERE id=?').get('unknown').reference_answer,'SECRET-ORPHAN');
  assert.throws(()=>updateQuestion(db,'unknown',{unit:'unit',prompt:'overwrite',itemType:'解答',difficulty:'基础'},teacher.id),/不存在/);
  db.close();
});
