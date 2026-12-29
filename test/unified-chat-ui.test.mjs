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
test('isolated Chrome: unified teacher timeline retains class-scoped delayed drafts and explicit confirmations',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'qa-t',displayName:'李老师',password:'qa-t-password'});
const Acls=A.createClass(db,t.id,'一班'),Bcls=A.createClass(db,t.id,'二班'),Ccls=A.createClass(db,t.id,'三班');
for(const [i,cl] of [Acls,Bcls,Ccls].entries())A.importStudents(db,t.id,cl.id,[{username:'qa-s'+i,displayName:'班级学生'+i,password:'qa-s-password'}]);
const stranger=A.createUser(db,{role:'teacher',username:'qa-other',displayName:'其他教师',password:'qa-t-password'}),foreign=A.createClass(db,stranger.id,'外部班');

const insertConv=db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)');
const insertMsg=db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
for(let j=0;j<3;j++){const id=randomUUID();insertConv.run(id,t.id,Acls.id,'旧会话'+j,new Date().toISOString());for(let i=0;i<10;i++)insertMsg.run(randomUUID(),id,i%2?'assistant':'user','一班历史 '+j+'-'+i,new Date().toISOString());}
const generalConv=randomUUID();insertConv.run(generalConv,t.id,null,'普通对话历史',new Date().toISOString());db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('general-chat:'+t.id,generalConv);insertMsg.run(randomUUID(),generalConv,'user','通用历史问候',new Date().toISOString());insertMsg.run(randomUUID(),generalConv,'assistant','通用历史回答',new Date().toISOString());
const noClass=A.createUser(db,{role:'teacher',username:'qa-empty',displayName:'无班教师',password:'qa-t-password'}),noClassToken=A.createSession(db,noClass.id);
const foreignConv=randomUUID();insertConv.run(foreignConv,stranger.id,foreign.id,'外部会话',new Date().toISOString());insertMsg.run(randomUUID(),foreignConv,'user','FOREIGN-SECRET',new Date().toISOString());
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false,generalChat:true}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===32);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),32);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,5);assert(await ev(()=>document.querySelector('.chat-target-badge.general')?.textContent==='普通对话'&&document.querySelector('#messages').textContent.includes('通用历史回答')));
const post=async(path,body)=>{const r=await fetch(url+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error('vika '+path+' '+r.status+' '+JSON.stringify(d));return d;};
const sendText=async text=>{await ev(text=>{document.querySelector('#input').value=text;return document.querySelector('#sendBtn').onclick()},text);};
const count=()=>db.prepare('SELECT count(*) n FROM messages').get().n;
const items=Array.from({length:8},(_,i)=>({prompt:'合成题 '+i,itemType:'解答',difficulty:'基础',variantKey:'base'}));
// General chat is sent without a class selector and remains in its own history.
await sendText('你好，今天怎么样？');
const generalJob=(await post('poll',{})).event;assert(generalJob&&generalJob.text.includes('你好'));
assert.equal(db.prepare('SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?').get(generalJob.id).class_id,null);
await post('reply',{id:generalJob.id,key:'general-text',text:'你好，今天可以聊普通话题。'});
await ev(()=>loadHistory(true,true));assert(await ev(()=>document.querySelector('#messages').textContent.includes('今天可以聊普通话题')&&document.querySelector('#chatClarification').hidden));
assert.equal(await ev(()=>document.querySelector('#clarifyTarget')),null);
await sendText('给二班生成练习');const b=(await post('poll',{})).event;assert(b&&b.text.includes('二班'));
await sendText('给三班生成练习');assert.equal((await post('poll',{})).event,null,'_core fence_');
await post('reply',{id:b.id,key:'b-save',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'二班草稿测试',unit:'测试',items}})});
const cjob=(await post('poll',{})).event;assert(cjob&&cjob.text.includes('三班'));assert.notEqual(b.conversationId,cjob.conversationId);
await post('reply',{id:cjob.id,key:'c-save',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'三班草稿测试',unit:'测试',items}})});
await post('reply',{id:b.id,key:'b-save',text:JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'二班草稿测试',unit:'测试',items}})});
await ev(()=>loadHistory(true,true));await waitFor(()=>document.querySelectorAll('#messages button').length>=2);
const cards=await ev(()=>[...document.querySelectorAll('.chat-turn')].filter(t=>t.querySelector('button')).map(t=>({badge:t.querySelector('.chat-target-badge')?.textContent,text:t.textContent})));assert(cards.some(x=>x.badge==='二班'&&x.text.includes('二班草稿测试')));assert(cards.some(x=>x.badge==='三班'&&x.text.includes('三班草稿测试')));
await ev(()=>[...document.querySelectorAll('.chat-turn')].find(t=>t.querySelector('.chat-target-badge')?.textContent==='三班'&&t.textContent.includes('三班草稿测试')).querySelector('button').onclick());
await ev(()=>[...document.querySelectorAll('.chat-turn')].find(t=>t.querySelector('.chat-target-badge')?.textContent==='二班'&&t.textContent.includes('二班草稿测试')).querySelector('button').onclick());
const bDraft=db.prepare("SELECT id,class_id,status FROM drafts WHERE title='二班草稿测试'").get(),cDraft=db.prepare("SELECT id,class_id,status FROM drafts WHERE title='三班草稿测试'").get();assert.equal(bDraft.class_id,Bcls.id);assert.equal(cDraft.class_id,Ccls.id);assert.equal(bDraft.status,'draft');assert.equal(cDraft.status,'draft');
const artifacts=await ev(()=>[...document.querySelectorAll('.chat-turn')].filter(t=>t.querySelector('.draft-artifact')).map(t=>({badge:t.querySelector('.chat-target-badge')?.textContent,href:t.querySelector('.draft-artifact a')?.getAttribute('href')})));assert(artifacts.some(x=>x.badge==='二班'&&x.href.includes(bDraft.id)));assert(artifacts.some(x=>x.badge==='三班'&&x.href.includes(cDraft.id)));
await pause(300);
const beforeBare=count();await sendText('发布');assert.equal(count(),beforeBare);assert(await ev(()=>document.querySelector('#chatClarification').textContent.includes('具体草稿')));assert.equal(await ev(()=>document.querySelector('#input').value),'发布');assert(await ev(()=>!document.querySelector('#chatTargetSelect')));await sendText('/assign publish '+JSON.stringify({draftId:bDraft.id}));assert.equal(count(),beforeBare);assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(bDraft.id).status,'draft');assert(await ev(()=>document.querySelector('#chatClarification').textContent.includes('具体草稿')));
await sendText('给二班准备发布草稿，草稿编号 '+bDraft.id);const bp=(await post('poll',{})).event;assert(bp&&bp.conversationId===b.conversationId);
await post('reply',{id:bp.id,key:'b-pub',text:JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId:bDraft.id}})});
await sendText('给三班准备发布草稿，草稿编号 '+cDraft.id);const cp=(await post('poll',{})).event;assert(cp&&cp.conversationId===cjob.conversationId);
await post('reply',{id:cp.id,key:'c-pub',text:JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId:cDraft.id}})});
await ev(()=>loadHistory(true,true));await waitFor(()=>[...document.querySelectorAll('#messages button')].filter(x=>x.textContent.includes('确认发布给')).length===2);
let expectedConfirm=bp.conversationId;
let actualConfirm=await ev(async()=>{window.__confirmUrl='';const orig=window.fetch;window.fetch=(u,o)=>{if(String(u).includes('/confirm/'))window.__confirmUrl=String(u);return orig(u,o)};const btn=[...document.querySelectorAll('.chat-turn')].find(t=>t.querySelector('.chat-target-badge')?.textContent==='二班'&&t.textContent.includes('确认发布给')).querySelector('button');await btn.onclick();window.fetch=orig;return window.__confirmUrl;});
assert(actualConfirm.includes('/api/conversations/'+expectedConfirm+'/confirm/'));assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(bDraft.id).status,'published');assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(cDraft.id).status,'draft');
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelectorAll('.draft-artifact').length>=2);let refreshed=await ev(()=>[...document.querySelectorAll('.chat-turn')].filter(t=>t.querySelector('.draft-artifact')).map(t=>({badge:t.querySelector('.chat-target-badge')?.textContent,href:t.querySelector('.draft-artifact a')?.getAttribute('href'),text:t.querySelector('.draft-artifact').textContent})));assert(refreshed.some(x=>x.badge==='二班'&&x.href.includes(Bcls.id)&&x.text.includes('已发布')));assert(refreshed.some(x=>x.badge==='三班'&&x.href.includes(cDraft.id)&&x.text.includes('草稿')));
await ev(()=>loadHistory(true));assert.equal(await ev(()=>document.querySelectorAll('.draft-artifact').length),refreshed.length);
const before=count();await sendText('生成新的练习');assert.equal(count(),before);assert(await ev(()=>!document.querySelector('#chatClarification').hidden&&!!document.querySelector('.clarify-original')&&!document.querySelector('#clarifyTarget')));assert.equal(await ev(()=>document.querySelector('#input').value),'生成新的练习');
await sendText('九班');assert.equal(count(),before);assert(await ev(()=>document.querySelector('.clarify-original').textContent.includes('生成新的练习')));assert.equal(await ev(()=>document.querySelector('#input').value),'生成新的练习');
await sendText('火箭班');assert.equal(count(),before);assert(await ev(()=>document.querySelector('.clarify-original').textContent.includes('生成新的练习')));assert.equal(await ev(()=>document.querySelector('#input').value),'生成新的练习');
await sendText('二班');
assert(await ev(()=>document.activeElement.id==='input'&&document.querySelector('#chatClarification').hidden));
const pendingJob=(await post('poll',{})).event;assert(pendingJob&&pendingJob.conversationId===b.conversationId);assert.equal(count(),before+1);
assert.equal(db.prepare('SELECT content FROM messages WHERE id=?').get(pendingJob.id).content,'生成新的练习');
const afterChosen=count();await ev(()=>{const input=document.querySelector('#input');input.value='继续处理这个班的练习';input.focus();});await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await waitFor(()=>document.querySelector('#messages').textContent.includes('继续处理这个班的练习'));assert.equal(count(),afterChosen+1);
assert.equal(db.prepare("SELECT c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.content='继续处理这个班的练习'").get().class_id,Bcls.id);
const beforeAmbiguous=count();await sendText('给二班和三班生成练习');assert.equal(count(),beforeAmbiguous);assert(await ev(()=>!document.querySelector('#chatClarification').hidden&&!document.querySelector('#clarifyTarget')));

await ev(()=>document.querySelector('#attachBtn').click());assert(await ev(()=>document.querySelector('#chatClarification').textContent.includes('附件所属班级')));
await ev(()=>[...document.querySelectorAll('#chatClarification button')].find(x=>x.textContent==='取消').click());
const beforeLost=count();await ev(()=>{window.__origFetch=window.fetch;window.fetch=async(u,o)=>{const r=await window.__origFetch(u,o);if(String(u).endsWith('/api/teacher/chat/messages')&&o?.method==='POST')throw new Error('synthetic lost response');return r;};});await sendText('给三班生成核实练习');assert.equal(count(),beforeLost+1);assert(await ev(()=>document.querySelector('#sendBtn').disabled&&!document.querySelector('#retryChatScope').hidden&&document.querySelector('#input').value==='给三班生成核实练习'));await ev(()=>{window.fetch=window.__origFetch;document.querySelector('#retryChatScope').click();});await waitFor(()=>!document.querySelector('#sendBtn').disabled&&document.querySelector('#messages').textContent.includes('给三班生成核实练习'));assert.equal(count(),beforeLost+1);assert.equal(await ev(()=>[...document.querySelectorAll('.msg.user')].filter(m=>m.textContent==='给三班生成核实练习').length),1);
await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await pause(250);await ev(()=>{if(!document.body.classList.contains('sidebar-collapsed'))document.querySelector('#toggleSidebar').click();});await pause(250);assert.equal(await ev(()=>document.documentElement.scrollWidth),390);await sendText('给九班布置');assert(await ev(()=>document.querySelector('#chatClarification').textContent.includes('未找到')));
await ev(t=>localStorage.setItem('hs_teacher_token',t),noClassToken);await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled);
assert(await ev(()=>document.querySelector('#attachBtn').disabled&&!document.querySelector('#sendBtn').disabled&&!document.querySelector('#messages').textContent.includes('通用历史回答')));
await sendText('你好，我想聊聊天');assert(await ev(()=>document.querySelector('#messages').textContent.includes('你好，我想聊聊天')&&document.querySelector('.chat-target-badge.general')));
assert.equal(db.prepare("SELECT c.teacher_id,c.class_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.content='你好，我想聊聊天'").get().teacher_id,noClass.id);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

