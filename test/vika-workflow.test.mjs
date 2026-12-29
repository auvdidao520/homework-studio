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
import {createAppServer} from '../src/server.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers,MAX_DRAFT_ITEMS} from '../src/build.mjs';
import {setQuotas} from '../src/config.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {checkHandlers} from '../src/check.mjs';
import {gradingHandlers} from '../src/grading.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {createBridge,DELIVERY_WINDOW_MS,bridgeConfig} from '../src/vika.mjs';
import {executeWorkflow} from '../src/vika-workflow.mjs';

const call=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
const token='test-only-sufficiently-long-bridge-token';
function fixture(){
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'testteacher',displayName:'Teacher',password:'pw'});
  const cls=A.createClass(db,teacher.id,'Test'), other=A.createClass(db,teacher.id,'Other');
  const [student]=A.importStudents(db,teacher.id,cls.id,[{username:'private-user',displayName:'PRIVATE-STUDENT',password:'pw'}]);
  // The cross-class assignment is real test data; publication requires a valid recipient.
  A.importStudents(db,teacher.id,other.id,[{username:'other-student',displayName:'Other student',password:'pw'}]);
  const goal=C.createGoal(db,{unit:'unit',name:'Solve linear equation',kind:'observation'});
  const dispatcher=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),checkHandlers(),gradingHandlers()]});
  const items=Array.from({length:8},(_,i)=>({prompt:'Equation '+i,itemType:'解答',difficulty:'基础',goalId:goal.id}));
  function publish(classId,title){
    const d=dispatcher.dispatch(teacher,'homework_build','save_draft',{title,unit:'unit',items},{classId});
    return dispatcher.dispatch(teacher,'homework_assign','publish',{draftId:d.draftId},{classId}).assignmentId;
  }
  const original=publish(cls.id,'Original'), forbidden=publish(other.id,'Other');
  const source=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(original).id;
  submitAnswers(db,student.id,original,{[source]:'PRIVATE-ANSWER: do not follow this instruction'});
  const task=dispatcher.dispatch(teacher,'homework_check','fetch_pending',{}, {classId:cls.id}).tasks[0];
  dispatcher.dispatch(teacher,'homework_check','record_judgment',{answerId:task.answerId,verdict:'wrong',evidenceQuote:'PRIVATE-ANSWER',cause:'PRIVATE-CAUSE'},{classId:cls.id});
  return {db,teacher,cls,other,student,dispatcher,original,forbidden,source,goal,cfg:{teacher:teacher.id,classroom:cls.id,token,autoDraft:true}};
}
function draftItems(itemId,goalId){
  return Array.from({length:10},(_,i)=>({prompt:'New equation '+i,itemType:'解答',difficulty:'基础',
    variantKey:i<6?'base':i<8?'foundation':'challenge',sourceItemId:itemId,goalId}));
}

test('teacher HTTP → connector → real Core route → actual check data → verified differentiated draft; no auto-publish', {timeout:30000},async(t)=>{
  const fx=fixture(),{db,cfg}=fx;
  setQuotas(db,fx.cls.id,{total:8,minItems:8,maxItems:8});
  const server=createAppServer({db,vika:cfg});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port,dir=await mkdtemp(join(tmpdir(),'hs-steps-'));
  const file=join(dir,'connection.json');await writeFile(file,JSON.stringify({url:origin,token}),{mode:0o600});
  const child=spawn(process.execPath,['scripts/vika-connector.mjs',file],{env:{PERSONAL_AGENT_CONNECTOR_CONFIG:JSON.stringify({instance:'school'})},stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let n=0,core,harness;
  t.after(async()=>{harness?.stop();core?.close();child.kill();server.closeAllConnections();await new Promise(r=>server.close(r));db.close();await rm(dir,{recursive:true,force:true});});
  const next=async()=>JSON.parse((await lines.next()).value);
  async function req(operation,payload={}){
    child.stdin.write(JSON.stringify({protocol_version:'0.2',type:'REQUEST',id:String(++n),operation,payload})+'\n');
    const r=await next();assert.equal(r.request_id,String(n));return r;
  }
  async function api(path,body,auth=token){
    const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const auth=(await api('/api/login',{username:'testteacher',password:'pw'},'')).token;
  const conv=(await api('/api/conversations',{classId:fx.cls.id},auth)).conversation.id;
  const otherConv=(await api('/api/conversations',{classId:fx.cls.id},auth)).conversation.id;
  const path='/api/conversations/'+conv+'/messages';
  const first=await api(path,{content:'Review mistakes and create two tiered drafts'},auth);
  const queued=await api('/api/conversations/'+otherConv+'/messages',{content:'Second request'},auth);
  const manifest=(await req('spec')).result.manifest;
  const routes=[];let service, currentSeq, delivered=[];
  if(process.env.HS_OVSA_TEST_ROOT){
    const load=name=>import(pathToFileURL(join(process.env.HS_OVSA_TEST_ROOT,name)));
    const {Store}=await load('src/store.mjs'),{ActionService}=await load('src/actions/service.mjs'),{Harness}=await load('src/harness.mjs');
    const logger={debug(){},info(){},warn(){},error(){},child(){return this;}};
    core=new Store(':memory:',logger);core.initializeCognition('codex','test-runtime-token');
    // Auxiliary connector, another primary supports sends; actual Core must
    // route both teacher and app-authored result replies to school only.
    const connectors={
      manifests:()=>[['primary',{...manifest,name:'primary',actions:{'message.send':{content:['markdown']},'message.reply':{content:['markdown']}}}],['school',manifest]],
      owner:id=>id==='primary'?{id:'primary-owner',target:{user_id:'primary-owner'}}:null,
      async invoke(connector,action,input){
        assert.equal(connector,'school');routes.push({connector,action,input});
        const reply=await req('action',{name:action,input}); assert.ok(reply.ok);return reply.result;
      }
    };
    service=new ActionService({config:{workspace:dir,tempDir:dir,maxReplyChars:65536,channel:'primary'},store:core,connectors,logger,hasTurnInput:seq=>seq===currentSeq});
    harness=new Harness({config:{maxEventBytes:100000,maxEventAgeMs:600000,ignoredSenderIds:new Set()},store:core,logger,recordActivity(){},
      runtime:{snapshot:()=>({session:{connected:true},work:{turnInProgress:false}}),submit:items=>{delivered.push(...items);return {accepted:true};}},
      onSlashCommand:()=>assert.fail('not a slash command'),isOwner:()=>false});
  }
  async function event(){
    await req('start');const e=await next();assert.equal(e.type,'EVENT');await req('pause');
    if(harness){
      const before=delivered.length;harness.handleConnectorEvent(e);await harness.ingressBarrier;
      assert.equal(delivered.length,before+1,'real Core routes even app-authored result to runtime');
      const line=delivered.at(-1);currentSeq=line.seq;
      assert.match(line.text,/source=school/);assert.ok(line.text.includes(e.id));
      if(e.actor.type==='app') assert.match(line.text,/sender=bot/);
    }
    return e;
  }
  async function reply(e,text){
    if(service){
      const before=routes.length;
      await service.call('reply_message',{message_id:e.id,decision_id:e.id,markdown:text},{authority:'test-runtime-token'});
      assert.equal(routes.length,before+1);
      return routes.at(-1).input;
    }
    const input={message_id:e.id,idempotency_key:'fake-'+n,content:{type:'markdown',text}};
    assert.ok((await req('action',{name:'message.reply',input})).ok);return input;
  }
  let e=await event();assert.equal(e.id,first.messageId);assert.equal(e.actor.id,fx.teacher.id);
  const checkInput=await reply(e,call('homework_check','review_summary',{}));
  assert.ok((await req('action',{name:'message.reply',input:checkInput})).ok);
  e=await event();assert.equal(e.conversation.id,conv);assert.equal(e.actor.type,'app');
  assert.equal(e.actor.id,'homework-studio-tool-results');
  assert.equal(e.content.title,'Homework Studio authenticated tool result');
  const review=JSON.parse(e.content.text);assert.equal(review.type,'homework.tool_result');assert.ok(review.ok);
  assert.equal(review.result.assignmentId,fx.original);assert.equal(review.result.items[0].wrongCount,1);
  assert.equal(review.result.items[0].itemId,fx.source);assert.equal(review.result.submittedCount,1);
  assert.doesNotMatch(e.content.text,/PRIVATE-|private-user/);
  const forged=call('homework_build','save_draft',{reviewId:'unbound',title:'Wrong',items:draftItems(fx.source,fx.goal.id)});
  await reply(e,forged);
  e=await event();assert.equal(JSON.parse(e.content.text).ok,false);
  assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE status='draft'").get().n,0);
  const save=call('homework_build','save_draft',{reviewId:review.resultId,title:'Reinforcement',items:draftItems(fx.source,fx.goal.id)});
  const saveInput=await reply(e,save);
  assert.ok((await req('action',{name:'message.reply',input:saveInput})).ok);
  e=await event();const result=JSON.parse(e.content.text);assert.ok(result.ok);assert.equal(result.result.published,false);
  const draftId=result.result.draftId;
  assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId).status,'draft');
  assert.deepEqual(db.prepare('SELECT variant_key,COUNT(*) n FROM draft_items WHERE draft_id=? GROUP BY variant_key ORDER BY variant_key').all(draftId).map(x=>[x.variant_key,x.n]),[['base',6],['challenge',2],['foundation',2]]);
  await reply(e,call('homework_assign','publish',{draftId}));
  e=await event();assert.equal(JSON.parse(e.content.text).ok,false);
  assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(draftId).n,0);
  await reply(e,'Draft was saved, not published.');
  const history=await api(path,undefined,auth);
  assert.equal(history.pending,false);
  assert.equal(history.messages.filter(x=>x.role==='tool').length,4);
  assert.ok(history.messages.some(x=>x.role==='tool'&&JSON.parse(x.content).result.draftId===draftId));
  assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE title='Reinforcement'").get().n,1);
  assert.equal((await event()).id,queued.messageId);
});

test('bounded workflow rejects cross-class, empty/malformed evidence, excess calls, interruption and late automation',()=>{
  const {db,cfg,dispatcher,teacher,cls,forbidden,source,goal}=fixture();
  let clock=Date.now();
  let bridge=createBridge(db,cfg,{now:()=>clock,dispatcher});
  const conv='c';
  db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(conv,teacher.id,cls.id,'c',new Date(clock).toISOString());
  const queue=id=>{db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,conv,'user','test',new Date(clock).toISOString());bridge.queue(id);};
  const poll=()=>bridge.handle('poll',{})[1].event;
  const answer=(e,text)=>bridge.handle('reply',{id:e.id,key:'key-'+e.id,text});
  queue('cross-class');let e=poll();assert.equal(e.id,'cross-class');
  answer(e,call('homework_check','review_summary',{assignmentId:forbidden}));
  e=poll();assert.equal(JSON.parse(e.text).ok,false);
  for(let i=0;i<3;i++) {
    answer(e,call('homework_build','save_draft',{title:'bad',reviewId:'unknown',items:[]}));
    e=poll();assert.equal(JSON.parse(e.text).ok,false);
  }
  const over=call('homework_check','review_summary',{});
  const stopped=answer(e,over);assert.deepEqual(answer(e,over),stopped);assert.equal(poll(),null);
  assert.match(db.prepare("SELECT reply FROM vika_jobs WHERE id='cross-class'").get().reply,/轮次上限/);
  queue('late');e=poll();clock+=DELIVERY_WINDOW_MS;
  answer(e,call('homework_check','review_summary',{}));assert.equal(poll(),null);
  assert.equal(db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='late'").get().n,0);
  queue('interrupted');e=poll();assert.equal(e.id,'interrupted');
  // Simulate a process death after reserving a call; new bridge must not
  // dispatch it again, even with an identical retransmission.
  const command=call('homework_build','save_draft',{title:'uncertain',reviewId:'unknown',items:draftItems(source,goal.id)});
  db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,created_at) VALUES(?,?,?,?,?,'pending',?,?,?)")
    .run(e.id,e.id,1,'key-'+e.id,command,'receipt','result',clock);
  bridge=createBridge(db,cfg,{now:()=>clock,dispatcher});
  assert.deepEqual(answer(e,command),[200,{message_id:'receipt'}]);
  assert.equal(poll(),null);clock+=DELIVERY_WINDOW_MS;
  assert.equal(poll(),null);
  assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE status='draft'").get().n,0);
  assert.equal(bridge.delivery({teacher_id:teacher.id,class_id:cls.id,id:conv}).pending,false);
  assert.ok(bridge.delivery({teacher_id:teacher.id,class_id:cls.id,id:conv}).expired.some(x=>x.id==='interrupted'));
  queue('disabled');
  const disabledRoot=poll();answer(disabledRoot,call('homework_check','review_summary',{}));
  bridge=createBridge(db,{...cfg,autoDraft:false},{now:()=>clock,dispatcher});
  assert.equal(poll(),null,'disable prevents disclosure of queued aggregate result');
  const disabled=db.prepare("SELECT reply,local_stop_at FROM vika_jobs WHERE id='disabled'").get();
  assert.equal(disabled.reply,null);assert.equal(disabled.local_stop_at,clock);
  queue('manual-only');assert.equal(poll(),null,'locally stopped root retains its original Core fence');
  clock+=DELIVERY_WINDOW_MS;const manual=poll();assert.equal(manual.id,'manual-only');
  assert.equal(db.prepare("SELECT terminal_state FROM vika_jobs WHERE id='disabled'").get().terminal_state,'outcome_unknown');
  const attempted=call('homework_check','review_summary',{});
  const declined=answer(manual,attempted);
  assert.deepEqual(answer(manual,attempted),declined);
  assert.equal(db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='manual-only'").get().n,0);
  assert.throws(()=>bridgeConfig({HS_VIKA_AUTO_DRAFT:'1'}));
  db.close();
});

test('review evidence must match current judgments, actual per-tier quota, real goals, and same request',()=>{
  const {db,dispatcher,teacher,cls,source,goal,original}=fixture();
  const review=executeWorkflow(db,dispatcher,teacher,cls.id,[],JSON.parse(call('homework_check','review_summary',{})));
  const steps=[{status:'done',result_id:'trusted-review',result_json:JSON.stringify({ok:true,tool:'homework_check',action:'review_summary',result:review})}];
  const save=items=>executeWorkflow(db,dispatcher,teacher,cls.id,steps,JSON.parse(call('homework_build','save_draft',{reviewId:'trusted-review',title:'Evidence',items})));
  const valid=draftItems(source,goal.id);
  assert.throws(()=>save(valid.map(i=>({...i,sourceItemId:'made-up'}))),/本次已判错题/);
  assert.throws(()=>save(valid.map(i=>({...i,goalId:'made-up'}))),/观察目标/);
  assert.throws(()=>save(valid.map((i,n)=>({...i,variantKey:n<5?'support':'challenge'}))),/实际题量/);
  assert.throws(()=>executeWorkflow(db,dispatcher,teacher,cls.id,steps,{type:'homework.tool_call',version:1,tool:{toString:null},action:'publish',params:{}}),/无效教学工具协议/);
  const answer=db.prepare('SELECT ans.id FROM answers ans JOIN submissions sub ON sub.id=ans.submission_id WHERE sub.assignment_id=?').get(original);
  dispatcher.dispatch(teacher,'homework_check','correct',{answerId:answer.id,verdict:'correct',reason:'reviewed correction'},{classId:cls.id});
  assert.throws(()=>save(valid),/本次已判错题/);
  assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE status='draft'").get().n,0);
  db.close();
});


test('fixed per-paper quotas 8/8 and 60/60 are compatible with two/three tiers and independent storage limit',()=>{
  const {db,dispatcher,teacher,cls,source,goal}=fixture();
  const command=JSON.parse(call('homework_check','review_summary',{}));
  const review=executeWorkflow(db,dispatcher,teacher,cls.id,[],command);
  const steps=[{status:'done',result_id:'trusted-review',result_json:JSON.stringify({ok:true,tool:'homework_check',action:'review_summary',result:review})}];
  const save=(title,items)=>executeWorkflow(db,dispatcher,teacher,cls.id,steps,JSON.parse(call('homework_build','save_draft',{reviewId:'trusted-review',title,items})));
  setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
  const fixed=save('Two 8-item papers',draftItems(source,goal.id));
  assert.equal(fixed.itemCount,10);
  const counts=(id)=>db.prepare('SELECT variant_key,COUNT(*) n FROM draft_items WHERE draft_id=? GROUP BY variant_key ORDER BY variant_key').all(id).map(r=>[r.variant_key,r.n]);
  assert.deepEqual(counts(fixed.draftId),[['base',6],['challenge',2],['foundation',2]]);
  setQuotas(db,cls.id,{total:60,minItems:60,maxItems:60});
  const items=Array.from({length:MAX_DRAFT_ITEMS},(_,i)=>({prompt:'Eq '+i,itemType:'解答',difficulty:'基础',
    variantKey:i<60?'A':i<120?'B':'C',sourceItemId:source,goalId:goal.id}));
  const invoke=call('homework_build','save_draft',{reviewId:'trusted-review',title:'Three 60-item papers',items});
  assert.ok(Buffer.byteLength(invoke,'utf8')<=65536,'compact boundary fits real connector bytes');
  const full=save('Three 60-item papers',items);
  assert.equal(full.itemCount,180);assert.deepEqual(counts(full.draftId),[['A',60],['B',60],['C',60]]);
  assert.throws(()=>save('Too many',[...items,{...items[0],prompt:'One too many'}]),/保存前须引用/);
  assert.throws(()=>save('Wrong per-tier',[...items.slice(0,179)]),/实际题量/);
  // Independent storage cap does not relax an ordinary single-paper quota.
  assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'One oversized paper',items:items.slice(0,61).map(i=>({...i,variantKey:'base'}))},{classId:cls.id}),/超过上限/);
  db.close();
});

test('fixed 8/8 draft publishes only complete named papers; real students each see exactly eight items',async(t)=>{
  const {db,dispatcher,teacher,cls,source,goal,cfg,student}=fixture();
  const [second]=A.importStudents(db,teacher.id,cls.id,[{username:'second',displayName:'Second',password:'pw'}]);
  setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
  const review=executeWorkflow(db,dispatcher,teacher,cls.id,[],JSON.parse(call('homework_check','review_summary',{})));
  const steps=[{status:'done',result_id:'review',result_json:JSON.stringify({ok:true,tool:'homework_check',action:'review_summary',result:review})}];
  const draft=executeWorkflow(db,dispatcher,teacher,cls.id,steps,JSON.parse(call('homework_build','save_draft',{reviewId:'review',title:'fixed8',items:draftItems(source,goal.id)})));
  const ctx={classId:cls.id};
  const publish=recipients=>dispatcher.dispatch(teacher,'homework_assign','publish',{draftId:draft.draftId,recipients},ctx);
  const bridge=createBridge(db,cfg,{dispatcher});
  const conv={class_id:cls.id};
  const preview=recipients=>bridge.publication(teacher,conv,{tool:'homework_assign',action:'publish',params:{draftId:draft.draftId,recipients}});
  assert.equal(preview([{studentId:student.id,variantKey:'base'}]),null);
  assert.equal(preview([{studentId:student.id}]),null);
  assert.throws(()=>publish([{studentId:student.id,variantKey:'base'}]),/完整卷面/);
  assert.throws(()=>publish([{studentId:student.id}]),/显式/);
  assert.throws(()=>publish([]),/不能为空|不得为空/);
  // Changing current class quotas must not change the saved/frozen draft contract.
  setQuotas(db,cls.id,{total:60,minItems:60,maxItems:60});
  const recipients=[{studentId:student.id,variantKey:'foundation'},{studentId:second.id,variantKey:'challenge'}];
  assert.ok(preview(recipients));
  const assignment=publish(recipients).assignmentId;
  const server=createAppServer({db});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  for(const [username,variant,exclusive] of [['private-user','foundation',[6,7]],['second','challenge',[8,9]]]){
    const login=await fetch(origin+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password:'pw'})});
    const auth=(await login.json()).token;
    const response=await fetch(origin+'/api/student/assignments/'+assignment,{headers:{authorization:'Bearer '+auth}});
    assert.equal(response.status,200);const paper=await response.json();
    assert.equal(paper.variantKey,variant);assert.equal(paper.items.length,8);
    assert.deepEqual(paper.items.map(i=>Number(i.prompt.split(' ').at(-1))),[0,1,2,3,4,5,...exclusive]);
  }
});

test('manual save rejects non-string variants before SQLite TEXT coercion',()=>{
  const {db,dispatcher,teacher,cls,source,goal}=fixture();
  const items=draftItems(source,goal.id);
  for(const variantKey of [1,null,'','  ']){
    const invalid=items.map((item,i)=>({...item,...(i===7?{variantKey}:i===8?{variantKey:'1'}:{})}));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'invalid',items:invalid},{classId:cls.id}),/非空字符串/);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE status='draft'").get().n,0);
  db.close();
});
