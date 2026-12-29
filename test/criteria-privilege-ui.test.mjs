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
import * as C from '../src/criteria.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
const pause=n=>new Promise(r=>setTimeout(r,n));
test('isolated Chrome: criteria visibility and legacy frozen draft UI',{skip:!process.env.HS_CHROME_EXECUTABLE},async()=>{
const db=openDb(':memory:');
const t=A.createUser(db,{role:'teacher',username:'qa-t',displayName:'李老师',password:'qa-t-password'});
const Acls=A.createClass(db,t.id,'一班'),Bcls=A.createClass(db,t.id,'二班'),Ccls=A.createClass(db,t.id,'三班');
for(const [i,cl] of [Acls,Bcls,Ccls].entries())A.importStudents(db,t.id,cl.id,[{username:'qa-s'+i,displayName:'班级学生'+i,password:'qa-s-password'}]);
const stranger=A.createUser(db,{role:'teacher',username:'qa-other',displayName:'其他教师',password:'qa-t-password'}),foreign=A.createClass(db,stranger.id,'外部班');

const insertConv=db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)');
const insertMsg=db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
for(let j=0;j<3;j++){const id=randomUUID();insertConv.run(id,t.id,Acls.id,'旧会话'+j,new Date().toISOString());for(let i=0;i<10;i++)insertMsg.run(randomUUID(),id,i%2?'assistant':'user','一班历史 '+j+'-'+i,new Date().toISOString());}
const foreignConv=randomUUID();insertConv.run(foreignConv,stranger.id,foreign.id,'外部会话',new Date().toISOString());insertMsg.run(randomUUID(),foreignConv,'user','FOREIGN-SECRET',new Date().toISOString());
const unit='合成权限单元';
db.prepare('INSERT INTO criteria_versions(id,scope_key,version,content,created_by,created_at) VALUES(?,?,?,?,?,?)').run('public-fixture-version',unit,1,'{"public":"公开基线"}',t.id,'old');
const ownVersion=C.saveCriteria(db,{scopeKey:unit,content:{own:'本人版本'},createdBy:t.id}),foreignVersion=C.saveCriteria(db,{scopeKey:unit,content:{secret:'他人保密版本'},createdBy:stranger.id});
const publicGoal=C.createGoal(db,{unit,name:'公共目标示例',kind:'observation'}),ownGoal=C.createGoal(db,{unit,name:'本人私有目标',kind:'observation',ownerTeacherId:t.id}),foreignGoal=C.createGoal(db,{unit,name:'他人保密目标',kind:'observation',ownerTeacherId:stranger.id});
const d=createDispatcher({db,handlers:[buildHandlers()]});
function fixtureDraft(title){return d.dispatch(t,'homework_build','save_draft',{title,unit,items:Array.from({length:8},(_,i)=>({prompt:title+'题面'+i,itemType:'解答',difficulty:'基础',goalId:ownGoal.id}))},{classId:Bcls.id}).draftId;}
const lockedDraft=fixtureDraft('冻结只读草稿'),repairDraft=fixtureDraft('旧目标修复草稿');
db.prepare('UPDATE drafts SET criteria_version_id=? WHERE id=?').run(foreignVersion.id,lockedDraft);
db.prepare('UPDATE draft_items SET goal_id=? WHERE draft_id=?').run(foreignGoal.id,repairDraft);
const bridgeToken='isolated-unified-ui-test-token-do-not-use-in-production';
const token=A.createSession(db,t.id);const server=createAppServer({db,vika:{teacher:t.id,classroom:Bcls.id,classrooms:[Bcls.id,Ccls.id],classScopeMode:'synthetic-demo',token:bridgeToken,autoDraft:false}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;const p=fs.mkdtempSync(path.join(os.tmpdir(),'glass-qa-'));const c=spawn(process.env.HS_CHROME_EXECUTABLE,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+p,'--window-size=1440,900',url],{windowsHide:true,stdio:'ignore'});let ws; try{let port;for(let i=0;i<100&&!port;i++){await pause(100);try{port=fs.readFileSync(path.join(p,'DevToolsActivePort'),'utf8').split(/\s+/)[0]}catch{}}const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r));let idx=0;const pending=new Map;ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};const send=(method,params={})=>new Promise((r,j)=>{const id=++idx;pending.set(id, r);ws.send(JSON.stringify({id,method,params}));});const ev=async(f,...args)=>{const m=await send('Runtime.evaluate',{expression:'('+f.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});if(m.result?.exceptionDetails)throw Error(m.result.exceptionDetails.exception?.description);return m.result.result.value};for(let i=0;i<30;i++){if(await ev(()=>document.readyState==='complete'))break;await pause(100)};const waitFor=async f=>{for(let i=0;i<80;i++){try{if(await ev(f))return}catch{}await pause(100)}throw Error('timeout '+f)};await waitFor(()=>document.readyState==='complete'&&!document.querySelector('#loginView').hidden);await ev(t=>localStorage.setItem('hs_teacher_token',t),token);await send('Page.navigate',{url:url+'/teacher.html'});

await waitFor(()=>document.body.classList.contains('hs-authenticated')&&!document.querySelector('#sendBtn').disabled&&document.querySelectorAll('.msg').length===30);
assert.equal(await ev(()=>document.querySelectorAll('.msg').length),30);assert.equal(await ev(()=>document.querySelector('#messages').textContent.includes('FOREIGN-SECRET')),false);assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n,4);


await send('Page.navigate',{url:url+'/criteria.html?unit='+encodeURIComponent(unit)});
await waitFor(()=>document.querySelector('#body').textContent.includes('本人私有目标'));
assert(await ev(()=>{const t=document.querySelector('#body').textContent;return t.includes('公共 · 只读')&&t.includes('我的私有')&&t.includes('公开基线')&&t.includes('本人版本')&&!t.includes('他人保密目标')&&!t.includes('他人保密版本')}));
await ev(()=>{document.querySelector('#goalName').value='新增我的目标';document.querySelector('#addGoalBtn').click();});
await waitFor(()=>document.querySelector('#goalRows').textContent.includes('新增我的目标'));
assert.equal(db.prepare("SELECT owner_teacher_id FROM goals WHERE name='新增我的目标'").get().owner_teacher_id,t.id);
await send('Page.navigate',{url:url+'/compose.html?draftId='+lockedDraft});
await waitFor(()=>document.querySelector('#detailTitle').textContent.includes('冻结只读草稿')&&!document.querySelector('#draftScopeIssue').hidden);
assert(await ev(()=>document.querySelector('#draftScopeIssue').textContent.includes('另建草稿')&&document.querySelector('#editDraftTitle').disabled&&document.querySelector('#saveContentBtn').disabled&&document.querySelector('#publishBtn').disabled&&document.querySelector('#addDraftItem').disabled&&document.querySelector('#aiRevisionSection').hidden&&[...document.querySelectorAll('#detailItems input,#detailItems textarea,#detailItems select,#detailItems button')].every(n=>n.disabled)));
await ev(()=>{document.querySelector('#addDraftItem').onclick();document.querySelector('#saveContentBtn').onclick();document.querySelector('#publishBtn').onclick();});
assert.equal(db.prepare('SELECT criteria_version_id FROM drafts WHERE id=?').get(lockedDraft).criteria_version_id,foreignVersion.id);assert.equal(db.prepare('SELECT count(*) n FROM draft_items WHERE draft_id=?').get(lockedDraft).n,8);
await send('Page.navigate',{url:url+'/compose.html?draftId='+repairDraft});
await waitFor(()=>document.querySelector('#detailTitle').textContent.includes('旧目标修复草稿')&&!document.querySelector('#draftScopeIssue').hidden);
assert(await ev(old=>{const sels=[...document.querySelectorAll('#detailItems [data-draft-field="goalId"]')];return sels.length===8&&sels.every(s=>s.value===old&&s.selectedOptions[0].disabled&&!s.textContent.includes('他人保密目标')&&s.textContent.includes('本人私有目标')&&s.textContent.includes('公共目标示例'))&&!document.querySelector('#editDraftTitle').disabled&&document.querySelector('#publishBtn').disabled},foreignGoal.id));
await ev(id=>{for(const s of document.querySelectorAll('#detailItems [data-draft-field="goalId"]')){s.value=id;s.dispatchEvent(new Event('change',{bubbles:true}));}document.querySelector('#saveContentBtn').click();},ownGoal.id);
await waitFor(()=>document.querySelector('#draftScopeIssue').hidden&&!document.querySelector('#publishBtn').disabled);
assert(db.prepare('SELECT goal_id FROM draft_items WHERE draft_id=?').all(repairDraft).every(row=>row.goal_id===ownGoal.id));
assert.equal(db.prepare('SELECT criteria_version_id FROM drafts WHERE id=?').get(repairDraft).criteria_version_id,ownVersion.id);
assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
}finally{if(ws)ws.close();c.kill();server.close();db.close();}
});

