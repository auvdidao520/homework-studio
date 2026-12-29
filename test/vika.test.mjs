import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {bridgeConfig,proposal,createBridge,DELIVERY_WINDOW_MS,DEFAULT_QUEUE_WAIT_MS} from '../src/vika.mjs';

test('incomplete config and non-whitelisted model operations fail closed',()=>{
  assert.equal(bridgeConfig({}),null);
  assert.throws(()=>bridgeConfig({HS_VIKA_TOKEN:'invalid'}));
  assert.equal(proposal('{"tool":"homework_assign","action":"close","params":{}}'),null);
  assert.equal(proposal('{"tool":"homework_check","action":"review_summary","params":{"classId":"other"}}'),null);
  assert.equal(proposal('{"tool":"homework_assign","action":"publish","params":{"draftId":"x","recipients":[]}}'),null);
});

test('teacher API → real protocol child → bound replies → review draft → explicit publication', {timeout:25000}, async(t)=>{
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
  const other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
  const classroom=A.createClass(db,teacher.id,'Test'), otherClass=A.createClass(db,teacher.id,'Separate');
  A.importStudents(db,teacher.id,classroom.id,[{username:'s',displayName:'Student',password:'pw'}]);
  const secret=randomBytes(32).toString('hex');
  const server=createAppServer({db,vika:{teacher:teacher.id,classroom:classroom.id,token:secret}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const dir=await mkdtemp(join(tmpdir(),'hs-connector-')),file=join(dir,'connection.json');
  await writeFile(file,JSON.stringify({url:origin,token:secret}),{mode:0o600});
  const child=spawn(process.execPath,['scripts/vika-connector.mjs',file],{env:{PERSONAL_AGENT_CONNECTOR_CONFIG:JSON.stringify({instance:'school'})},stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  t.after(async()=>{child.kill();server.closeAllConnections();await new Promise(r=>server.close(r));db.close();await rm(dir,{recursive:true,force:true});});
  const next=async()=>JSON.parse((await lines.next()).value);
  let n=0;
  async function req(operation,payload={}) {
    child.stdin.write(JSON.stringify({protocol_version:'0.2',type:'REQUEST',id:String(++n),operation,payload})+'\n');
    const r=await next();assert.equal(r.request_id,String(n));return r;
  }
  async function call(path,token,body) {
    const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const login=async name=>(await call('/api/login','',{username:name,password:'pw'})).token;
  const owner=await login('teacher'), stranger=await login('other');
  const conv=async id=>(await call('/api/conversations',owner,{classId:id})).conversation.id;
  const id=await conv(classroom.id), path='/api/conversations/'+id, separate=await conv(otherClass.id);
  assert.equal((await call('/api/vika/poll',owner,{})).status,401);
  assert.equal((await call('/api/conversations/'+separate+'/messages',owner,{content:'private'})).routed,'stored');
  assert.equal((await call(path+'/messages',stranger,{content:'not allowed'})).status,404);
  const manifest=(await req('spec')).result.manifest;
  assert.deepEqual(Object.keys(manifest.actions),['message.reply']);
  assert.equal((await req('check')).ok,true);
  assert.equal((await req('start')).ok,true);
  async function turn(request,payload) {
    const msg=await call(path+'/messages',owner,{content:request});
    assert.equal(msg.routed,'queued');
    const e=await next();assert.equal(e.type,'EVENT');assert.equal(e.instance,'school');assert.equal(e.content.text,request);
    assert.equal(e.id,msg.messageId);assert.equal(e.reply_route.input.message_id,e.id);
    assert.equal(e.kind,'message.created');assert.deepEqual(e.conversation,{type:'p2p',id});
    assert.deepEqual(e.actor,{type:'user',id:teacher.id});assert.deepEqual(e.message,{type:'text',id:e.id});
    assert.equal((await req('pause')).ok,true);
    const args={name:'message.reply',input:{idempotency_key:'key-'+n,message_id:e.id,content:{type:'markdown',text:JSON.stringify(payload)}}};
    let a;
    if(process.env.HS_OVSA_TEST_ROOT) {
      const load=relative=>import(pathToFileURL(join(process.env.HS_OVSA_TEST_ROOT,relative)));
      const {normalizeEvent}=await load('src/event.mjs');
      const {Store}=await load('src/store.mjs');
      const {ActionService}=await load('src/actions/service.mjs');
      const logger={debug(){},info(){},warn(){},error(){},child(){return this;}};
      const store=new Store(':memory:',logger);
      try {
        store.initializeCognition('codex','integration-token');
        const event=normalizeEvent(e);
        assert.equal(event.chatId,id);
        const inbound=store.ingest(event).inbound;
        const routes=[];
        const connectors={
          manifests:()=>[['school',manifest]],
          owner:()=>null,
          async invoke(connector,action,input) {
            routes.push({connector,action,input});
            // Actual ActionService delivery reaches the protocol process.
            a=await req('action',{name:action,input});
            assert.equal(a.ok,true);
            return a.result;
          }
        };
        const service=new ActionService({config:{workspace:dir,tempDir:dir,maxReplyChars:65536,channel:'school'},store,connectors,logger,hasTurnInput:seq=>seq===inbound.seq});
        await service.call('reply_message',{message_id:e.id,decision_id:e.id,markdown:JSON.stringify(payload)},{authority:'integration-token'});
        assert.equal(routes.length,1);
        assert.equal(routes[0].connector,'school');assert.equal(routes[0].input.message_id,e.id);
        args.input.idempotency_key=routes[0].input.idempotency_key;
      } finally {store.close();}
    } else a=await req('action',args);
    assert.equal(a.ok,true);
    assert.deepEqual((await req('action',args)).result,a.result);
    assert.equal((await req('action',{...args,input:{...args.input,content:{type:'markdown',text:'changed'}}})).ok,false);
    assert.equal((await req('action',{...args,input:{...args.input,message_id:'unbound'}})).ok,false);
    const history=await call(path+'/messages',owner);
    const m=history.messages.find(x=>x.id===a.result.message_id);
    assert.deepEqual(m.proposal,payload);
    const url=path+'/confirm/'+m.id;
    assert.equal((await call(url,stranger,{})).status,404);
    const accept=async()=>call(url,owner,{confirmation:m.publication?.confirmation});
    accept.preview=m.publication;accept.url=url;return accept;
  }
  const items=Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础'}));
  const accept=await turn('请拟作业',{tool:'homework_build',action:'save_draft',params:{title:'Draft',items}});
  assert.equal(db.prepare('SELECT count(*) n FROM drafts').get().n,0);
  const draft=(await accept()).toolResult.draftId;
  assert.equal((await accept()).toolResult.draftId,draft);
  assert.equal((await req('start')).ok,true);
  const publish=await turn('发布指定草稿',{tool:'homework_assign',action:'publish',params:{draftId:draft}});
  assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
  assert.equal(publish.preview.draftTitle,'Draft');
  assert.equal(publish.preview.className,'Test');
  assert.equal(publish.preview.recipients.length,1);
  assert.equal((await call(publish.url,owner,{})).status,409);
  A.importStudents(db,teacher.id,classroom.id,[{username:'s2',displayName:'Second',password:'pw'}]);
  assert.equal((await publish()).status,409);
  assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
  const updated=(await call(path+'/messages',owner)).messages.find(m=>m.id===publish.url.split('/').pop());
  assert.equal(updated.publication.recipients.length,2);
  assert.ok((await call(publish.url,owner,{confirmation:updated.publication.confirmation})).toolResult.assignmentId);
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_recipients').get().n,2);
  assert.equal((await req('start')).ok,true);
  const check=await turn('检查作业',{tool:'homework_check',action:'review_summary',params:{}});
  assert.equal((await check()).toolResult.recipientCount,2);
  assert.equal((await req('start')).ok,true);
  const second=await turn('另拟作业',{tool:'homework_build',action:'save_draft',params:{title:'Partial draft',items}});
  const draft2=(await second()).toolResult.draftId;
  assert.equal((await req('start')).ok,true);
  const student=db.prepare("SELECT id FROM users WHERE username='s'").get().id;
  const partial=await turn('只发布给学生一',{tool:'homework_assign',action:'publish',params:{draftId:draft2,recipients:[{studentId:student}]}});
  assert.equal(partial.preview.allClass,false);
  assert.deepEqual(partial.preview.recipients.map(r=>r.studentId),[student]);
  const result=(await partial()).toolResult;
  assert.equal(result.recipientCount,1);
  assert.deepEqual(db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id=?').all(result.assignmentId).map(r=>r.student_id),[student]);
});

test('bounded delivery keeps the original event ID, permits offline recovery and records late replies',()=>{
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'deadline',displayName:'Teacher',password:'pw'});
  const classroom=A.createClass(db,teacher.id,'Test');
  const start=Date.now();let clock=start;
  const conv={id:'conv',teacher_id:teacher.id,class_id:classroom.id};
  db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(conv.id,teacher.id,classroom.id,'test',new Date(start).toISOString());
  const cfg={teacher:teacher.id,classroom:classroom.id,token:'x'.repeat(32)};
  const bridge=createBridge(db,cfg,{now:()=>clock});
  const queue=(id)=>{db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,conv.id,'user',id,new Date(clock).toISOString());bridge.queue(id);};
  queue('request');
  assert.equal(bridge.delivery(conv).pending,true);
  clock+=60000; // offline for one minute, then recovered
  const event=bridge.handle('poll',{})[1].event;
  assert.equal(event.id,'request');
  assert.equal(bridge.handle('poll',{})[1].event,null);
  clock+=60000;
  assert.deepEqual(bridge.handle('poll',{})[1].event,event);
  clock=start+60000+DELIVERY_WINDOW_MS;
  assert.equal(bridge.handle('poll',{})[1].event,null);
  assert.equal(bridge.delivery(conv).pending,false);
  assert.equal(bridge.delivery(conv).expired[0].id,'request');
  assert.equal(bridge.handle('reply',{id:'request',key:'result',text:'Late answer'})[0],200);
  assert.deepEqual(bridge.delivery(conv).expired,[]);
  queue('offline');
  clock+=DEFAULT_QUEUE_WAIT_MS;
  assert.equal(bridge.handle('poll',{})[1].event,null);
  assert.equal(bridge.delivery(conv).expired[0].delivered,false);
  assert.equal(bridge.handle('reply',{id:'offline',key:'result',text:'Unexpected'})[0],404);
  queue('new');
  assert.equal(bridge.handle('poll',{})[1].event.id,'new');
  db.close();
});
