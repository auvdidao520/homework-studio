import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,symlinkSync,unlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {loadTeacherAccountAdminIds,createTeacherAccountAdminCapability} from '../src/account-admin.mjs';
import {createAppServer} from '../src/server.mjs';

async function fixture(t,admin=false){
  const db=openDb(':memory:');
  const owner=A.createUser(db,{role:'teacher',username:'owner',displayName:'Owner',password:'owner-pw'});
  const teacher=A.createUser(db,{role:'teacher',username:'ordinary',displayName:'Ordinary',password:'ordinary-pw'});
  const c1=A.createClass(db,owner.id,'A'),c2=A.createClass(db,teacher.id,'B');
  const [s1]=A.importStudents(db,owner.id,c1.id,[{username:'sa',displayName:'Student A',password:'sa-pass'}]);
  const [s2]=A.importStudents(db,teacher.id,c2.id,[{username:'sb',displayName:'Student B',password:'sb-pass'}]);
  const tokens=[owner,teacher,s1,s2].map(u=>A.createSession(db,u.id));
  const server=createAppServer({db,vika:null,...(admin?{teacherAccountAdminIds:[owner.id]}:{})});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close()});
  const base='http://127.0.0.1:'+server.address().port;
  const req=async(path,who=0,body)=>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+tokens[who],'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json()}};
  const reset=id=>'/api/teacher/accounts/'+id+'/reset-password';
  return {db,owner,teacher,c1,c2,s1,s2,tokens,req,reset};
}
test('no administrator configured: teachers cannot list, create or reset other teacher accounts, but self-service remains',async t=>{
  const f=await fixture(t);
  const before=f.db.prepare("SELECT count(*) n FROM users WHERE role='teacher'").get().n;
  for(const who of [0,1]){
    const me=await f.req('/api/teacher/me',who);
    assert.equal(me.data.capabilities.manageTeacherAccounts,false);
    assert.equal((await f.req('/api/teacher/accounts',who)).status,403);
    assert.equal((await f.req('/api/teacher/accounts',who,{username:'new',displayName:'new',password:'new-pass',admin:true})).status,403);
    assert.equal((await f.req(f.reset(f.teacher.id),who,{password:'new-pass'})).status,403);
  }
  assert.equal(f.db.prepare("SELECT count(*) n FROM users WHERE role='teacher'").get().n,before);
  assert.ok(A.verifyCredentials(f.db,'ordinary','ordinary-pw'));
  assert.ok(A.authenticate(f.db,f.tokens[1]));
  assert.equal((await f.req('/api/teacher/accounts',2)).status,403);
  assert.equal((await f.req('/api/teacher/me/password',1,{currentPassword:'ordinary-pw',newPassword:'changed-pass'})).status,200);
  assert.equal(A.authenticate(f.db,f.tokens[1]),null);
  assert.ok(A.verifyCredentials(f.db,'ordinary','changed-pass'));
});
test('configured administrator manages teacher accounts only; new teacher never inherits capability or foreign classrooms',async t=>{
  const f=await fixture(t,true);
  assert.equal((await f.req('/api/teacher/me')).data.capabilities.manageTeacherAccounts,true);
  assert.equal((await f.req('/api/teacher/me',1)).data.capabilities.manageTeacherAccounts,false);
  assert.equal((await f.req('/api/teacher/accounts')).status,200);
  assert.equal((await f.req('/api/teacher/accounts',1)).status,403);
  assert.equal((await f.req('/api/teacher/accounts',2,{username:'student-admin',displayName:'X',password:'pass'})).status,403);
  for(const extra of [{role:'teacher'},{role:'student'},{admin:true},{capabilities:{manageTeacherAccounts:true}}]){
    assert.equal((await f.req('/api/teacher/accounts',0,{username:'new',displayName:'New',password:'pass',...extra})).status,400);
  }
  const created=await f.req('/api/teacher/accounts',0,{username:'new',displayName:'New',password:'pass'});
  assert.equal(created.status,200);
  const newUser=A.verifyCredentials(f.db,'new','pass');
  assert.equal(newUser.role,'teacher');
  f.tokens.push(A.createSession(f.db,newUser.id));
  assert.equal((await f.req('/api/teacher/me',4)).data.capabilities.manageTeacherAccounts,false);
  assert.equal((await f.req('/api/teacher/accounts',4)).status,403);
  assert.equal((await f.req('/api/teacher/classes')).data.classes.length,1);
  assert.equal((await f.req('/api/teacher/classes/'+f.c2.id+'/students')).status,403);
  assert.ok((await f.req('/api/teacher/dashboard?classId='+f.c2.id)).status>=400);
  assert.equal((await f.req('/api/teacher/students/'+f.s2.id+'/reset-password',0,{password:'new-pass'})).status,403);
  assert.equal((await f.req(f.reset(f.s1.id),0,{password:'new-pass'})).status,400);
  assert.equal((await f.req(f.reset(f.owner.id),0,{password:'new-pass'})).status,400);
  assert.equal((await f.req(f.reset(f.teacher.id),0,{password:123456})).status,400);
  const oldSession=A.createSession(f.db,f.teacher.id);
  f.db.exec("CREATE TRIGGER fail_revoke BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'synthetic session failure'); END;");
  assert.equal((await f.req(f.reset(f.teacher.id),0,{password:'changed-pass'})).status,500);
  assert.ok(A.verifyCredentials(f.db,'ordinary','ordinary-pw'));
  assert.ok(A.authenticate(f.db,f.tokens[1]));assert.ok(A.authenticate(f.db,oldSession));
  f.db.exec('DROP TRIGGER fail_revoke');
  assert.equal((await f.req(f.reset(f.teacher.id),0,{password:'changed-pass'})).status,200);
  assert.equal(A.authenticate(f.db,f.tokens[1]),null);assert.equal(A.authenticate(f.db,oldSession),null);
  assert.ok(A.verifyCredentials(f.db,'ordinary','changed-pass'));
  assert.ok(A.authenticate(f.db,f.tokens[0]));assert.ok(A.verifyCredentials(f.db,'sa','sa-pass'));
  assert.equal((await f.req('/api/teacher/me')).data.capabilities.manageTeacherAccounts,true);
});
test('explicit allowlist rejects invalid, nonexistent, duplicate and student IDs; current role rechecked',t=>{
  const db=openDb(':memory:');t.after(()=>db.close());
  const teacher=A.createUser(db,{role:'teacher',username:'t',displayName:'T',password:'pw'});
  const student=A.createUser(db,{role:'student',username:'s',displayName:'S',password:'pw'});
  assert.equal(createTeacherAccountAdminCapability(db)(teacher),false);
  for(const bad of [null,'teacher',{},['ghost'],[student.id],[teacher.id,teacher.id],['*']])assert.throws(()=>createTeacherAccountAdminCapability(db,bad));
  const can=createTeacherAccountAdminCapability(db,[teacher.id]);
  assert.equal(can(teacher),true);
  assert.equal(can(student),false);
  db.prepare("UPDATE users SET role='student' WHERE id=?").run(teacher.id);
  assert.equal(can(teacher),false);
  assert.throws(()=>createTeacherAccountAdminCapability(db,[teacher.id]));
});
test('protected file config reads only exact DB sibling; rejects insecure mode, symlink and invalid content',{skip:process.platform==='win32'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'hs-admin-config-')),db=openDb(join(dir,'fixture.sqlite'));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
  const config=join(dir,'service.json'),teacher=A.createUser(db,{role:'teacher',username:'t',displayName:'T',password:'pw'});
  assert.deepEqual(loadTeacherAccountAdminIds(db),[]);
  writeFileSync(config,JSON.stringify({HS_TEACHER_ACCOUNT_ADMINS:[teacher.id],HS_VIKA_TOKEN:'fixture-placeholder'}),{mode:0o600});
  assert.deepEqual(loadTeacherAccountAdminIds(db),[teacher.id]);
  chmodSync(config,0o644);assert.throws(()=>loadTeacherAccountAdminIds(db),/private/);
  chmodSync(config,0o600);writeFileSync(config,'{');
  assert.throws(()=>loadTeacherAccountAdminIds(db),/Invalid/);
  writeFileSync(config,JSON.stringify({}));assert.deepEqual(loadTeacherAccountAdminIds(db),[]);
  unlinkSync(config);const target=join(dir,'target');writeFileSync(target,'{}',{mode:0o600});symlinkSync(target,config);
  assert.throws(()=>loadTeacherAccountAdminIds(db),/securely/);
});
