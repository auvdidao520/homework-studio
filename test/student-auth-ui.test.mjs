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
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
const pause=n=>new Promise(r=>setTimeout(r,n));
test('isolated Chrome: student auth and detail epochs reject obsolete account data',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'qa-t',displayName:'李老师',password:'qa-t-password'});
const Acls=A.createClass(db,t.id,'一班'),Bcls=A.createClass(db,t.id,'二班'),Ccls=A.createClass(db,t.id,'三班');
for(const [i,cl] of [Acls,Bcls,Ccls].entries())A.importStudents(db,t.id,cl.id,[{username:'qa-s'+i,displayName:'班级学生'+i,password:'qa-s-password'}]);
const stranger=A.createUser(db,{role:'teacher',username:'qa-other',displayName:'其他教师',password:'qa-t-password'}),foreign=A.createClass(db,stranger.id,'外部班');

const insertConv=db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)');
const insertMsg=db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
for(let j=0;j<3;j++){const id=randomUUID();insertConv.run(id,t.id,Acls.id,'旧会话'+j,new Date().toISOString());for(let i=0;i<10;i++)insertMsg.run(randomUUID(),id,i%2?'assistant':'user','一班历史 '+j+'-'+i,new Date().toISOString());}
const foreignConv=randomUUID();insertConv.run(foreignConv,stranger.id,foreign.id,'外部会话',new Date().toISOString());insertMsg.run(randomUUID(),foreignConv,'user','FOREIGN-SECRET',new Date().toISOString());
const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
function assignment(cl,title){const draft=d.dispatch(t,'homework_build','save_draft',{title,unit:'合成测试',items:Array.from({length:8},(_,i)=>({prompt:title+'题面'+i,itemType:'解答',difficulty:'基础'}))},{classId:cl.id});return d.dispatch(t,'homework_assign','publish',{draftId:draft.draftId},{classId:cl.id}).assignmentId;}
const a1=assignment(Bcls,'二班甲作业'),a2=assignment(Bcls,'二班乙作业'),c1=assignment(Ccls,'三班作业'),closed=assignment(Ccls,'三班无截止已关闭');
db.prepare("UPDATE assignments SET status='closed',due_at=NULL WHERE id=?").run(closed);
const aStudent=db.prepare('SELECT user_id id FROM class_members WHERE class_id=?').get(Bcls.id),bStudent=db.prepare('SELECT user_id id FROM class_members WHERE class_id=?').get(Ccls.id);
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);



await send('Page.navigate',{url:url+'/student.html'});await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);
const login=async username=>{await ev(u=>{document.querySelector('#username').value=u;document.querySelector('#password').value='qa-s-password';document.querySelector('#loginBtn').click()},username);await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#listView').hidden);return ev(()=>localStorage.getItem('hs_student_token'))};
const logout=async()=>{await ev(()=>document.querySelector('#logoutBtn').click());await waitFor(()=>!document.querySelector('#loginView').hidden&&!document.body.classList.contains('hs-authenticated'));assert(await ev(()=>!document.querySelector('#detailBody').textContent&&!document.querySelector('#listView').textContent&&!document.querySelector('#notifList').textContent))};
const choose=async title=>ev(title=>[...document.querySelectorAll('#listView .item-row')].find(n=>n.textContent.includes(title)).querySelector('button').click(),title);
let ta=await login('qa-s1');
const pendingKey='hs_pending_submission:'+aStudent.id+':'+a1;
await ev(key=>sessionStorage.setItem(key,JSON.stringify({requestKey:'synthetic-request-0001',kind:'initial',hash:'a'.repeat(64)})),pendingKey);
await ev(id=>{window.__fetch=window.fetch;window.__calls=[];window.__release=null;window.fetch=async(u,o)=>{window.__calls.push({url:String(u),auth:o?.headers?.authorization});const res=await window.__fetch(u,o);if(String(u)==='/api/student/assignments/'+id)await new Promise(r=>window.__release=r);return res}},a1);
await choose('二班甲作业');await waitFor(()=>!!window.__release);
await logout();let tb=await login('qa-s2');assert.notEqual(ta,tb);
await ev(()=>window.__release());await pause(250);
assert(await ev(()=>document.querySelector('#detailView').hidden&&!document.querySelector('#detailBody').textContent&&document.querySelector('#listView').textContent.includes('三班作业')));
assert(await ev(id=>!window.__calls.some(x=>x.url.includes('/assignments/'+id+'/receipt/')),a1));
assert(await ev(key=>!!sessionStorage.getItem(key),pendingKey));
await choose('三班无截止已关闭');await waitFor(()=>document.querySelector('#detailBody').textContent.includes('已关闭'));
assert(await ev(()=>[...document.querySelectorAll('#detailBody textarea')].every(n=>n.disabled)&&[...document.querySelectorAll('#detailBody button')].some(b=>b.textContent==='作业已关闭'&&b.disabled)));
await logout();ta=await login('qa-s1');await ev(key=>{sessionStorage.removeItem(key);window.fetch=window.__fetch;},pendingKey);
await ev(id=>{window.__release=null;window.fetch=async(u,o)=>{const res=await window.__fetch(u,o);if(String(u)==='/api/student/assignments/'+id)await new Promise(r=>window.__release=r);return res}},a1);
await choose('二班甲作业');await waitFor(()=>!!window.__release);await choose('二班乙作业');
await waitFor(()=>document.querySelector('#detailBody').textContent.includes('二班乙作业'));
await ev(()=>window.__release());await pause(200);assert(await ev(()=>document.querySelector('#detailBody').textContent.includes('二班乙作业')&&!document.querySelector('#detailBody').textContent.includes('二班甲作业')));
await ev(()=>document.querySelector('#backBtn').click());await waitFor(()=>!document.querySelector('#listView').hidden);
await ev(()=>window.__release=null);await choose('二班甲作业');await waitFor(()=>!!window.__release);await choose('二班乙作业');await waitFor(()=>document.querySelector('#detailBody').textContent.includes('二班乙作业'));await ev(()=>document.querySelector('#backBtn').click());await waitFor(()=>!document.querySelector('#listView').hidden);await ev(()=>window.__release());await pause(200);assert(await ev(()=>document.querySelector('#detailView').hidden&&!document.querySelector('#detailBody').textContent));
await ev(()=>window.fetch=window.__fetch);
await choose('二班乙作业');await waitFor(()=>document.querySelector('#detailBody').textContent.includes('二班乙作业'));
await ev(()=>{document.querySelector('#detailBody textarea').value='合成A私有作答';window.__release=null;window.__submissionCalls=[];window.fetch=async(u,o)=>{if(String(u).endsWith('/submit'))window.__submissionCalls.push({url:String(u),auth:o.headers.authorization});const res=await window.__fetch(u,o);if(String(u).endsWith('/submit'))await new Promise(r=>window.__release=r);return res};[...document.querySelectorAll('#detailBody button')].find(b=>b.textContent==='提交').click()});
await waitFor(()=>!!window.__release);
assert.equal(db.prepare('SELECT count(*) n FROM submissions WHERE student_id=? AND assignment_id=?').get(aStudent.id,a2).n,1);
await logout();tb=await login('qa-s2');await ev(()=>window.__release());await pause(200);assert(await ev(()=>!document.querySelector('#detailBody').textContent.includes('合成A私有作答')&&!document.querySelector('#detailBody').textContent.includes('回执已生成')));
assert(await ev(expected=>window.__submissionCalls.length===1&&window.__submissionCalls[0].auth==='Bearer '+expected,ta));
assert.equal(db.prepare('SELECT count(*) n FROM submissions WHERE student_id=?').get(bStudent.id).n,0);
const pending2='hs_pending_submission:'+aStudent.id+':'+a2;assert(await ev(key=>!!sessionStorage.getItem(key),pending2));
await logout();ta=await login('qa-s1');
await ev(id=>{window.__release=null;window.__receiptCalls=[];window.fetch=async(u,o)=>{window.__receiptCalls.push({url:String(u),auth:o.headers?.authorization});const res=await window.__fetch(u,o);if(String(u).includes('/assignments/'+id+'/receipt/'))await new Promise(r=>window.__release=r);return res}},a2);
await choose('二班乙作业');await waitFor(()=>!!window.__release);
await logout();tb=await login('qa-s2');await ev(()=>window.__release());await pause(250);
assert(await ev((id,auth)=>window.__receiptCalls.filter(x=>x.url.includes('/assignments/'+id+'/receipt/')).every(x=>x.auth==='Bearer '+auth)&&window.__receiptCalls.filter(x=>x.url==='/api/student/assignments/'+id).length===1,a2,ta));
assert(await ev(key=>!!sessionStorage.getItem(key),pending2));
await logout();ta=await login('qa-s1');await ev(()=>window.fetch=window.__fetch);await choose('二班乙作业');
await waitFor(()=>document.querySelector('#detailBody').textContent.includes('已恢复上次提交回执'));assert(await ev(key=>!sessionStorage.getItem(key),pending2));assert.equal(db.prepare('SELECT count(*) n FROM submissions WHERE student_id=? AND assignment_id=?').get(aStudent.id,a2).n,1);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

