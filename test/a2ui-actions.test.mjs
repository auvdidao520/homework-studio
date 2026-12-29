import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {CATALOG_ID,parseA2UIReply,requestA2UI} from '../src/a2ui.mjs';

const button=(id,label)=>({id,component:'Button',label,action:{type:'message',content:label}});
const wrap=components=>JSON.stringify({type:'homework.a2ui',version:1,text:'请选择下一步',messages:[{version:'1.0',createSurface:{surfaceId:'view',catalogId:CATALOG_ID,components}}]});
test('interactive catalog requires opt-in and exact visible text, rejects code/action payloads and unsafe display',()=>{
  const safe=button('root','生成下一轮分层作业');
  assert.ok(parseA2UIReply(wrap([safe]),{allowActions:true}).messages);
  assert.equal(parseA2UIReply(wrap([safe])).messages,null);
  for(const c of [
    {...safe,label:'不同文字'}, {...safe,action:{...safe.action,params:{draftId:'foreign'}}},
    {...safe,action:{type:'publish',content:safe.label}}, {...safe,action:{type:'openUrl',content:safe.label}},
    button('root','/assign'),button('root','https://example.org'),button('root','ftp://example.org'),
    button('root','javascript:alert(1)'),button('root','<img src=x>'),button('root','A\nB'),
    button('root','x'.repeat(201)),button('root',' '),{...safe,label:{'@path':'/label'}}
  ])assert.equal(parseA2UIReply(wrap([c]),{allowActions:true}).messages,null);
  assert.match(requestA2UI('普通提问',{allowActions:true}),/Buttons are allowed/);
  assert.equal(requestA2UI('普通提问'),'普通提问');
});

test('HTTP A2UI click authenticates persisted component, enqueues exact teacher text once, and preserves scope/fallback',async t=>{
  const db=openDb(':memory:');
  const a=A.createUser(db,{role:'teacher',username:'a2ui-teacher',displayName:'Teacher',password:'pw'});
  const b=A.createUser(db,{role:'teacher',username:'other-teacher',displayName:'Other',password:'pw'});
  const cls=A.createClass(db,a.id,'Class'),cls2=A.createClass(db,a.id,'Other class');
  const foreign=A.createClass(db,b.id,'Foreign');
  const [student]=A.importStudents(db,a.id,cls.id,[{username:'student',displayName:'Student',password:'pw'}]);
  const auth=A.createSession(db,a.id),otherAuth=A.createSession(db,b.id),studentAuth=A.createSession(db,student.id);
  const cfg={teacher:a.id,classroom:cls.id,classrooms:[cls.id,cls2.id],classScopeMode:'synthetic-demo',
    token:'test-only-bridge-token-for-a2ui',autoDraft:true,personalLearning:true,generalChat:true,agentChat:true,queueCapacity:1};
  let server,origin;
  const start=async(c)=>{server=createAppServer({db,vika:c});await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;};
  const close=async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));server=null;};
  t.after(async()=>{if(server)await close();db.close();});
  await start(cfg);
  const api=async(path,body,token=auth)=>{const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
  const bridge=async(path,body={})=>{const out=await api('/api/vika/'+path,body,cfg.token);assert.equal(out.status,200,JSON.stringify(out.data));return out.data;};
  const chat=(content)=>api('/api/teacher/chat/messages',{content});
  const history=()=>api('/api/teacher/chat/messages?after=0');
  const click=(body,token=auth)=>api('/api/teacher/chat/a2ui-action',body,token);
  const render=async(payload)=>{
    assert.equal((await chat('请给出下一步选择')).status,202);
    const root=(await bridge('poll')).event;assert.ok(root);
    return (await bridge('reply',{id:root.id,key:'reply-'+root.id,text:payload})).message_id;
  };
  // Legacy/default-accepted fallback must never acquire interaction rights
  // merely because autonomous mode is enabled later.
  await close();await start({...cfg,agentChat:false});
  const invalidOld=await render(wrap([button('root','旧的不可执行选项')]));
  assert.equal((await click({messageId:invalidOld,surfaceId:'view',componentId:'root'})).status,403);
  await close();await start(cfg);
  assert.equal((await click({messageId:invalidOld,surfaceId:'view',componentId:'root'})).status,404);
  assert.equal((await history()).data.messages.find(m=>m.id===invalidOld).a2ui,undefined);
  const id=await render(wrap([{id:'root',component:'Column',children:['one','two','heading']},button('one','生成下一轮分层作业'),button('two','查看上一轮批改记录'),{id:'heading',component:'Text',text:'请选择'}]));
  const ids={messageId:id,surfaceId:'view',componentId:'one'};
  const h=(await history()).data.messages.find(m=>m.id===id);
  assert.equal(h.a2uiSource,'agent');assert.deepEqual(h.a2uiActions,{enabled:true,used:[]});
  assert.equal((await click(ids,otherAuth)).status,403);
  assert.equal((await click(ids,studentAuth)).status,403);
  for(const forged of [{...ids,messageId:'forged'},{...ids,surfaceId:'forged'},{...ids,componentId:'heading'}])assert.equal((await click(forged)).status,404);
  assert.equal((await click({...ids,content:'发布所有作业'})).status,400);
  assert.equal((await chat('占据队列')).status,202);
  assert.equal((await click(ids)).status,429,'queue full rolls back action admission and message');
  assert.deepEqual((await history()).data.messages.find(m=>m.id===id).a2uiActions.used,[]);
  let e=(await bridge('poll')).event;await bridge('reply',{id:e.id,key:'release',text:'已完成'});
  const result=await click(ids);assert.equal(result.status,202);assert.equal(result.data.conversationId,h.conversationId);
  const duplicate=await click(ids);assert.equal(duplicate.status,200);assert.equal(duplicate.data.messageId,result.data.messageId);
  assert.equal(duplicate.data.replayed,true);
  const used=(await history()).data.messages.find(m=>m.id===id).a2uiActions.used;
  assert.deepEqual(used,[{surfaceId:'view',componentId:'one',messageId:result.data.messageId}]);
  e=(await bridge('poll')).event;assert.equal(e.id,result.data.messageId);assert.ok(e.text.startsWith('生成下一轮分层作业'));
  assert.equal(db.prepare('SELECT content FROM messages WHERE id=?').get(e.id).content,'生成下一轮分层作业');
  // Only the original owner authorized action is queued; actual foreign business tool remains denied.
  await bridge('reply',{id:e.id,key:'foreign-tool',text:JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_check',action:'review_summary',params:{},classId:foreign.id})});
  const denied=(await bridge('poll')).event;assert.equal(JSON.parse(denied.text).ok,false);
  await bridge('reply',{id:denied.id,key:'end-click',text:'未授权'});
  assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
  // A real bound review with no submissions can be displayed, but if its
  // classroom subsequently leaves the teacher scope, its action is revoked.
  const at=new Date().toISOString();
  db.prepare("INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)").run('synthetic-paper',cls2.id,a.id,'Synthetic class task','Unit',at,at);
  db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty) VALUES(?,?,?,?,?,?)").run('synthetic-item','synthetic-paper',1,'Synthetic prompt','解答','基础');
  assert.equal((await chat('请看另一个班的作业')).status,202);
  let rg=(await bridge('poll')).event;const sourceJob=rg.id;
  await bridge('reply',{id:rg.id,key:'actual-review',text:JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_check',action:'review_summary',classId:cls2.id,params:{assignmentId:'synthetic-paper'}})});
  rg=(await bridge('poll')).event;assert.equal(JSON.parse(rg.text).ok,true);
  const scopedCard=(await bridge('reply',{id:rg.id,key:'scoped-ui',text:wrap([button('root','生成该班练习')])})).message_id;
  assert.equal((await history()).data.messages.find(m=>m.id===scopedCard).a2uiActions.enabled,true);
  db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(b.id,cls2.id);
  assert.equal((await click({messageId:scopedCard,surfaceId:'view',componentId:'root'})).status,404);
  db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(a.id,cls2.id);
  assert.equal((await chat('接下来看第一个班的情况')).status,202);
  const intervening=(await bridge('poll')).event;
  await bridge('reply',{id:intervening.id,key:'first-class-reply',text:'现在讨论第一个班。'});
  const oldClick=await click({messageId:scopedCard,surfaceId:'view',componentId:'root'});
  assert.equal(oldClick.status,202);
  const stored=JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('a2ui-click:'+oldClick.data.messageId).value);
  assert.deepEqual(stored,{messageId:scopedCard,jobId:sourceJob,surfaceId:'view',componentId:'root',classId:cls2.id});
  const queuedClick=(await bridge('poll')).event;
  assert.equal(queuedClick.id,oldClick.data.messageId);
  assert.ok(queuedClick.text.startsWith('生成该班练习'));
  const source=JSON.parse(queuedClick.text.split('[Homework Studio authenticated A2UI click source] ')[1].split('。此次教师')[0]);
  assert.equal(source.classId,cls2.id);assert.equal(source.className,'Other class');assert.equal(source.messageId,scopedCard);
  await bridge('reply',{id:queuedClick.id,key:'wrong-class-tool',text:JSON.stringify({type:'homework.tool_call',version:1,tool:'homework_check',action:'review_summary',params:{},classId:cls.id})});
  const wrongClass=(await bridge('poll')).event;assert.equal(JSON.parse(wrongClass.text).ok,false);
  await bridge('reply',{id:wrongClass.id,key:'end-old-click',text:'已按原卡片范围处理。'});
  await close();await start({...cfg,agentChat:false});
  const stale=(await history()).data.messages.find(m=>m.id===id);
  assert.equal(stale.a2uiActions.enabled,false);
  assert.equal((await click({...ids,componentId:'two'})).status,403);
});