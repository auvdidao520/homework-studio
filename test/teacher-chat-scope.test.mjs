import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {once} from 'node:events';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('isolated Chrome: class-scoped persistent chat, legacy histories, pending job ownership and unauthorized access',{skip:!process.env.HS_CHROME_EXECUTABLE},async(t)=>{
 const db=openDb(':memory:');
 const teacher=A.createUser(db,{role:'teacher',username:'scope-teacher',displayName:'Synthetic teacher',password:'test-pw'});
 const foreign=A.createUser(db,{role:'teacher',username:'scope-foreign',displayName:'Other synthetic teacher',password:'test-pw'});
 const clsA=A.createClass(db,teacher.id,'Synthetic A');
 const clsB=A.createClass(db,teacher.id,'Synthetic B');
 const clsX=A.createClass(db,foreign.id,'Synthetic excluded');
 const token='local-scope-test-bridge-only';
 const server=createAppServer({db,vika:{teacher:teacher.id,classroom:clsA.id,token,autoDraft:false}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 const profile=await mkdtemp(join(tmpdir(),'hs-teacher-chat-scope-'));
 const chrome=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'--window-size=1400,900','about:blank'],{stdio:'ignore',windowsHide:true});
 let socket;
 t.after(async()=>{
   socket?.close();
   if(chrome.exitCode===null&&chrome.signalCode===null){
     const stopped=once(chrome,'exit').catch(()=>{});chrome.kill();
     await Promise.race([stopped,sleep(3000)]);
   }
   server.closeAllConnections();
   await new Promise(r=>server.close(r));db.close();
   // Only remove this test's own temporary profile, never an existing user profile.
   if(dirname(resolve(profile))===resolve(tmpdir())&&basename(profile).startsWith('hs-teacher-chat-scope-')){
     await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:200}).catch(()=>{});
   }
 });
 const api=async(path,body,auth)=>{
   const res=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+auth}:{})},body:body===undefined?undefined:JSON.stringify(body)});
   const data=await res.json();
   return {status:res.status,data};
 };
 const ok=async(path,body,auth)=>{const r=await api(path,body,auth);assert.ok(r.status>=200&&r.status<300,path+' failed '+r.status);return r.data;};
 const teacherToken=(await ok('/api/login',{username:'scope-teacher',password:'test-pw'})).token;
 const otherToken=(await ok('/api/login',{username:'scope-foreign',password:'test-pw'})).token;
 const makeConversation=async(classId,title,auth=teacherToken)=>(await ok('/api/conversations',{classId,title},auth)).conversation.id;
 const sendTo=(conv,content,auth=teacherToken)=>ok('/api/conversations/'+conv+'/messages',{content},auth);
 const a1=await makeConversation(clsA.id,'A legacy 1');
 const a2=await makeConversation(clsA.id,'A legacy 2');
 const a3=await makeConversation(clsA.id,'A legacy 3');
 const b1=await makeConversation(clsB.id,'B legacy');
 const x1=await makeConversation(clsX.id,'X legacy',otherToken);
 await sendTo(a1,'A HISTORY ONE');
 const event1=(await ok('/api/vika/poll',{},token)).event;
 assert.equal(event1.conversationId,a1);
 await ok('/api/vika/reply',{id:event1.id,key:'scope-reply-1',text:'A FIRST ANSWER'},token);
 await sendTo(a2,'A HISTORY TWO');
 const event2=(await ok('/api/vika/poll',{},token)).event;
 assert.equal(event2.conversationId,a2);
 await ok('/api/vika/reply',{id:event2.id,key:'scope-reply-2',text:'A SECOND ANSWER'},token);
 await sendTo(a3,'A HISTORY THREE PENDING');
 const pending=(await ok('/api/vika/poll',{},token)).event;
 assert.equal(pending.conversationId,a3);
 await sendTo(b1,'B PRIVATE HISTORY');
 await sendTo(x1,'EXTERNAL TEACHER HISTORY',otherToken);
 const messages=()=>db.prepare('SELECT count(*) n FROM messages').get().n;
 const conversations=()=>db.prepare('SELECT count(*) n FROM conversations').get().n;
 const initialMessages=messages(),initialConversations=conversations();

 let port;
 for(let i=0;i<100&&!port;i++){try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(!port)await sleep(100);}
 assert.ok(port);
 const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 socket=new WebSocket(tabs.find(tab=>tab.type==='page').webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
 let next=0; const calls=new Map();
 socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Page.javascriptDialogOpening')socket.send(JSON.stringify({id:++next,method:'Page.handleJavaScriptDialog',params:{accept:true}}));if(m.id&&calls.has(m.id)){const [resolve,reject]=calls.get(m.id);calls.delete(m.id);m.error?reject(new Error(m.error.message)):resolve(m.result);}};
 const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;calls.set(id,[resolve,reject]);socket.send(JSON.stringify({id,method,params}));});
 const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text+' '+r.exceptionDetails.exception?.description);return r.result.value;};
 const wait=async expression=>{for(let i=0;i<120;i++){if(await evaluate(expression))return;await sleep(100);}throw new Error('Timed out: '+expression);};
 const selectClass=id=>evaluate("document.getElementById('taskClassSelect').value="+JSON.stringify(id)+";document.getElementById('taskClassSelect').dispatchEvent(new Event('change'))");
 const content=()=>evaluate("document.getElementById('messages').textContent");
 const has=text=>"document.getElementById('messages').textContent.includes("+JSON.stringify(text)+")";
 await send('Page.enable');
 await send('Page.navigate',{url:origin+'/teacher.html'});
 await wait("!!document.getElementById('hsLoginUser')");
 await evaluate("document.getElementById('hsLoginUser').value='scope-teacher';document.getElementById('hsLoginPass').value='test-pw';document.querySelector('#gate button').click()");
 await wait("!!document.getElementById('taskClassSelect')&&!document.getElementById('chatView').hidden");
 assert.equal(await evaluate("document.getElementById('taskClassSelect').value"),'');
 assert.equal(await evaluate("document.getElementById('chatClassScope').hidden"),false);
 assert.equal(await evaluate("document.getElementById('sendBtn').disabled"),true);
 assert.equal(await evaluate("document.getElementById('attachBtn').disabled"),true);
 assert.ok(!(await content()).includes('A HISTORY'));
 assert.deepEqual(await evaluate("Array.from(document.getElementById('taskClassSelect').options,e=>e.value)").then(x=>x.sort()),['',clsA.id,clsB.id].sort());
 await evaluate("document.getElementById('input').value='MUST NOT WRITE WITHOUT CLASS';document.getElementById('sendBtn').click()");
 await sleep(150);
 assert.equal(messages(),initialMessages);assert.equal(conversations(),initialConversations);

 await selectClass(clsA.id); await wait(has('A HISTORY THREE PENDING'));
 assert.match(await content(),/A HISTORY ONE.*A FIRST ANSWER.*A HISTORY TWO.*A SECOND ANSWER.*A HISTORY THREE PENDING/s);
 assert.ok(!(await content()).includes('B PRIVATE HISTORY'));
 assert.ok(!(await content()).includes('EXTERNAL TEACHER HISTORY'));
 assert.equal(await evaluate("document.querySelectorAll('#messages .chat-turn').length"),3);
 await selectClass(clsB.id); await wait(has('B PRIVATE HISTORY'));
 assert.ok(!(await content()).includes('A HISTORY'));
 assert.ok(!(await content()).includes('EXTERNAL TEACHER HISTORY'));
 assert.equal(await evaluate("document.getElementById('sendBtn').disabled"),false);
 // The old A reply is delivered by a local fixture, while B is visible.
 await ok('/api/vika/reply',{id:pending.id,key:'scope-late-a-reply',text:'A THREE LATE ANSWER'},token);
 await sleep(300);
 assert.ok(!(await content()).includes('A THREE LATE ANSWER'));
 await selectClass(clsA.id);await wait(has('A THREE LATE ANSWER'));
 assert.ok(!(await content()).includes('B PRIVATE HISTORY'));
 assert.match(await evaluate("document.getElementById('messages').querySelectorAll('.chat-turn')[2].textContent"),/A HISTORY THREE PENDING.*A THREE LATE ANSWER/s);
 const job=db.prepare('SELECT m.conversation_id,j.reply_id FROM vika_jobs j JOIN messages m ON m.id=j.id WHERE j.id=?').get(pending.id);
 assert.equal(job.conversation_id,a3);assert.ok(job.reply_id);
 assert.equal(db.prepare('SELECT conversation_id FROM messages WHERE id=?').get(job.reply_id).conversation_id,a3);

 // A valid explicit selection survives a real page reload, not a new conversation.
 await selectClass(clsB.id);await wait(has('B PRIVATE HISTORY'));
 await send('Page.reload');
 await wait("document.getElementById('taskClassSelect')?.value==="+JSON.stringify(clsB.id)+"&&"+has('B PRIVATE HISTORY'));
 assert.ok(!(await content()).includes('A HISTORY'));
 assert.equal(conversations(),initialConversations);

 // Scope writes still belong to B, and a blank selection prevents further writes.
 await wait("!document.getElementById('sendBtn').disabled");
 await evaluate("document.getElementById('input').value='B NEW LOCAL MESSAGE';document.getElementById('sendBtn').click()");
 await wait(has('B NEW LOCAL MESSAGE'));
 await wait("!document.getElementById('sendBtn').disabled");
 assert.equal(db.prepare("SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.content='B NEW LOCAL MESSAGE'").get().class_id,clsB.id);
 await selectClass('');
 await wait("document.getElementById('sendBtn').disabled");
 assert.ok(!(await content()).includes('B PRIVATE HISTORY'));
 const afterB=messages();
 await evaluate("document.getElementById('input').value='MUST NOT WRITE AFTER CLEAR';document.getElementById('sendBtn').click()");
 await sleep(150);
 assert.equal(messages(),afterB);assert.equal(conversations(),initialConversations);
 // Direct API attempts cannot bypass class ownership.
 assert.ok([400,403].includes((await api('/api/teacher/conversation',{classId:clsX.id},teacherToken)).status));
 assert.equal((await api('/api/teacher/conversation/messages?classId='+encodeURIComponent(clsX.id),undefined,teacherToken)).status,403);
 assert.ok([403,404].includes((await api('/api/conversations/'+x1+'/messages',{content:'FORGED'},teacherToken)).status));
 assert.equal(messages(),afterB);

 // Different logged-in teacher with one class sees no selector and no prior
 // teacher history/session selection, even in this same isolated browser tab.
 await evaluate("localStorage.setItem('hs_teacher_token',"+JSON.stringify(otherToken)+")");
 await send('Page.reload');
 await wait(has('EXTERNAL TEACHER HISTORY'));
 assert.equal(await evaluate("document.getElementById('chatClassScope').hidden"),true);
 assert.equal(await evaluate("document.getElementById('taskClassSelect')"),null);
 assert.ok(!(await content()).includes('A HISTORY'));
 assert.ok(!(await content()).includes('B PRIVATE HISTORY'));
});
