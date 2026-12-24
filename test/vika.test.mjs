import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {bridgeConfig,proposal} from '../src/vika.mjs';

test('incomplete config and non-whitelisted model operations fail closed',()=>{
  assert.equal(bridgeConfig({}),null);
  assert.throws(()=>bridgeConfig({HS_VIKA_TOKEN:'invalid'}));
  assert.equal(proposal('{"tool":"homework_assign","action":"close","params":{}}'),null);
  assert.equal(proposal('{"tool":"homework_check","action":"review_summary","params":{"classId":"other"}}'),null);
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
  assert.deepEqual(Object.keys((await req('spec')).result.manifest.actions),['message.reply']);
  assert.equal((await req('check')).ok,true);
  assert.equal((await req('start')).ok,true);
  async function turn(request,payload) {
    const msg=await call(path+'/messages',owner,{content:request});
    assert.equal(msg.routed,'queued');
    const e=await next();assert.equal(e.type,'EVENT');assert.equal(e.instance,'school');assert.equal(e.content.text,request);
    assert.equal(e.id,msg.messageId);assert.equal(e.reply_route.input.message_id,e.id);
    assert.equal((await req('pause')).ok,true);
    const args={name:'message.reply',input:{idempotency_key:'key-'+n,message_id:e.id,content:{type:'markdown',text:JSON.stringify(payload)}}};
    const a=await req('action',args);assert.equal(a.ok,true);
    assert.deepEqual((await req('action',args)).result,a.result);
    assert.equal((await req('action',{...args,input:{...args.input,content:{type:'markdown',text:'changed'}}})).ok,false);
    assert.equal((await req('action',{...args,input:{...args.input,message_id:'unbound'}})).ok,false);
    const history=await call(path+'/messages',owner);
    const m=history.messages.find(x=>x.id===a.result.message_id);
    assert.deepEqual(m.proposal,payload);
    const url=path+'/confirm/'+m.id;
    assert.equal((await call(url,stranger,{})).status,404);
    return async()=>call(url,owner,{});
  }
  const items=Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'解答',difficulty:'基础'}));
  const accept=await turn('请拟作业',{tool:'homework_build',action:'save_draft',params:{title:'Draft',items}});
  assert.equal(db.prepare('SELECT count(*) n FROM drafts').get().n,0);
  const draft=(await accept()).toolResult.draftId;
  assert.equal((await accept()).toolResult.draftId,draft);
  assert.equal((await req('start')).ok,true);
  const publish=await turn('发布指定草稿',{tool:'homework_assign',action:'publish',params:{draftId:draft}});
  assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,0);
  assert.ok((await publish()).toolResult.assignmentId);
  assert.equal((await req('start')).ok,true);
  const check=await turn('检查作业',{tool:'homework_check',action:'review_summary',params:{}});
  assert.equal((await check()).toolResult.recipientCount,1);
});
