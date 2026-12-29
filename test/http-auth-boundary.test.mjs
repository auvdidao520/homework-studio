import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createAppServer } from '../src/server.mjs';

const MiB=1024*1024;
async function fixture(fn) {
  const db=openDb(':memory:'), uploadDir=mkdtempSync(join(tmpdir(),'hs-http-auth-'));
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'password'});
  const other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'password'});
  const cls=A.createClass(db,teacher.id,'Class');
  const [student]=A.importStudents(db,teacher.id,cls.id,[{username:'student',displayName:'Student',password:'password'}]);
  const server=createAppServer({db,uploadDir,vika:null,teacherAccountAdminIds:[teacher.id]});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port,base='http://127.0.0.1:'+port;
  const token=A.createSession(db,teacher.id);
  async function call(path, body, method='POST', bearer=token) {
    const r=await fetch(base+path,{method,headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,data:await r.json()};
  }
  try { await fn({db,uploadDir,teacher,other,cls,student,server,port,base,token,call}); }
  finally { server.closeAllConnections(); await new Promise(r=>server.close(r)); db.close(); rmSync(uploadDir,{recursive:true,force:true}); }
}
function raw(port, path, {headers='',content='',method='POST'}={}) {
  return new Promise((resolve,reject)=>{
    const socket=connect(port,'127.0.0.1');
    const chunks=[];
    socket.setTimeout(5000,()=>socket.destroy(new Error('raw request timeout')));
    socket.on('connect',()=>socket.write(Buffer.concat([Buffer.from(method+' '+path+' HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n'+headers+'\r\n'),Buffer.isBuffer(content)?content:Buffer.from(content)])));
    socket.on('data',c=>chunks.push(c));
    socket.on('error',reject);
    socket.on('end',()=>resolve(Buffer.concat(chunks).toString()));
  });
}
async function slow(fx,path,method,token,body,interrupt) {
  const data=JSON.stringify(body);
  // request event follows application's already-entered async listener. The
  // incomplete body ensures no route can yet execute the synchronous write.
  const started=once(fx.server,'request');
  let req;
  const result=new Promise((resolve,reject)=>{
    req=request(fx.base+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(Buffer.concat(chunks))}));
    });
    req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error('slow request timeout')));
    req.write(data.slice(0,1));
  });
  await started;
  interrupt();
  req.end(data.slice(1));
  return result;
}
function snapshot(db) {
  return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('sessions','sqlite_sequence')").all().map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]));
}

test('invalid URL/JSON/UTF8/type and length errors are bounded HTTP responses',async()=>fixture(async fx=>{
  const { token,port,call,base }=fx;
  assert.match(await raw(port,'http://[',{method:'GET'}),/^HTTP\/1\.1 400/);
  const h='Authorization: Bearer '+token+'\r\nContent-Type: application/json\r\n';
  for(const content of ['{','null','[]','42','"bad"',Buffer.from([0x7b,0x22,0xff,0x22,0x3a,0x31,0x7d])]){
    assert.match(await raw(port,'/api/teacher/classes',{headers:h+'Content-Length: '+Buffer.byteLength(content)+'\r\n',content}),/^HTTP\/1\.1 400/);
  }
  assert.match(await raw(port,'/api/teacher/classes',{headers:h+'Content-Length: '+(MiB+1)+'\r\n'}),/^HTTP\/1\.1 413/);
  // Chunked request has no Content-Length: streaming byte limit still applies.
  const large='x'.repeat(MiB+1);
  assert.match(await raw(port,'/api/teacher/classes',{headers:h+'Transfer-Encoding: chunked\r\n',content:large.length.toString(16)+'\r\n'+large+'\r\n0\r\n\r\n'}),/^HTTP\/1\.1 413/);
  assert.equal((await call('/api/teacher/classes',{name:'healthy'})).status,200);
  assert.equal((await fetch(base+'/teacher.html')).status,200);
  assert.equal((await call('/api/login',{username:['teacher'],password:'password'})).status,400);
}));

test('every authenticated body route revalidates revoked actor before writes',async()=>fixture(async fx=>{
  const {db,teacher,student,cls,call}=fx;
  const conv=(await call('/api/teacher/conversation',{classId:cls.id})).data.conversation.id;
  const draft=(await call('/api/teacher/drafts',{classId:cls.id,title:'draft',items:Array.from({length:8},(_,i)=>({prompt:'question '+i,itemType:'text',difficulty:'easy'}))})).data.draftId;
  assert.ok(conv&&draft);
  const routes=[
    ['POST','/api/teacher/classes',{name:'revoked'}],
    ['POST','/api/teacher/question-bank',{}],
    ['PUT','/api/teacher/question-bank/nonexistent',{}],
    ['PUT','/api/teacher/quotas',{classId:cls.id}],
    ['POST','/api/teacher/drafts',{classId:cls.id}],
    ['POST','/api/teacher/revision-proposals/nonexistent/confirm',{}],
    ['POST','/api/teacher/revision-proposals/nonexistent/discard',{}],
    ...['revision-request','revise','cancel-publish','preview-publish','publish-confirmed','publish'].map(a=>['POST','/api/teacher/drafts/'+draft+'/'+a,{}]),
    ['PUT','/api/teacher/drafts/'+draft,{}],
    ['POST','/api/teacher/accounts',{username:'revoked',displayName:'Revoked',password:'password'}],
    ['POST','/api/teacher/accounts/'+fx.other.id+'/reset-password',{password:'new-password'}],
    ['POST','/api/teacher/me/password',{currentPassword:'password',newPassword:'new-password'}],
    ['POST','/api/teacher/classes/'+cls.id+'/students/import',{students:[{username:'revoked',displayName:'Revoked',password:'password'}]}],
    ['POST','/api/teacher/students/'+student.id+'/reset-password',{password:'new-password'}],
    ['POST','/api/teacher/criteria',{unit:'revoked',content:{}}],
    ['POST','/api/teacher/goals',{unit:'revoked',name:'revoked'}],
    ['POST','/api/teacher/assignments/nonexistent/revision',{open:true}],
    ['POST','/api/teacher/correct',{answerId:'nonexistent',verdict:'correct'}],
    ['POST','/api/teacher/judge',{answerId:'nonexistent',verdict:'correct'}],
    ['POST','/api/teacher/chat/resolve',{content:'Class'}],
    ['POST','/api/teacher/chat/messages',{classId:cls.id,content:'Class'}],
    ['POST','/api/teacher/conversation',{classId:cls.id}],
    ['POST','/api/conversations',{classId:cls.id}],
    ['POST','/api/conversations/'+conv+'/confirm/nonexistent',{}],
    ['POST','/api/conversations/'+conv+'/messages',{content:'revoked'}],
    ['POST','/api/conversations/'+conv+'/attachments',{name:'revoked.bin',contentBase64:'YWJj'}],
    ['POST','/api/notifications/read',{}],
  ];
  const before=snapshot(db);
  for(const [method,path,body] of routes){
    const token=A.createSession(db,teacher.id);
    const result=await slow(fx,path,method,token,body,()=>A.revokeSession(db,token));
    assert.equal(result.status,401,path);
    assert.deepEqual(snapshot(db),before,path);
  }
  for(const [path,body] of [
    ['/api/student/me/password',{currentPassword:'password',newPassword:'new-password'}],
    ['/api/student/assignments/nonexistent/submit',{answers:{}}],
    ['/api/notifications/read',{}],
  ]){
    const token=A.createSession(db,student.id);
    assert.equal((await slow(fx,path,'POST',token,body,()=>A.revokeSession(db,token))).status,401,path);
    assert.deepEqual(snapshot(db),before,path);
  }
  assert.deepEqual(readdirSync(fx.uploadDir),[]);
  const expired=A.createSession(db,teacher.id);
  assert.equal((await slow(fx,'/api/teacher/classes','POST',expired,{name:'expired'},()=>db.prepare("UPDATE sessions SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id=?").run(teacher.id))).status,401);
  const changed=A.createSession(db,teacher.id);
  assert.equal((await slow(fx,'/api/teacher/classes','POST',changed,{name:'role changed'},()=>db.prepare("UPDATE users SET role='student' WHERE id=?").run(teacher.id))).status,403);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM classes').get().n,1);
}));

test('resource ownership is checked after the body read, not from stale snapshots',async()=>fixture(async fx=>{
  const {db,cls,other,token,call}=fx;
  const conv=(await call('/api/teacher/conversation',{classId:cls.id})).data.conversation.id;
  const before=db.prepare('SELECT COUNT(*) n FROM messages').get().n;
  const out=await slow(fx,'/api/conversations/'+conv+'/attachments','POST',token,{name:'file.bin',contentBase64:'YWJj'},()=>db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(other.id,cls.id));
  assert.equal(out.status,403);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n,before);
  assert.deepEqual(readdirSync(fx.uploadDir),[]);
}));

test('legitimate large attachment, 500-person import and large paper stay supported', {timeout:120000},async()=>fixture(async fx=>{
  const {call,cls,db}=fx;
  const conv=(await call('/api/teacher/conversation',{classId:cls.id})).data.conversation.id;
  const attachment=await call('/api/conversations/'+conv+'/attachments',{name:'max.bin',contentBase64:Buffer.alloc(8*MiB,9).toString('base64')});
  assert.equal(attachment.status,200,JSON.stringify(attachment.data));
  assert.equal(attachment.data.attachment.size,8*MiB);
  const students=Array.from({length:500},(_,i)=>({username:'new-'+i,displayName:'Student '+i,password:'password'}));
  const imported=await call('/api/teacher/classes/'+cls.id+'/students/import',{students});
  assert.equal(imported.status,200,JSON.stringify(imported.data));
  assert.equal(imported.data.created.length,500);
  const items=Array.from({length:60},(_,i)=>({prompt:'Question '+i+' '+ '题'.repeat(7000),itemType:'text',difficulty:'easy',referenceAnswer:'答'.repeat(7000),hint:'示'.repeat(1000)}));
  const payload={classId:cls.id,title:'Large paper',items};
  assert.ok(Buffer.byteLength(JSON.stringify(payload))>MiB);
  const saved=await call('/api/teacher/drafts',payload);
  assert.equal(saved.status,200,JSON.stringify(saved.data));
  assert.equal(saved.data.itemCount,60);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM draft_items WHERE draft_id=?').get(saved.data.draftId).n,60);
}));
