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
import {submitAnswers} from '../src/submissions.mjs';
const pause=n=>new Promise(r=>setTimeout(r,n));
test('isolated Chrome: grading drafts survive reversed responses and roster reset attempts are isolated',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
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
const bSecond=A.importStudents(db,t.id,Bcls.id,[{username:'qa-b-other',displayName:'合成乙同学',password:'qa-student-password'}])[0];
const a1=assignment(Bcls,'二班甲作业'),a2=assignment(Bcls,'二班乙作业'),c1=assignment(Ccls,'三班作业');
const bStudent=db.prepare("SELECT user_id id FROM class_members WHERE class_id=? ORDER BY rowid LIMIT 1").get(Bcls.id);
const cStudent=db.prepare("SELECT user_id id FROM class_members WHERE class_id=? LIMIT 1").get(Ccls.id);
const itemIds=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 3').all(a1);
submitAnswers(db,bStudent.id,a1,Object.fromEntries(itemIds.map((it,i)=>[it.id,'合成作答'+(i+1)])));
const answerIds=itemIds.map(it=>db.prepare('SELECT id FROM answers WHERE assignment_item_id=?').get(it.id).id);
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);



const route=url+'/dashboard.html?classId='+Bcls.id+'&assignmentId='+a1;
await send('Page.navigate',{url:route});
await waitFor(()=>document.querySelectorAll('[data-review-student]').length>=2&&!document.querySelector('#exportBtn').disabled);
await ev(id=>document.querySelector('[data-review-student="'+id+'"]').click(),bStudent.id);
await waitFor(()=>document.querySelectorAll('[data-answer-id]').length>=3);
const setEdit=async(id,verdict,reason)=>ev((id,verdict,reason)=>{const row=document.querySelector('[data-answer-id="'+id+'"]');row.querySelector('select').value=verdict;row.querySelector('select').dispatchEvent(new Event('change',{bubbles:true}));row.querySelector('input').value=reason;row.querySelector('input').dispatchEvent(new Event('input',{bubbles:true}));},id,verdict,reason);
const clickGrade=id=>ev(id=>document.querySelector('[data-answer-id="'+id+'"] button').click(),id);
const editState=id=>ev(id=>{const r=document.querySelector('[data-answer-id="'+id+'"]');return {verdict:r.querySelector('select').value,reason:r.querySelector('input').value,disabled:r.querySelector('button').disabled,label:r.querySelector('button').textContent}},id);
await setEdit(answerIds[0],'wrong','甲判分原因');await setEdit(answerIds[1],'partial','乙待保存原因');await setEdit(answerIds[2],'wrong','丙未提交原因');
await ev(()=>{window.__fetch=window.fetch;window.__gates={};window.__bodies=[];window.fetch=async(u,o)=>{if(String(u)==='/api/teacher/judge'){const body=JSON.parse(o.body);window.__bodies.push(body);await new Promise(r=>window.__gates[body.answerId]=r);}return window.__fetch(u,o)}});
await clickGrade(answerIds[0]);await clickGrade(answerIds[1]);await waitFor(()=>Object.keys(window.__gates).length===2);
assert.equal((await editState(answerIds[0])).disabled,true);assert.equal((await editState(answerIds[1])).disabled,true);
await clickGrade(answerIds[0]);assert.equal(await ev(()=>window.__bodies.length),2);assert(await ev(id=>window.__bodies.every(b=>b.classId===id&&b.expectedJudgmentId===null),Bcls.id));
await ev(id=>window.__gates[id](),answerIds[1]);
for(let i=0;i<50;i++){try{if((await editState(answerIds[1])).label==='改判')break;}catch{}await pause(100)}
assert.deepEqual(await editState(answerIds[2]),{verdict:'wrong',reason:'丙未提交原因',disabled:false,label:'手判'});
assert.equal((await editState(answerIds[0])).disabled,true);
await ev(id=>window.__gates[id](),answerIds[0]);
for(let i=0;i<80;i++){try{if((await editState(answerIds[0])).label==='改判')break;}catch{}await pause(100)}
assert.equal((await editState(answerIds[0])).label,'改判');assert.deepEqual(await editState(answerIds[2]),{verdict:'wrong',reason:'丙未提交原因',disabled:false,label:'手判'});
assert.equal(db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,2);
// Simulate a second authenticated browser saving the same still-unjudged answer.
const external=await fetch(url+'/api/teacher/judge',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({classId:Bcls.id,answerId:answerIds[2],verdict:'correct',cause:'',expectedJudgmentId:null})});
assert.equal(external.status,200);const firstJudgment=(await external.json()).judgmentId;assert(firstJudgment);
await ev(()=>{window.__sent=[];window.fetch=async(u,o)=>{if(String(u).startsWith('/api/teacher/judge')||String(u).startsWith('/api/teacher/correct')){const r=await window.__fetch(u,o);window.__sent.push({body:JSON.parse(o.body),status:r.status});return r;}return window.__fetch(u,o)}});
await clickGrade(answerIds[2]);for(let i=0;i<80;i++){try{if((await editState(answerIds[2])).label.includes('核对')&&!(await editState(answerIds[2])).disabled)break;}catch{}await pause(100)}
assert.equal((await editState(answerIds[2])).reason,'丙未提交原因');assert((await editState(answerIds[2])).label.includes('核对'));
assert.equal(await ev(()=>window.__sent[0].status),409);
assert.equal(db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,3);
await clickGrade(answerIds[2]);assert.equal(await ev(()=>window.__sent.length),1);assert.equal((await editState(answerIds[2])).label,'改判');assert.equal(db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,3);
await clickGrade(answerIds[2]);for(let i=0;i<80;i++){if(db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n===4)break;await pause(100)}
assert.equal(db.prepare("SELECT count(*) n FROM judgments WHERE source='teacher'").get().n,4);
await waitFor(()=>window.__sent.length===2);assert(await ev((expected,cl)=>window.__sent[1].status===200&&window.__sent[1].body.expectedJudgmentId===expected&&window.__sent[1].body.classId===cl,firstJudgment,Bcls.id));
await send('Page.navigate',{url:url+'/classes.html'});await waitFor(()=>document.querySelectorAll('#classList .class-row').length>=3);
await ev(()=>{window.__fetch=window.fetch;window.__failed=false;window.fetch=async(u,o)=>{if(String(u).endsWith('/students')&&!window.__failed){window.__failed=true;return new Response(JSON.stringify({error:'合成名单失败'}),{status:500})}return window.__fetch(u,o)}});
await ev(()=>[...document.querySelectorAll('#classList .class-row')].find(x=>x.textContent.includes('二班')).click());
await waitFor(()=>document.querySelector('#retryStudentList'));await ev(()=>document.querySelector('#retryStudentList').click());
await waitFor(()=>document.querySelectorAll('#detail [data-reset]').length===2);
await ev(id=>document.querySelector('[data-reset="'+id+'"]').click(),bStudent.id);
assert(await ev(()=>document.querySelector('#newPass').type==='password'));
await ev(()=>{document.querySelector('#newPass').value='cancelled-fixture-password';document.querySelector('#cancelReset').click()});assert(await ev(()=>!document.querySelector('#newPass')));
await ev(id=>document.querySelector('[data-reset="'+id+'"]').click(),bStudent.id);
await ev(()=>{window.__resetRequests=[];window.__release=null;window.fetch=async(u,o)=>{if(String(u).endsWith('/reset-password')){window.__resetRequests.push(String(u));await new Promise(r=>window.__release=r);}return window.__fetch(u,o)};document.querySelector('#newPass').value='qa-new-password';document.querySelector('#confirmReset').click();});
await waitFor(()=>!!window.__release);
assert(await ev(()=>document.querySelector('#confirmReset').disabled&&document.querySelector('#cancelReset').disabled&&document.querySelector('#newPass').disabled&&[...document.querySelectorAll('[data-reset]')].every(b=>b.disabled)));
await ev(()=>document.querySelector('#confirmReset').onclick());assert.equal(await ev(()=>window.__resetRequests.length),1);
await ev(id=>{const sel=document.querySelector('#studentClassSelect');sel.value=id;sel.dispatchEvent(new Event('change',{bubbles:true}));},Ccls.id);

for(let i=0;i<50;i++){if(await ev(id=>!!document.querySelector('[data-reset="'+id+'"]'),cStudent.id))break;await pause(100)}
assert(await ev(id=>document.querySelector('[data-reset="'+id+'"]').disabled,cStudent.id));
await ev(()=>window.__release());await waitFor(()=>[...document.querySelectorAll('#detail [data-reset]')].every(b=>!b.disabled));
assert.equal(await ev(()=>window.__resetRequests.length),1);
const login=async(username,password)=>(await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password})})).status;
assert.equal(await login('qa-s1','qa-new-password'),200);assert.equal(await login('qa-s2','qa-s-password'),200);
await ev(id=>document.querySelector('[data-reset="'+id+'"]').click(),cStudent.id);await ev(()=>{document.querySelector('#newPass').value='next-unsubmitted-password';document.querySelector('#cancelReset').click()});assert.equal(await ev(()=>window.__resetRequests.length),1);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

