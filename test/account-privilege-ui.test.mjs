import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
const pause=n=>new Promise(r=>setTimeout(r,n));
test('isolated Chrome: teacher admin capability is fail closed',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'qa-t',displayName:'李老师',password:'qa-t-password'});
const Acls=A.createClass(db,t.id,'一班'),Bcls=A.createClass(db,t.id,'二班'),Ccls=A.createClass(db,t.id,'三班');
for(const [i,cl] of [Acls,Bcls,Ccls].entries())A.importStudents(db,t.id,cl.id,[{username:'qa-s'+i,displayName:'班级学生'+i,password:'qa-s-password'}]);
const stranger=A.createUser(db,{role:'teacher',username:'qa-other',displayName:'其他教师',password:'qa-t-password'}),foreign=A.createClass(db,stranger.id,'外部班');

const insertConv=db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)');
const insertMsg=db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
for(let j=0;j<3;j++){const id=randomUUID();insertConv.run(id,t.id,Acls.id,'旧会话'+j,new Date().toISOString());for(let i=0;i<10;i++)insertMsg.run(randomUUID(),id,i%2?'assistant':'user','一班历史 '+j+'-'+i,new Date().toISOString());}
const foreignConv=randomUUID();insertConv.run(foreignConv,stranger.id,foreign.id,'外部会话',new Date().toISOString());insertMsg.run(randomUUID(),foreignConv,'user','FOREIGN-SECRET',new Date().toISOString());
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,teacherAccountAdminIds:[t.id],vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map,requests=[];ws.onmessage=e=>{let m=JSON.parse(e.data);if(m.method==='Network.requestWillBeSent')requests.push(m.params.request.url);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);


await send('Network.enable');
const normalToken=A.createSession(db,stranger.id);
await ev(tok=>localStorage.setItem('hs_teacher_token',tok),normalToken);requests.length=0;
await send('Page.navigate',{url:url+'/account.html'});
await waitFor(()=>document.querySelector('#infoCard').textContent.includes('其他教师'));
assert(await ev(()=>document.querySelector('#teacherAdminCard').hidden&&!document.querySelector('#teacherList').textContent&&!document.querySelector('#changeBtn').disabled));
assert(!requests.some(u=>u.includes('/api/teacher/accounts')));await ev(()=>document.querySelector('#createTeacherBtn').onclick());await pause(100);assert(!requests.some(u=>u.includes('/api/teacher/accounts')));
await ev(tok=>localStorage.setItem('hs_teacher_token',tok),token);requests.length=0;
await send('Page.navigate',{url:url+'/account.html'});
await waitFor(()=>!document.querySelector('#teacherAdminCard').hidden&&document.querySelector('#teacherList').textContent.includes('其他教师'));
assert(requests.some(u=>u.endsWith('/api/teacher/accounts')));
assert(await ev(id=>!document.querySelector('[data-treset="'+id+'"]')&&document.querySelector('#teacherList').textContent.includes('请使用自助改密'),t.id));
await ev(()=>{document.querySelector('#newTeacherUsername').value='qa-created-teacher';document.querySelector('#newTeacherName').value='新建合成教师';document.querySelector('#newTeacherPass').value='qa-created-private';document.querySelector('#createTeacherBtn').click()});
await waitFor(()=>document.querySelector('#teacherList').textContent.includes('新建合成教师'));
const created=db.prepare("SELECT id FROM users WHERE username='qa-created-teacher'").get();assert(created);
const createdToken=A.createSession(db,created.id);
await ev(id=>document.querySelector('[data-treset="'+id+'"]').click(),stranger.id);
assert(await ev(()=>document.querySelector('#teacherNewPass').type==='password'));
await ev(()=>{window.__fetch=window.fetch;window.fetch=async(u,o)=>String(u).includes('/api/teacher/accounts/')?new Response(JSON.stringify({error:'合成403',code:'forbidden'}),{status:403}):window.__fetch(u,o);document.querySelector('#teacherNewPass').value='qa-no-change';document.querySelector('#confirmTeacherReset').click()});
await waitFor(()=>document.querySelector('#teacherAdminCard').hidden);
assert(await ev(()=>!document.querySelector('#teacherList').textContent&&!document.querySelector('#teacherResetArea').textContent&&!document.querySelector('#changeBtn').disabled));
await ev(tok=>localStorage.setItem('hs_teacher_token',tok),createdToken);requests.length=0;await send('Page.navigate',{url:url+'/account.html'});await waitFor(()=>document.querySelector('#infoCard').textContent.includes('新建合成教师'));assert(await ev(()=>document.querySelector('#teacherAdminCard').hidden));assert(!requests.some(u=>u.includes('/api/teacher/accounts')));
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

