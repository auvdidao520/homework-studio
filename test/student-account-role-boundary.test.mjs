import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';

const student=(username='new-student')=>({username,displayName:'Test '+username,password:'pw'});
async function fixture(t){
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'teacher-old'});
  const other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'other-old'});
  const c1=A.createClass(db,teacher.id,'Class A'),c2=A.createClass(db,other.id,'Class B');
  const [s1]=A.importStudents(db,teacher.id,c1.id,[{...student('s1'),password:'old-s1'}]);
  const [s2]=A.importStudents(db,other.id,c2.id,[{...student('s2'),password:'old-s2'}]);
  const token=A.createSession(db,teacher.id),otherToken=A.createSession(db,other.id),studentToken=A.createSession(db,s1.id);
  const server=createAppServer({db,vika:null});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close()});
  const base='http://127.0.0.1:'+server.address().port;
  async function post(path,body,{auth=token,raw=false}={}){
    const res=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:raw?body:JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  }
  const importPath='/api/teacher/classes/'+c1.id+'/students/import';
  const resetPath=id=>'/api/teacher/students/'+id+'/reset-password';
  const counts=()=>[db.prepare('SELECT count(*) n FROM users').get().n,db.prepare('SELECT count(*) n FROM class_members').get().n,db.prepare("SELECT count(*) n FROM users WHERE role='teacher'").get().n];
  return {db,teacher,other,c1,c2,s1,s2,post,importPath,resetPath,token,otherToken,studentToken,counts};
}
test('学生批量导入：role 与任意额外字段拒绝，整批没有新增账号或成员',async t=>{
  const f=await fixture(t),before=f.counts();
  for(const extra of [{role:'teacher'},{role:'student'},{id:'evil'},{password_hash:'evil'},{classId:f.c2.id}]){
    const r=await f.post(f.importPath,{students:[student('first'),{...student('malicious'),...extra}]});
    assert.equal(r.status,400);assert.deepEqual(f.counts(),before);
    assert.equal(A.verifyCredentials(f.db,'first','pw'),null);
    assert.equal(A.verifyCredentials(f.db,'malicious','pw'),null);
  }
  const wrongClass=await f.post('/api/teacher/classes/'+f.c2.id+'/students/import',{students:[student()]});
  assert.equal(wrongClass.status,403);assert.deepEqual(f.counts(),before);
});
test('学生导入格式严格；正常现有三字段可用并登录学生角色',async t=>{
  const f=await fixture(t),before=f.counts();
  for(const body of [null,[],{}, {students:{}},{students:[]},{students:[null]},{students:[[]]},
    {students:[student()],role:'teacher'},{students:[{username:'u',password:'pw',name:'Name'}]},
    {students:[{...student(),username:123}]},{students:[{...student(),displayName:''}]},
    {students:[{...student(),password:[]}]}]){
    assert.equal((await f.post(f.importPath,body)).status,400);assert.deepEqual(f.counts(),before);
  }
  assert.equal((await f.post(f.importPath,'{invalid',{raw:true})).status,400);
  const r=await f.post(f.importPath,{students:[student('valid-a'),student('valid-b')]});
  assert.equal(r.status,200);assert.equal(r.data.created.length,2);
  assert.equal(r.data.created[0].displayName,'Test valid-a');
  for(const username of ['valid-a','valid-b']){
    const login=await f.post('/api/login',{username,password:'pw'});
    assert.equal(login.status,200);
    assert.equal(A.verifyCredentials(f.db,username,'pw').role,'student');
  }
  assert.deepEqual(f.counts(),[before[0]+2,before[1]+2,before[2]]);
});
test('账号层直接调用 importStudents 也无法通过 role 覆盖创建教师',async t=>{
  const f=await fixture(t);
  const [row]=A.importStudents(f.db,f.teacher.id,f.c1.id,[{...student('direct'),role:'teacher'}]);
  assert.equal(row.role,'student');assert.equal(A.verifyCredentials(f.db,'direct','pw').role,'student');
});
test('教师账号即使异常存在于学生名单，也不能走学生重置；外班学生及学生调用者拒绝',async t=>{
  const f=await fixture(t);
  // Simulate a legacy/corrupted membership link without changing the account role.
  f.db.prepare('INSERT INTO class_members(class_id,user_id) VALUES (?,?)').run(f.c1.id,f.other.id);
  for(const target of [f.other.id,f.teacher.id,f.s2.id])
    assert.equal((await f.post(f.resetPath(target),{password:'new-pass'})).status,403);
  assert.equal((await f.post(f.resetPath(f.s1.id),{password:'new-pass'},{auth:f.studentToken})).status,403);
  assert.equal(A.resetStudentPassword(f.db,f.teacher.id,f.other.id,'new-pass'),false);
  assert.equal(A.verifyCredentials(f.db,'other','other-old').role,'teacher');
  assert.equal(A.verifyCredentials(f.db,'teacher','teacher-old').role,'teacher');
  assert.equal(A.verifyCredentials(f.db,'s2','old-s2').role,'student');
  assert.ok(A.authenticate(f.db,f.otherToken));assert.ok(A.authenticate(f.db,f.token));
  assert.ok(A.authenticate(f.db,f.studentToken));
});
test('本班学生重置仅接受至少4位字符串；失败不改密码/会话，成功吊销该学生会话',async t=>{
  const f=await fixture(t);
  for(const body of [null,{},[],{password:''},{password:'abc'},{password:123456},{password:['abcdef']},{password:'abcdef',role:'teacher'}]){
    assert.equal((await f.post(f.resetPath(f.s1.id),body)).status,400);
    assert.ok(A.verifyCredentials(f.db,'s1','old-s1'));assert.ok(A.authenticate(f.db,f.studentToken));
  }
  assert.throws(()=>A.resetStudentPassword(f.db,f.teacher.id,f.s1.id,'abc'),/4/);
  assert.equal((await f.post(f.resetPath(f.s1.id),{password:'new-pass'})).status,200);
  assert.equal(A.verifyCredentials(f.db,'s1','old-s1'),null);
  assert.equal(A.verifyCredentials(f.db,'s1','new-pass').role,'student');
  assert.equal(A.authenticate(f.db,f.studentToken),null);assert.ok(A.authenticate(f.db,f.token));
  assert.ok(A.verifyCredentials(f.db,'s2','old-s2'));assert.ok(A.verifyCredentials(f.db,'teacher','teacher-old'));
});
