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
test('isolated Chrome: draft save transaction and authorized dashboard deep links',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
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
const a1=assignment(Bcls,'二班甲作业'),a2=assignment(Bcls,'二班乙作业'),c1=assignment(Ccls,'三班作业');
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);


await send('Page.navigate',{url:url+'/compose.html'});await waitFor(()=>!!document.querySelector('#composeTab-editor')&&!!document.querySelector('#taskClassSelect'));
await ev(id=>{const s=document.querySelector('#taskClassSelect');s.value=id;s.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#composeTab-editor').click();document.querySelector('#titleIn').value='合成锁定新草稿';document.querySelector('#unitIn').value='合成测试';for(let i=0;i<8;i++){document.querySelector('#addBlank').click();const fields=document.querySelectorAll('#itemsBox [data-f="prompt"]');const f=fields[fields.length-1];f.value='锁定题 '+i;f.dispatchEvent(new Event('input',{bubbles:true}));}},Bcls.id);
const draftCount=()=>db.prepare("SELECT count(*) n FROM drafts WHERE title='合成锁定新草稿'").get().n;
await ev(()=>{window.__requests=0;window.__original=window.fetch;window.fetch=async(u,o)=>{if(String(u)==='/api/teacher/drafts'&&o.method==='POST'){window.__requests++;await new Promise(r=>window.__release=r);return new Response(JSON.stringify({error:'合成失败'}),{status:500});}return window.__original(u,o)};document.querySelector('#saveDraft').click();});
await waitFor(()=>!!window.__release);
assert(await ev(()=>[...document.querySelectorAll('#editorCard button,#editorCard input,#editorCard textarea,#editorCard select')].every(n=>n.disabled)&&document.querySelector('#taskClassSelect').disabled));
await ev(()=>{document.querySelector('#addBlank').click();document.querySelector('#itemsBox [data-act="del"]').click();document.querySelector('#saveDraft').onclick();});
assert.equal(await ev(()=>window.__requests),1);assert.equal(await ev(()=>document.querySelectorAll('#itemsBox .qrow').length),8);assert.equal(draftCount(),0);
await ev(()=>window.__release());await waitFor(()=>!document.querySelector('#saveDraft').disabled&&document.querySelector('#saveMsg').textContent.includes('合成失败'));
assert(await ev(()=>document.querySelector('#titleIn').value==='合成锁定新草稿'&&document.querySelector('#unitIn').value==='合成测试'&&document.querySelectorAll('#itemsBox [data-f="prompt"]')[7].value==='锁定题 7'&&!document.querySelector('#addBlank').disabled));
await ev(()=>{window.__release=null;window.fetch=async(u,o)=>{if(String(u)==='/api/teacher/drafts'&&o.method==='POST'){window.__requests++;const ret=await window.__original(u,o);await new Promise(r=>window.__release=r);return ret;}return window.__original(u,o)};document.querySelector('#saveDraft').click();});
await waitFor(()=>!!window.__release);assert.equal(draftCount(),1);
await ev(()=>{document.querySelector('#addBlank').click();document.querySelector('#saveDraft').onclick();});assert.equal(await ev(()=>window.__requests),2);
await ev(()=>window.__release());await waitFor(()=>!document.querySelector('#saveDraft').disabled&&document.querySelector('#saveMsg').textContent.includes('已存草稿'));assert.equal(draftCount(),1);assert.equal(await ev(()=>document.querySelectorAll('#itemsBox .qrow').length),0);
const route=(cl,id)=>url+'/dashboard.html?classId='+encodeURIComponent(cl.id)+'&assignmentId='+encodeURIComponent(id);
await send('Page.navigate',{url:route(Bcls,a1)});await waitFor(()=>!document.querySelector('#exportBtn').disabled&&document.querySelector('#itemList').textContent.includes('二班甲作业题面'));
assert.equal(await ev(()=>document.querySelector('#assignmentSelect').value),a1);
await send('Page.navigate',{url:route(Bcls,a2)});await waitFor(()=>!document.querySelector('#exportBtn').disabled&&document.querySelector('#itemList').textContent.includes('二班乙作业题面'));
assert.equal(await ev(()=>document.querySelector('#assignmentSelect').value),a2);
await send('Page.navigate',{url:route(Bcls,c1)});await waitFor(()=>document.querySelector('#boardEmpty').textContent.includes('指定作业无效'));
assert(await ev(()=>document.querySelector('#assignmentSelect').value===''&&document.querySelector('#exportBtn').disabled&&document.querySelector('#dashboardPanelReview').hidden));
await send('Page.navigate',{url:route(foreign,a1)});await waitFor(()=>document.querySelector('#boardEmpty').textContent.includes('班级无效'));
assert(await ev(()=>document.querySelector('#exportBtn').disabled&&document.querySelector('#dashboardPanelReview').hidden));
await send('Page.navigate',{url:url+'/assignments.html?classId='+encodeURIComponent(Bcls.id)+'&assignmentId='+encodeURIComponent(a1)});
await waitFor(()=>[...document.querySelectorAll('#detail a')].some(a=>a.textContent.includes('在看板里讲评')));
const link=await ev(()=>[...document.querySelectorAll('#detail a')].find(a=>a.textContent.includes('在看板里讲评')).href);
assert.equal(link,route(Bcls,a1));
await send('Page.navigate',{url:link});await waitFor(()=>!document.querySelector('#exportBtn').disabled&&document.querySelector('#itemList').textContent.includes('二班甲作业题面'));
await ev(()=>{window.__release=null;window.__original=window.fetch;window.fetch=async(u,o)=>{if(String(u).startsWith('/api/teacher/dashboard?')){await new Promise(r=>window.__release=r);return new Response(JSON.stringify({error:'合成读取失败'}),{status:500});}return window.__original(u,o)};});
await ev(id=>{const sel=document.querySelector('#assignmentSelect');sel.value=id;sel.dispatchEvent(new Event('change',{bubbles:true}));},a2);
await waitFor(()=>!!window.__release);
assert(await ev(()=>document.querySelector('#exportBtn').disabled&&document.querySelector('#dashboardPanelReview').hidden&&!document.querySelector('#itemList').textContent.includes('二班甲作业题面')&&document.querySelector('#boardEmpty').textContent.includes('加载')));
await ev(()=>window.__release());await waitFor(()=>document.querySelector('#boardEmpty').textContent.includes('合成读取失败'));
assert(await ev(()=>document.querySelector('#exportBtn').disabled&&document.querySelector('#assignmentSelect').value===''&&document.querySelector('#dashboardPanelReview').hidden));
await ev(id=>{window.fetch=window.__original;const sel=document.querySelector('#assignmentSelect');sel.value=id;sel.dispatchEvent(new Event('change',{bubbles:true}));},a2);
await waitFor(()=>!document.querySelector('#exportBtn').disabled&&document.querySelector('#itemList').textContent.includes('二班乙作业题面'));
assert.equal(await ev(()=>document.querySelector('#assignmentSelect').value),a2);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

