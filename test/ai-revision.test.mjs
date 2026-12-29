import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {setQuotas} from '../src/config.mjs';
import {createAppServer} from '../src/server.mjs';
import {bridgeConfig} from '../src/vika.mjs';
const secret='synthetic-revision-proposal-bridge-test';
async function fixture(t,enabled=true){
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
  const stranger=A.createUser(db,{role:'teacher',username:'stranger',displayName:'Stranger',password:'pw'});
  const cls=A.createClass(db,teacher.id,'Synthetic demo'),other=A.createClass(db,teacher.id,'Other class');
  A.importStudents(db,teacher.id,cls.id,[{username:'student',displayName:'PRIVATE-STUDENT-NAME',password:'pw'}]);
  C.saveCriteria(db,{scopeKey:'unit',content:{rule:'frozen'},createdBy:teacher.id});
  const goal=C.createGoal(db,{unit:'unit',name:'Goal',kind:'observation'});
  setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
  const dispatcher=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
  const draft=(classId,title)=>dispatcher.dispatch(teacher,'homework_build','save_draft',{title,unit:'unit',
    items:Array.from({length:10},(_,i)=>({prompt:title+' Q'+i,itemType:'解答',difficulty:'基础',variantKey:i<6?'base':i<8?'A':'B',goalId:goal.id,hint:'hint '+i,referenceAnswer:'reference '+i}))},{classId}).draftId;
  const id=draft(cls.id,'Synthetic'),otherDraft=draft(other.id,'Other');
  const rows=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(id);
  const cfg={teacher:teacher.id,classroom:cls.id,token:secret,autoDraft:true,revisionProposals:enabled,proposalScope:enabled?'synthetic-demo':undefined};
  const server=createAppServer({db,vika:cfg});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
  const call=async(path,token,body,method=body===undefined?'GET':'POST')=>{const r=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {http:r.status,...await r.json()};};
  const auth=(await call('/api/login','',{username:'teacher',password:'pw'})).token;
  const otherAuth=(await call('/api/login','',{username:'stranger',password:'pw'})).token;
  const stuAuth=(await call('/api/login','',{username:'student',password:'pw'})).token;
  const request=(draftId=id,body={revision:0,itemIds:[rows[0].id],intent:'Clarify selected synthetic question',consent:true})=>call('/api/teacher/drafts/'+draftId+'/revision-request',auth,body);
  const checked=()=>db.prepare('SELECT revision FROM drafts WHERE id=?').get(id).revision;
  const view=pid=>call('/api/teacher/revision-proposals/'+pid,auth);
  const reply=(event,text,key='key-'+event.id)=>call('/api/vika/reply',secret,{id:event.id,key,text:JSON.stringify(text)});
  const poll=()=>call('/api/vika/poll',secret,{});
  return {db,teacher,cls,other,id,otherDraft,rows,cfg,base,call,auth,otherAuth,stuAuth,request,checked,view,reply,poll};
}
const response=(input,changes)=>({type:'homework.revision_proposal',version:1,requestId:input.requestId,draftId:input.draftId,baseRevision:input.baseRevision,changes});
test('AI draft revision defaults off, requires explicit demo and consent, class/selection scope fail closed',async(t)=>{
  assert.throws(()=>bridgeConfig({HS_VIKA_REVISION_PROPOSALS:'1'}));
  const fx=await fixture(t,false);
  const read=await fx.call('/api/teacher/drafts/'+fx.id,fx.auth);assert.equal(read.aiRevisionEnabled,false);
  assert.equal((await fx.request()).http,403);
  assert.equal(fx.db.prepare('SELECT count(*) n FROM ai_proposal_requests').get().n,0);
});
test('real Connector 0.2 receives only selected draft content; confirmed diff atomically updates exact version', {timeout:25000},async(t)=>{
  const fx=await fixture(t);const {db,id,rows,auth}=fx;
  assert.equal((await fx.request(fx.otherDraft)).http,403);
  assert.equal((await fx.request(id,{revision:0,itemIds:[rows[0].id],intent:'test',consent:false})).http,400);
  assert.equal((await fx.request(id,{revision:0,itemIds:['unrelated'],intent:'test',consent:true})).http,400);
  const queued=await fx.request();assert.equal(queued.http,202);
  assert.equal((await fx.request()).http,409);
  const dir=await mkdtemp(join(tmpdir(),'hs-revision-')),file=join(dir,'connection.json');await writeFile(file,JSON.stringify({url:fx.base,token:secret}),{mode:0o600});
  const child=spawn(process.execPath,['scripts/vika-connector.mjs',file],{env:{PERSONAL_AGENT_CONNECTOR_CONFIG:JSON.stringify({instance:'school'})},stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  t.after(async()=>{child.kill();await rm(dir,{recursive:true,force:true});});
  const next=async()=>JSON.parse((await lines.next()).value);let n=0;
  async function req(operation,payload={}){
    child.stdin.write(JSON.stringify({protocol_version:'0.2',type:'REQUEST',id:String(++n),operation,payload})+'\n');
    const result=await next();assert.equal(result.request_id,String(n));return result;
  }
  const manifest=(await req('spec')).result.manifest;assert.deepEqual(Object.keys(manifest.actions),['message.reply']);
  assert.equal((await req('start')).ok,true);const event=await next();
  assert.equal(event.type,'EVENT');assert.equal(event.kind,'message.created');assert.equal(event.data.homework_revision_proposal,true);
  assert.equal(event.actor.id,fx.teacher.id);assert.equal(event.conversation.id,queued.conversationId);
  const input=JSON.parse(event.content.text);assert.equal(input.requestId,queued.proposalId);assert.equal(input.selected.length,1);
  assert.equal(input.selected[0].id,rows[0].id);
  for(const not of ['PRIVATE-STUDENT-NAME','Synthetic Q1','Other Q0','reference 1'])assert.ok(!event.content.text.includes(not),not);
  assert.equal((await req('pause')).ok,true);
  const payload=response(input,[{itemId:rows[0].id,prompt:'Revised question'}]);
  const args={name:'message.reply',input:{idempotency_key:'revision-response',message_id:event.id,content:{type:'markdown',text:JSON.stringify(payload)}}};
  let action;
  if(process.env.HS_OVSA_TEST_ROOT){
    const load=relative=>import(pathToFileURL(join(process.env.HS_OVSA_TEST_ROOT,relative)));
    const {normalizeEvent}=await load('src/event.mjs'),{Store}=await load('src/store.mjs'),{ActionService}=await load('src/actions/service.mjs');
    const logger={debug(){},info(){},warn(){},error(){},child(){return this;}};
    const store=new Store(':memory:',logger);
    try{
      store.initializeCognition('codex','integration-token');const normalized=normalizeEvent(event);assert.equal(normalized.chatId,queued.conversationId);
      const inbound=store.ingest(normalized).inbound;
      const routes=[],connectors={manifests:()=>[['school',manifest]],owner:()=>null,async invoke(connector,name,input){routes.push({connector,name,input});action=await req('action',{name,input});assert.equal(action.ok,true);return action.result;}};
      const service=new ActionService({config:{workspace:dir,tempDir:dir,maxReplyChars:65536,channel:'school'},store,connectors,logger,hasTurnInput:seq=>seq===inbound.seq});
      await service.call('reply_message',{message_id:event.id,decision_id:event.id,markdown:JSON.stringify(payload)},{authority:'integration-token'});
      assert.equal(routes.length,1);assert.equal(routes[0].connector,'school');args.input.idempotency_key=routes[0].input.idempotency_key;
    }finally{store.close();}
  }else action=await req('action',args);
  assert.equal(action.ok,true);assert.deepEqual((await req('action',args)).result,action.result);
  assert.equal(fx.checked(),0);
  const view=await fx.view(queued.proposalId);assert.equal(view.proposal.state,'pending');
  assert.equal(view.proposal.diff[0].changes[0].before,rows[0].prompt);
  assert.equal(view.proposal.diff[0].changes[0].after,'Revised question');
  const path='/api/teacher/revision-proposals/'+queued.proposalId;
  assert.equal((await fx.call(path,fx.otherAuth)).http,404);
  assert.equal((await fx.call(path,fx.stuAuth)).http,403);
  assert.equal((await fx.call(path+'/confirm',auth,{confirmation:'wrong'})).http,409);
  assert.equal(fx.checked(),0);
  const accepted=await fx.call(path+'/confirm',auth,{confirmation:view.proposal.confirmation});
  assert.equal(accepted.http,200);assert.equal(accepted.revision,1);assert.equal(fx.checked(),1);
  assert.equal((await fx.call(path+'/confirm',auth,{confirmation:view.proposal.confirmation})).revision,1);
  const after=db.prepare('SELECT * FROM draft_items WHERE id=?').get(rows[0].id);
  assert.equal(after.prompt,'Revised question');assert.equal(after.goal_id,rows[0].goal_id);assert.equal(after.variant_key,rows[0].variant_key);
  assert.equal(db.prepare('SELECT count(*) n FROM draft_revisions WHERE draft_id=?').get(id).n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
});
test('model cannot edit unselected rows, change tier/goal, publish, or revive discarded requests',async(t)=>{
  const fx=await fixture(t);
  for(const kind of ['unselected','tier','publish']){
    const q=await fx.request();assert.equal(q.http,202);
    const event=(await fx.poll()).event;const input=JSON.parse(event.text);
    let p=kind==='publish'?{tool:'homework_assign',action:'publish',params:{draftId:fx.id}}:
      response(input,kind==='unselected'?[{itemId:fx.rows[1].id,prompt:'unselected'}]:[{itemId:fx.rows[0].id,variantKey:'B'}]);
    assert.equal((await fx.reply(event,p)).http,200);
    assert.equal((await fx.view(q.proposalId)).proposal.state,'failed');
    assert.equal(fx.checked(),0);
    assert.equal(fx.db.prepare('SELECT count(*) n FROM assignments').get().n,0);
  }
  const q=await fx.request(),event=(await fx.poll()).event,input=JSON.parse(event.text);
  assert.equal((await fx.call('/api/teacher/revision-proposals/'+q.proposalId+'/discard',fx.auth,{})).state,'discarded');
  assert.equal((await fx.reply(event,response(input,[{itemId:fx.rows[0].id,prompt:'late'}]))).http,200);
  assert.equal(fx.checked(),0);
});
test('teacher edit after model proposal invalidates confirmation and preserves manual change',async(t)=>{
  const fx=await fixture(t);
  const q=await fx.request(),event=(await fx.poll()).event,input=JSON.parse(event.text);
  await fx.reply(event,response(input,[{itemId:fx.rows[0].id,prompt:'Model change'}]));
  const view=(await fx.view(q.proposalId)).proposal;
  const raw=await fx.call('/api/teacher/drafts/'+fx.id,fx.auth);
  const items=raw.items.map(r=>({id:r.id,prompt:r.prompt,itemType:r.item_type,difficulty:r.difficulty,variantKey:r.variant_key,goalId:r.goal_id??'',hint:r.hint,referenceAnswer:r.reference_answer,examMethod:r.exam_method??''}));
  items[0].prompt='Manual change';
  assert.equal((await fx.call('/api/teacher/drafts/'+fx.id,fx.auth,{expectedRevision:0,title:'Synthetic',items},'PUT')).http,200);
  assert.equal((await fx.view(q.proposalId)).proposal.state,'stale');
  assert.equal((await fx.call('/api/teacher/revision-proposals/'+q.proposalId+'/confirm',fx.auth,{confirmation:view.confirmation})).http,409);
  assert.equal(fx.db.prepare('SELECT prompt FROM draft_items WHERE id=?').get(fx.rows[0].id).prompt,'Manual change');
  assert.equal(fx.checked(),1);
});
test('AI revision leaves unselected rows and unchanged fields byte-identical',async(t)=>{
  const fx=await fixture(t);
  fx.db.prepare('UPDATE draft_items SET prompt=?,exam_method=NULL WHERE id=?').run('  untouched  ',fx.rows[1].id);
  fx.db.prepare('UPDATE drafts SET title=? WHERE id=?').run('  Synthetic  ',fx.id);
  const before=fx.db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(fx.id);
  const q=await fx.request(),event=(await fx.poll()).event,input=JSON.parse(event.text);
  await fx.reply(event,response(input,[{itemId:fx.rows[0].id,prompt:'Revised prompt'}]));
  const p=(await fx.view(q.proposalId)).proposal;
  assert.equal(p.state,'pending');
  assert.equal((await fx.call('/api/teacher/revision-proposals/'+p.id+'/confirm',fx.auth,{confirmation:p.confirmation})).http,200);
  before[0].prompt='Revised prompt';
  assert.deepEqual(fx.db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal,id').all(fx.id),before);
  assert.equal(fx.db.prepare('SELECT title FROM drafts WHERE id=?').get(fx.id).title,'  Synthetic  ');
});
test('queued revision expires without execution',async(t)=>{
  const fx=await fixture(t),q=await fx.request();
  const old=new Date(Date.now()-6*60*1000).toISOString();
  fx.db.prepare('UPDATE vika_jobs SET queue_expires_at=? WHERE id=?').run(Date.parse(old),q.proposalId);
  assert.equal((await fx.view(q.proposalId)).proposal.state,'expired');
  assert.equal(fx.checked(),0);
});
