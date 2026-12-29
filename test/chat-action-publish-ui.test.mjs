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
test('isolated Chrome: clicking a persisted A2UI button sends exact instruction and direct publisher delivers real tiered papers',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'rank-teacher',displayName:'李老师',password:'qa-password'});
const Acls=A.createClass(db,t.id,'算法训练一班'),Bcls=A.createClass(db,t.id,'算法训练二班');
const first=A.importStudents(db,t.id,Acls.id,[{username:'foreign-s',displayName:'一班不可混入',password:'qa-password'}])[0];
const students=A.importStudents(db,t.id,Bcls.id,['低甲','中乙','高丙','缺证据一','缺证据二','缺证据三','缺证据四','缺证据五'].map((displayName,i)=>({displayName,username:'rank-student-'+i,password:'qa-password'})));
const at=new Date(Date.now()-1000).toISOString();
db.prepare("INSERT INTO goals(id,unit,name,kind,created_at) VALUES('goal','unit','循环次数','observation',?)").run(at);
function paper(id,cls,roster,verdicts){
 db.prepare('INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)').run(id,cls.id,t.id,id,'unit',at,at);
 for(let i=0;i<3;i++)db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,?,?, '解答','基础','goal')").run(id+'item'+i,id,i+1,id+' question '+i);
 roster.forEach((student,i)=>{
  const key=id+i;db.prepare('INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)').run(key+'r',id,student.id);
  if(!verdicts[i])return;
  db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run(key+'s',id,student.id,at);
  for(let j=0;j<3;j++){
   db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(key+'a'+j,key+'s',id+'item'+j,'SYNTHETIC '+student.username,at);
   db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(key+'j'+j,key+'a'+j,verdicts[i],at);
  }
 });
}
paper('a-latest',Acls,[first],['correct']);
paper('b-latest',Bcls,students,['wrong','partial','correct']);
const oldConv=randomUUID();db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(oldConv,t.id,Acls.id,'旧课务历史',at);
db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(randomUUID(),oldConv,'user','旧的一班消息',at);
const bridgeToken='synthetic-ui-ranking-token-never-production';
const token=A.createSession(db,t.id);
const server=createAppServer({db,vika:{teacher:t.id,classroom:Acls.id,classrooms:[Acls.id,Bcls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:true,personalLearning:true,generalChat:true,agentChat:true,directPublish:true}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});


await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled);
const bridge=async(path,body)=>{const r=await fetch(url+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error('bridge '+path+' '+r.status+' '+JSON.stringify(d));return d;};
const sendText=async message=>ev(message=>{const input=document.querySelector('#input');input.value=message;return document.querySelector('#sendBtn').onclick()},message);
const call=(tool,action,params,classId)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params,classId});
const scope=id=>db.prepare('SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?').get(id)?.class_id;
const counts=()=>['assignments','submissions','judgments','drafts'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
const api=async(path,body,bearer=token)=>{const r=await fetch(url+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
const unrelated=(await api('/api/teacher/drafts',{classId:Acls.id,title:'不能误发的一班草稿',unit:'unit',items:Array.from({length:8},(_,i)=>({prompt:'一班题'+i,itemType:'解答',difficulty:'基础'}))})).data.draftId;assert.ok(unrelated);
const baseline=counts();
async function user(message){await sendText(message);const job=(await bridge('poll',{})).event;assert(job);assert.equal(scope(job.id),null);return job;}
async function plain(job,key,text){await bridge('reply',{id:job.id,key,text});await ev(()=>loadHistory(true,true));}
const draftJob=await user('请根据二班真实错题生成两份分层练习');
await bridge('reply',{id:draftJob.id,key:'draft-review',text:call('homework_check','review_summary',{},Bcls.id)});
const review=(await bridge('poll',{})).event;assert(review);const reviewPayload=JSON.parse(review.text);assert.equal(reviewPayload.result.assignmentId,'b-latest');
const items=Array.from({length:16},(_,i)=>({prompt:'合成分层题 '+i,itemType:'解答',difficulty:i<8?'基础':'困难',...(i>=8?{examMethod:'边界检查'}:{}),variantKey:i<8?'foundation':'challenge',sourceItemId:'b-latestitem0'}));
await bridge('reply',{id:review.id,key:'draft-save',text:call('homework_build','save_draft',{title:'聊天确认二班两层草稿',reviewId:reviewPayload.resultId,items},Bcls.id)});
const saved=(await bridge('poll',{})).event;assert(saved);
const savedPayload=JSON.parse(saved.text);assert.equal(savedPayload.ok,true,JSON.stringify(savedPayload));const draftId=savedPayload.result.draftId;
const label='请按刚刚的两层方案给二班同学发布';
const surfaceId='publish-next',componentId='publish';
const envelope=JSON.stringify({type:'homework.a2ui',version:1,text:'二班两份练习已经准备好。',messages:[{version:'1.0',createSurface:{surfaceId,catalogId:'https://homework-studio.local/a2ui/v1/catalog',components:[{id:'root',component:'Column',children:['heading',componentId]},{id:'heading',component:'Text',text:'继续分发本次作业'},{id:componentId,component:'Button',label,action:{type:'message',content:label}}]}}]});
await plain(saved,'draft-action',envelope);
assert(await ev(id=>[...document.querySelectorAll('a')].some(a=>a.href.includes('draftId='+id)),draftId));
assert.deepEqual(counts(),[baseline[0],baseline[1],baseline[2],baseline[3]+1]);
const h=(await api('/api/teacher/chat/messages?after=0')).data;
const original=h.messages.find(m=>m.a2uiSource==='agent'&&m.a2uiActions?.enabled&&m.a2ui?.some(x=>x.createSurface?.surfaceId===surfaceId));assert(original);
await waitFor(()=>!!document.querySelector('.a2ui-action-button')&&!document.querySelector('.a2ui-action-button').disabled);
assert.equal(await ev(()=>document.querySelector('.a2ui-action-button').textContent),label);
const invalid=await api('/api/teacher/chat/a2ui-action',{messageId:original.id,surfaceId,componentId:'fake'});
assert([400,403,404,409].includes(invalid.status));
const events=await ev(async()=>{const requests=[];const orig=window.fetch;window.fetch=(u,o)=>{if(String(u).includes('/api/teacher/chat/'))requests.push({url:String(u),body:o?.body?JSON.parse(o.body):null});return orig(u,o);};try{const button=document.querySelector('.a2ui-action-button');const a=button.onclick(),b=button.onclick();await Promise.all([a,b]);return requests.filter(r=>r.body);}finally{window.fetch=orig;}});
assert.deepEqual(events,[{url:'/api/teacher/chat/a2ui-action',body:{messageId:original.id,surfaceId,componentId}}]);
assert(await ev(()=>document.querySelector('.a2ui-action-button').disabled&&document.querySelector('.a2ui-action-button').getAttribute('data-action-state')==='sent'));
const publishJob=(await bridge('poll',{})).event;assert(publishJob&&scope(publishJob.id)===null);
assert.equal(db.prepare('SELECT content FROM messages WHERE id=?').get(publishJob.id).content,label);assert.equal(publishJob.conversationId,original.conversationId);
assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId).status,'draft');
await bridge('reply',{id:publishJob.id,key:'direct-publish',text:call('homework_assign','publish',{draftId},Bcls.id)});
const receipt=(await bridge('poll',{})).event;assert(receipt,'direct publication must return a real tool receipt');
const publishResult=JSON.parse(receipt.text);assert.equal(publishResult.ok,true,JSON.stringify(publishResult));assert.equal(publishResult.result.draftId,draftId);assert.equal(publishResult.result.recipientCount,students.length);
const assignmentId=publishResult.result.assignmentId;
await plain(receipt,'publish-final','已向二班学生分发实际作业。');
assert.equal(await ev(()=>location.pathname),'/teacher.html');
assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId).status,'published');
assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(unrelated).status,'draft');
assert.deepEqual(counts(),[baseline[0]+1,baseline[1],baseline[2],baseline[3]+1]);
assert(await ev(id=>[...document.querySelectorAll('.draft-artifact')].some(card=>card.textContent.includes('已发布给 8 人')&&[...card.querySelectorAll('a')].some(a=>a.href.includes('assignmentId='+id))),assignmentId));
assert(await ev(()=>![...document.querySelectorAll('#messages button')].some(x=>x.textContent.includes('确认发布给'))));
const expected=['foundation','foundation','challenge','foundation','foundation','foundation','foundation','foundation'];
for(let i=0;i<students.length;i++){
 const bearer=A.createSession(db,students[i].id);const list=await api('/api/student/assignments',undefined,bearer);assert(list.data.assignments.some(a=>a.id===assignmentId&&a.variant_key===expected[i]));
 const paper=await api('/api/student/assignments/'+assignmentId,undefined,bearer);assert.equal(paper.status,200);assert.equal(paper.data.variantKey,expected[i]);assert.equal(paper.data.items.length,8);assert(!JSON.stringify(paper.data).includes('referenceAnswer'));
}
const other=await api('/api/student/assignments',undefined,A.createSession(db,first.id));assert(!other.data.assignments.some(a=>a.id===assignmentId));
const messagesBefore=db.prepare('SELECT count(*) n FROM messages').get().n;
const duplicate=await api('/api/teacher/chat/a2ui-action',{messageId:original.id,surfaceId,componentId});assert.equal(duplicate.status,200);assert.equal(duplicate.data.messageId,publishJob.id);assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,messagesBefore);
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelector('#messages').textContent.includes('已向二班学生分发实际作业'));
assert(await ev(()=>document.querySelector('.a2ui-action-button').disabled&&document.querySelector('.a2ui-action-button').getAttribute('data-action-state')==='sent'));
assert(await ev(id=>[...document.querySelectorAll('#messages a')].some(a=>a.href.includes('assignmentId='+id)),assignmentId));
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});
