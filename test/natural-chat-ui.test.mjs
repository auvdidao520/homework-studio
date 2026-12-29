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
test('isolated Chrome: ordinary chat, explicit class summary and contextual personal mastery with real evidence',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'rank-teacher',displayName:'李老师',password:'qa-password'});
const Acls=A.createClass(db,t.id,'算法训练一班'),Bcls=A.createClass(db,t.id,'算法训练二班');
const first=A.importStudents(db,t.id,Acls.id,[{username:'foreign-s',displayName:'一班不可混入',password:'qa-password'}])[0];
const students=A.importStudents(db,t.id,Bcls.id,['低甲','高乙','缺证据'].map((displayName,i)=>({displayName,username:'rank-student-'+i,password:'qa-password'})));
const at=new Date(Date.now()-1000).toISOString();
db.prepare("INSERT INTO goals(id,unit,name,kind,created_at) VALUES('goal','unit','循环次数','observation',?)").run(at);
function paper(id,cls,roster,verdicts){
 db.prepare('INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)').run(id,cls.id,t.id,id,'unit',at,at);
 db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,1,?,'解答','基础','goal')").run(id+'item',id,id+' prompt');
 roster.forEach((student,i)=>{
  const key=id+i;
  db.prepare('INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)').run(key+'r',id,student.id);
  db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run(key+'s',id,student.id,at);
  db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run(key+'a',key+'s',id+'item','SECRET RAW '+student.username,at);
  db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(key+'j',key+'a',verdicts[i],at);
 });
}
paper('a-latest',Acls,[first],['correct']);
paper('b-latest',Bcls,students,['wrong','correct','partial']);
const bridgeToken='synthetic-ui-ranking-token-never-production';
const token=A.createSession(db,t.id);
const server=createAppServer({db,vika:{teacher:t.id,classroom:Acls.id,classrooms:[Acls.id,Bcls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:true,personalLearning:true,generalChat:true}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});


await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled);
const bridge=async(path,body)=>{const r=await fetch(url+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error('bridge '+path+' '+r.status+' '+JSON.stringify(d));return d;};
const sendText=async message=>ev(message=>{const input=document.querySelector('#input');input.value=message;return document.querySelector('#sendBtn').onclick()},message);
const call=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
const scope=id=>db.prepare('SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?').get(id)?.class_id;
const counts=()=>['assignments','submissions','judgments','drafts'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
const baseline=counts();
await sendText('你好');let firstJob=(await bridge('poll',{})).event;
assert(firstJob&&scope(firstJob.id)===null);await bridge('reply',{id:firstJob.id,key:'greet',text:'你好，今天想聊些什么？'});
await ev(()=>loadHistory(true,true));assert(await ev(()=>document.querySelector('.chat-target-badge.general')?.textContent==='普通对话'));
const initial=db.prepare('SELECT count(*) n FROM messages').get().n;
await sendText('生成新的练习');assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,initial);assert(await ev(()=>!document.querySelector('#chatClarification').hidden&&document.querySelector('.clarify-original')&&!document.querySelector('#clarifyTarget')));
await sendText('二班最近一次作业怎么样？');let review=(await bridge('poll',{})).event;assert(review&&scope(review.id)===Bcls.id);
await bridge('reply',{id:review.id,key:'review',text:call('homework_check','review_summary',{})});
let receipt=(await bridge('poll',{})).event;assert(receipt);let reviewResult=JSON.parse(receipt.text);
assert.equal(reviewResult.ok,true);assert.equal(reviewResult.result.assignmentId,'b-latest');
await bridge('reply',{id:receipt.id,key:'review-final',text:'二班最近一次作业已收到讲评结果。'});
await ev(()=>loadHistory(true,true));assert(await ev(()=>[...document.querySelectorAll('.chat-turn')].some(turn=>turn.querySelector('.chat-target-badge')?.textContent==='算法训练二班'&&turn.textContent.includes('二班最近一次作业'))));
await sendText('谁掌握度最低？');let rank=(await bridge('poll',{})).event;assert(rank&&scope(rank.id)===Bcls.id);assert(rank.text.includes('learning_rank'));
await bridge('reply',{id:rank.id,key:'rank',text:call('homework_check','learning_rank',{limit:5})});
receipt=(await bridge('poll',{})).event;assert(receipt);const result=JSON.parse(receipt.text);assert.equal(result.ok,true);
assert.equal(result.result.studentCount,3);assert.equal(result.result.assessedCount,2);assert.equal(result.result.insufficientCount,1);
assert.equal(result.result.students[0].score,0);assert.ok(JSON.stringify(result.result.students[0]).includes('低甲'));assert(!JSON.stringify(result.result.students).includes('缺证据'));assert(!receipt.text.includes('SECRET RAW')&&!receipt.text.includes('一班不可混入'));
await bridge('reply',{id:receipt.id,key:'rank-final',text:'低甲掌握度最低；缺证据同学不参加排序。'});
await ev(()=>loadHistory(true,true));assert(await ev(()=>[...document.querySelectorAll('.chat-turn')].some(turn=>turn.querySelector('.chat-target-badge')?.textContent==='算法训练二班'&&turn.textContent.includes('低甲掌握度最低')&&turn.textContent.includes('缺证据同学不参加排序'))));
const beforePublish=db.prepare('SELECT count(*) n FROM messages').get().n;await sendText('发布');assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,beforePublish);assert(await ev(()=>document.querySelector('#chatClarification').textContent.includes('具体草稿')));
assert.deepEqual(counts(),baseline);
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelector('#messages').textContent.includes('低甲掌握度最低'));
assert(await ev(()=>document.querySelector('.chat-target-badge.general')?.textContent==='普通对话'&&[...document.querySelectorAll('.chat-target-badge')].some(b=>b.textContent==='算法训练二班')));
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});
