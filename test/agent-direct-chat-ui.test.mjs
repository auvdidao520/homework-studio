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
test('isolated Chrome: agent-native chat sends original utterances and labels verified tool scopes',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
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
const oldConv=randomUUID();db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(oldConv,t.id,Acls.id,'旧课务历史',at);
db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(randomUUID(),oldConv,'user','旧的一班消息',at);
const bridgeToken='synthetic-ui-ranking-token-never-production';
const token=A.createSession(db,t.id);
const server=createAppServer({db,vika:{teacher:t.id,classroom:Acls.id,classrooms:[Acls.id,Bcls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:true,personalLearning:true,generalChat:true,agentChat:true}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});


await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled);
const bridge=async(path,body)=>{const r=await fetch(url+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error('bridge '+path+' '+r.status+' '+JSON.stringify(d));return d;};
const sendText=async message=>ev(message=>{const input=document.querySelector('#input');input.value=message;return document.querySelector('#sendBtn').onclick()},message);
const call=(tool,action,params,classId)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params,classId});
const scope=id=>db.prepare('SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?').get(id)?.class_id;
const counts=()=>['assignments','submissions','judgments','drafts'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
const baseline=counts();
assert(await ev(()=>document.querySelector('#messages').textContent.includes('旧的一班消息')));
await ev(()=>{window.__chatRequests=[];const orig=window.fetch;window.fetch=(input,opts)=>{if(opts?.method==='POST'&&String(input).includes('/api/teacher/chat/'))window.__chatRequests.push({path:String(input),body:JSON.parse(opts.body)});return orig(input,opts);};});
const sent=[];
async function user(message){
 sent.push(message);await sendText(message);
 assert(await ev(()=>document.querySelector('#chatClarification').hidden&&!document.querySelector('#clarifyTarget')));
 const job=(await bridge('poll',{})).event;assert(job,'each original turn must be admitted');
 const recorded=db.prepare('SELECT content FROM messages WHERE id=?').get(job.id);
 assert.equal(recorded.content,message,'no trimming, classification, or client rewriting');
 assert.equal(scope(job.id),null,'root conversation remains neutral');
 return job;
}
async function plain(job,key,text){await bridge('reply',{id:job.id,key,text});await ev(()=>loadHistory(true,true));}
const firstJob=await user('你好');await plain(firstJob,'greet','你好，今天想聊些什么？');
assert(await ev(()=>!document.querySelector('.chat-target-badge.general')));
const review=await user('二班最近一次作业怎么样？');
await bridge('reply',{id:review.id,key:'review',text:call('homework_check','review_summary',{},Bcls.id)});
let receipt=(await bridge('poll',{})).event;assert(receipt);
let reviewResult=JSON.parse(receipt.text);
assert.equal(reviewResult.ok,true);assert.equal(reviewResult.result.assignmentId,'b-latest');
await plain(receipt,'review-final','二班最近一次作业已收到讲评结果。');
assert(await ev(()=>[...document.querySelectorAll('.chat-turn')].some(turn=>turn.querySelector('.chat-target-badge')?.textContent==='算法训练二班'&&turn.textContent.includes('二班最近一次作业'))));
const clarify=await user('  你可以自己判断  ');await plain(clarify,'clarify','我会根据实际证据判断。');
const rank=await user('行，那你判断一下吧');
await bridge('reply',{id:rank.id,key:'rank',text:call('homework_check','learning_rank',{limit:5},Bcls.id)});
receipt=(await bridge('poll',{})).event;assert(receipt);
const result=JSON.parse(receipt.text);assert.equal(result.ok,true);
assert.equal(result.result.studentCount,3);assert.equal(result.result.assessedCount,2);assert.equal(result.result.insufficientCount,1);
assert.equal(result.result.students[0].score,0);assert.ok(JSON.stringify(result.result.students[0]).includes('低甲'));
assert(!receipt.text.includes('SECRET RAW')&&!receipt.text.includes('一班不可混入'));
await plain(receipt,'rank-final','低甲掌握度最低；缺证据同学不参加排序。');
assert(await ev(()=>[...document.querySelectorAll('.chat-turn')].some(turn=>turn.querySelector('.chat-target-badge')?.textContent==='算法训练二班'&&turn.textContent.includes('低甲掌握度最低'))));
const unknown=await user('火箭班怎么样？');await plain(unknown,'clarify-unknown','请问你指的是哪个班级？');
assert(await ev(()=>document.querySelector('#messages').textContent.includes('请问你指的是哪个班级？')&&document.querySelector('#chatClarification').hidden));
const draftJob=await user('帮我生成合适的练习');
await bridge('reply',{id:draftJob.id,key:'draft-review',text:call('homework_check','review_summary',{},Bcls.id)});
const draftReview=(await bridge('poll',{})).event;assert(draftReview);const reviewPayload=JSON.parse(draftReview.text);
assert.equal(reviewPayload.result.assignmentId,'b-latest');
const items=Array.from({length:16},(_,i)=>({prompt:'合成分层题 '+i,itemType:'解答',difficulty:'基础',variantKey:i<8?'foundation':'challenge',sourceItemId:'b-latestitem'}));
await bridge('reply',{id:draftReview.id,key:'draft-save',text:call('homework_build','save_draft',{title:'新Agent二班草稿',reviewId:reviewPayload.resultId,items},Bcls.id)});
const savedReceipt=(await bridge('poll',{})).event;assert(savedReceipt);const savedPayload=JSON.parse(savedReceipt.text);
assert.equal(savedPayload.ok,true,JSON.stringify(savedPayload));
const draftId=savedPayload.result.draftId;assert.ok(draftId);
assert.equal(db.prepare('SELECT class_id FROM drafts WHERE id=?').get(draftId).class_id,Bcls.id);
await plain(savedReceipt,'draft-final','已准备二班草稿，等待教师确认。');
assert(await ev(id=>[...document.querySelectorAll('.chat-turn')].some(turn=>turn.querySelector('.chat-target-badge')?.textContent==='算法训练二班'&&[...turn.querySelectorAll('a')].some(a=>a.getAttribute('href')?.includes('draftId='+id))),draftId));
const publish=await user('发布');await plain(publish,'publish','请在具体草稿的工作台中预览并确认发布。');
assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId).status,'draft');
assert.deepEqual(counts(),[baseline[0],baseline[1],baseline[2],baseline[3]+1]);
const requests=await ev(()=>window.__chatRequests);assert.equal(requests.length,sent.length);
assert.deepEqual(requests.map(x=>x.path),sent.map(()=>'/api/teacher/chat/messages'));
assert.deepEqual(requests.map(x=>x.body),sent.map(content=>({classId:null,content})));
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelector('#messages').textContent.includes('低甲掌握度最低'));
assert(await ev(()=>!document.querySelector('.chat-target-badge.general')&&[...document.querySelectorAll('.chat-target-badge')].some(b=>b.textContent==='算法训练二班')));
assert(await ev(id=>[...document.querySelectorAll('a')].some(a=>a.getAttribute('href')?.includes('draftId='+id)),draftId));
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});
