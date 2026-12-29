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
test('isolated Chrome: A2UI surfaces, updates, invalid fallbacks and scoped replay',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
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
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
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
assert(await ev(()=>typeof window.hsCreateA2uiRenderer==='function'));
await ev((first,second)=>{const host1=document.createElement('div'),host2=document.createElement('div');host1.id='qa-first';host2.id='qa-second';document.querySelector('#messages').append(host1,host2);window.__r1=hsCreateA2uiRenderer(host1,'tool');window.__r2=hsCreateA2uiRenderer(host2,'agent');if(!__r1.update(first).ok||!__r2.update(second).ok)throw Error('render failed');},first,second);
assert(await ev(()=>document.querySelector('#qa-first .a2ui-metric-value').textContent==='8'&&document.querySelectorAll('#qa-first .a2ui-bar-row').length===2&&document.querySelector('#qa-second .a2ui-card .a2ui-list').textContent.includes('学习建议')));
assert(await ev(()=>document.querySelector('#qa-second .a2ui-source').textContent.includes('非权威')));
await ev(()=>document.querySelector('#qa-first summary').focus());await send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',text:' ',code:'Space',windowsVirtualKeyCode:32});await send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});await waitFor(()=>document.querySelector('#qa-first details').open);assert.equal(await ev(()=>document.querySelectorAll('#qa-first tbody tr').length),2);
assert(await ev(update=>__r1.update(update).ok,[msg('updateDataModel',{surfaceId:'review',path:'/submitted',value:12})]));
assert(await ev(()=>document.querySelector('#qa-first .a2ui-metric-value').textContent==='12'&&document.querySelector('#qa-second .a2ui-list').textContent.includes('学习建议')));
const malformed=[
 [msg('createSurface',{surfaceId:'evil',catalogId:'https://other.example/catalog',components:[{id:'root',component:'Text',text:'wrong'}]})],
 [msg('updateComponents',{surfaceId:'review',components:[{id:'root',component:'Button',child:'heading',action:{event:{name:'publish'}}}]})],
 [msg('updateComponents',{surfaceId:'review',components:[{id:'root',component:'Column',children:['root']}]})],
 [msg('updateComponents',{surfaceId:'review',components:[{id:'heading',component:'Text',text:'one'},{id:'heading',component:'Text',text:'two'}]})],
 [msg('updateDataModel',{surfaceId:'review',path:'/__proto__/polluted',value:true})],
 [msg('updateDataModel',{surfaceId:'other',path:'/submitted',value:100})],
 [msg('updateComponents',{surfaceId:'review',components:Array.from({length:161},(_,i)=>({id:'extra'+i,component:'Text',text:'bad'}))})],
 [msg('updateComponents',{surfaceId:'review',components:[{id:'heading',component:'Text',text:{'@call':'eval',args:{}}}]})]
];
for(const batch of malformed)assert(await ev(batch=>!__r1.update(batch).ok&&document.querySelector('#qa-first .a2ui-metric-value').textContent==='12'&&!({}).polluted,batch));
const injection=[msg('createSurface',{catalogId,surfaceId:'xss',components:[{id:'root',component:'Text',text:'<img src=x onerror=alert(1)><script>bad()</script>'}]})];
assert(await ev(batch=>{const n=hsRenderA2ui(batch,'agent');return n.textContent.includes('<img')&&!n.querySelector('img')&&!n.querySelector('script')&&!n.querySelector('button')},injection));
assert(await ev(()=>!document.querySelector('#qa-first button')&&!document.querySelector('#qa-second button')));
const moreRows=Array.from({length:21},(_,i)=>({name:'合成学生'+(i+1),status:'待交'}));
assert(await ev(batch=>__r1.update(batch).ok,[msg('updateDataModel',{surfaceId:'review',path:'/rows',value:moreRows})]));
await ev(()=>{document.querySelector('#qa-first details').open=true;document.querySelector('#qa-first .a2ui-pager button:last-child').click()});
assert(await ev(()=>document.querySelector('#qa-first tbody tr').textContent.includes('11')&&document.querySelectorAll('#qa-first tbody tr').length===10&&document.querySelector('#qa-first .a2ui-page-status').textContent.includes('2/3')));
await ev(()=>document.querySelector('#qa-first .a2ui-pager button:last-child').click());
assert(await ev(()=>document.querySelectorAll('#qa-first tbody tr').length===1&&document.querySelector('#qa-first .a2ui-pager button:last-child').disabled));

assert(await ev(batch=>__r2.update(batch).ok&&!document.querySelector('#qa-second .a2ui-surface'),[msg('deleteSurface',{surfaceId:'review'})]));
await ev(()=>document.querySelector('#qa-first').scrollIntoView({block:'center'}));
const desktop=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(os.tmpdir(),'a2ui-desktop.png'),Buffer.from(desktop.result.data,'base64'));
await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await pause(300);await ev(()=>{if(!document.body.classList.contains('sidebar-collapsed'))document.querySelector('#toggleSidebar').click();document.querySelector('#qa-first').scrollIntoView({block:'center'});});await pause(250);
assert.equal(await ev(()=>document.documentElement.scrollWidth),390);
const mobile=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(os.tmpdir(),'a2ui-mobile.png'),Buffer.from(mobile.result.data,'base64'));
// Synthetic transport injection checks actual chat code path; server validation is separately tested by backend.
const originalMessage=db.prepare("SELECT id FROM messages WHERE conversation_id!=? AND role='assistant' LIMIT 1").get(foreignConv);
await ev((id,batch)=>{window.__originalFetch=window.fetch;window.fetch=async(u,o)=>{const response=await window.__originalFetch(u,o);if(String(u).startsWith('/api/teacher/chat/messages?')){const d=await response.json();for(const m of d.messages)if(m.id===id){m.a2ui=batch;m.a2uiSource='agent';}return new Response(JSON.stringify(d),{status:response.status});}return response;};},originalMessage.id,second);
// Reload history in page to simulate full persisted replay without reusing surface from older message.
await ev(()=>boot());await waitFor(()=>document.querySelector('#messages .a2ui-source'));
assert.equal(await ev(()=>document.querySelectorAll('#messages .a2ui-host').length),1);
await ev(()=>loadHistory(true,true));assert.equal(await ev(()=>document.querySelectorAll('#messages .a2ui-host').length),1);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);
assert(await ev(()=>document.querySelector('#messages .a2ui-list').textContent.includes('学习建议')));
assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,31);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

