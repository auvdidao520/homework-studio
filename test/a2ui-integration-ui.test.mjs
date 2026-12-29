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
test('integrated Chrome: authenticated A2UI agent and tool receipts remain scoped on refresh',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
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
const draft=d.dispatch(t,'homework_build','save_draft',{title:'合成班级作业',unit:'测试',items:Array.from({length:8},(_,i)=>({prompt:'合成题'+i,itemType:'解答',difficulty:'基础'}))},{classId:Bcls.id});
assert(draft.draftId);
const syntheticAssignment=d.dispatch(t,'homework_assign','publish',{draftId:draft.draftId},{classId:Bcls.id}).assignmentId;
assert(syntheticAssignment);
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:true}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);

const catalogId='https://homework-studio.local/a2ui/v1/catalog';
const msg=(type,p)=>({version:'1.0',[type]:p});
const first=[msg('createSurface',{surfaceId:'review',catalogId,components:[
{id:'root',component:'Column',children:['heading','metrics','chart','details']},
{id:'heading',component:'Text',variant:'h2',text:'学情分析'},
{id:'metrics',component:'Row',children:['submitted','total']},
{id:'submitted',component:'Metric',label:'已交',value:{'@path':'/submitted'}},
{id:'total',component:'Metric',label:'应交',value:20},
{id:'chart',component:'BarChart',label:'题型分布',items:{'@path':'/items'}},
{id:'details',component:'Disclosure',label:'查看学生情况',child:'table'},
{id:'table',component:'Table',columns:[{key:'name',label:'学生'},{key:'status',label:'状态'}],rows:{'@path':'/rows'}}
],dataModel:{submitted:8,items:[{label:'基础',value:3},{label:'巩固',value:5}],rows:[{name:'合成学生甲',status:'已交'},{name:'合成学生乙',status:'待交'}]}})];
const second=[msg('createSurface',{surfaceId:'review',catalogId}),msg('updateComponents',{surfaceId:'review',components:[
{id:'root',component:'Card',child:'row'},{id:'row',component:'Row',children:['badge','list']},
{id:'badge',component:'Badge',text:'建议'},{id:'list',component:'List',children:['one','two']},
{id:'one',component:'Text',text:{'@path':'/note'}},{id:'two',component:'Text',text:'第二种结构'}
]}),msg('updateDataModel',{surfaceId:'review',value:{note:'学习建议'}})];

const post=async(path,body)=>{const r=await fetch(url+'/api/vika/'+path,{method:'POST',headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},body:JSON.stringify(body)});const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data;};
const sendText=async text=>ev(text=>{const input=document.querySelector('#input');input.value=text;return document.querySelector('#sendBtn').onclick()},text);
const beforePublish=db.prepare('SELECT count(*) n FROM assignments').get().n;
const envelope=(messages,text)=>JSON.stringify({type:'homework.a2ui',version:1,text,messages});
await sendText('给二班生成图表');let b=(await post('poll',{})).event;assert(b&&b.text.includes('Homework Studio display-only capability'));
await sendText('给三班生成界面');
const bInput=envelope([...first,msg('updateDataModel',{surfaceId:'review',path:'/submitted',value:12})],'这是模型建议示例');
const br=await post('reply',{id:b.id,key:'qa-a2ui-b',text:bInput});
assert.deepEqual(await post('reply',{id:b.id,key:'qa-a2ui-b',text:bInput}),br);
let cjob=(await post('poll',{})).event;assert(cjob&&cjob.conversationId!==b.conversationId);
const cInput=envelope([msg('createSurface',{surfaceId:'review',catalogId,dataModel:{note:'另一个班的建议'},components:second[1].updateComponents.components})],'另一个模型建议');
await post('reply',{id:cjob.id,key:'qa-a2ui-c',text:cInput});
await ev(()=>loadHistory(true,true));
await waitFor(()=>document.querySelectorAll('#messages .a2ui-host').length===2);
const cards=()=>ev(()=>[...document.querySelectorAll('.chat-turn')].filter(x=>x.querySelector('.a2ui-host')).map(x=>({badge:x.querySelector('.chat-target-badge')?.textContent,text:x.querySelector('.a2ui-host').textContent,hasButton:!!x.querySelector('.a2ui-host button')})));
let rendered=await cards();assert(rendered.some(x=>x.badge==='二班'&&x.text.includes('12')&&x.text.includes('非权威')&&!x.hasButton));assert(rendered.some(x=>x.badge==='三班'&&x.text.includes('另一个班的建议')&&!x.hasButton));
await ev(()=>loadHistory(true,true));assert.equal((await cards()).length,2);
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelectorAll('#messages .a2ui-host').length===2);
assert.deepEqual(await cards(),rendered);
await sendText('给三班生成界面');let bad=(await post('poll',{})).event;
await post('reply',{id:bad.id,key:'qa-a2ui-bad',text:envelope([msg('createSurface',{surfaceId:'evil',catalogId,components:[{id:'root',component:'Button',child:'text',action:{event:{name:'publish'}}},{id:'text',component:'Text',text:'发布'}]})],'安全文字回退')});
await ev(()=>loadHistory(true,true));await waitFor(()=>document.querySelector('#messages').textContent.includes('安全文字回退'));assert.equal((await cards()).length,2);assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,beforePublish);
await sendText('给二班展示讲评图表');const review=(await post('poll',{})).event;assert(review&&review.conversationId===b.conversationId);
await post('reply',{id:review.id,key:'qa-a2ui-review',text:JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_check',action:'review_summary',params:{}})});
await ev(()=>loadHistory(true,true));await waitFor(()=>[...document.querySelectorAll('#messages .a2ui-host')].find(n=>n.textContent.includes('本次讲评统计')));
assert(await ev(()=>{const tool=[...document.querySelectorAll('#messages .a2ui-host')].find(n=>n.textContent.includes('本次讲评统计'));return tool.textContent.includes('本次讲评统计')&&tool.textContent.includes('应交人数')&&tool.textContent.includes('1')&&tool.querySelector('.a2ui-source').textContent==='平台工具结果'&&!tool.closest('.turn-steps')&&tool.getBoundingClientRect().height>0}));
assert(await ev(()=>[...document.querySelectorAll('#messages .a2ui-host')].find(n=>n.textContent.includes('本次讲评统计')).textContent.includes('打开检查批改看板')&&!!document.querySelector('.msg.tool .tool-diagnostic')));
assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,beforePublish);
await send('Page.navigate',{url:url+'/teacher.html'});await waitFor(()=>document.querySelectorAll('#messages .a2ui-host').length===3);
assert.equal((await cards()).length,3);assert(await ev(()=>[...document.querySelectorAll('#messages .a2ui-host')].find(n=>n.textContent.includes('本次讲评统计')).getBoundingClientRect().height>0));
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

