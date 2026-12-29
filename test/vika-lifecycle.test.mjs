import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openDb,migrate,MIGRATIONS} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {checkHandlers} from '../src/check.mjs';
import {createAppServer} from '../src/server.mjs';
import {createBridge,bridgeConfig,DELIVERY_WINDOW_MS,DEFAULT_QUEUE_WAIT_MS,DEFAULT_QUEUE_CAPACITY} from '../src/vika.mjs';
import {proposal} from '../src/vika.mjs';
import {createRevisionRequest,discardRevisionProposal} from '../src/ai-proposals.mjs';

const token='synthetic-vika-lifecycle-test-only-12345';
const tool=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
const stamp=ms=>new Date(ms).toISOString();
const minute=60000;
function fixture(){
 const db=openDb(':memory:');
 const owner=A.createUser(db,{role:'teacher',username:'queue-owner',displayName:'Synthetic',password:'pw'});
 const outside=A.createUser(db,{role:'teacher',username:'queue-outside',displayName:'Other synthetic',password:'pw'});
 const classes=['一班','二班','三班'].map(name=>A.createClass(db,owner.id,name));
 const [a,b,c]=classes;
 const dispatch=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),checkHandlers()]});
 const assignments={};
 for(const cls of classes){
   A.importStudents(db,owner.id,cls.id,[{username:'s-'+cls.id,displayName:'Synthetic student',password:'pw'}]);
   const draft=dispatch.dispatch(owner,'homework_build','save_draft',{title:'Synthetic history '+cls.name,unit:'Synthetic unit',items:Array.from({length:8},(_,i)=>({prompt:'Q'+cls.id+i,itemType:'解答',difficulty:'基础'}))},{classId:cls.id});
   assignments[cls.id]=dispatch.dispatch(owner,'homework_assign','publish',{draftId:draft.draftId},{classId:cls.id}).assignmentId;
 }
 return {db,owner,outside,a,b,c,classes,assignments,dispatcher:dispatch,cfg:{teacher:owner.id,classroom:a.id,classrooms:classes.map(x=>x.id),classScopeMode:'synthetic-demo',token,autoDraft:true}};
}
function timeline(f,{at=Date.now(),cfg=f.cfg}={}){
 const {db,owner}=f;let clock=at,bridge=createBridge(db,cfg,{now:()=>clock,dispatcher:f.dispatcher});
 const conv=cls=>({id:'conv-'+cls.id,teacher_id:owner.id,class_id:cls.id});
 function enqueue(id,cls=f.a){
   const c=conv(cls);
   db.exec('BEGIN IMMEDIATE');
   try{
     db.prepare('INSERT OR IGNORE INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run(c.id,c.teacher_id,c.class_id,'Synthetic',stamp(clock));
     db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,c.id,'user','Synthetic '+id,stamp(clock));
     bridge.queue(id);db.exec('COMMIT');
   }catch(error){db.exec('ROLLBACK');throw error;}
 }
 return {requestRevision:(draft,item)=>createRevisionRequest(db,bridge,owner,f.a.id,draft,{revision:0,itemIds:[item],intent:'synthetic selected revision',consent:true}),enqueue,poll:()=>bridge.handle('poll',{})[1].event,reply:(event,text,key='key-'+event.id)=>bridge.handle('reply',{id:event.id,key,text}),
   row:id=>db.prepare('SELECT * FROM vika_jobs WHERE id=?').get(id),
   delivery:cls=>bridge.delivery(conv(cls)),set:v=>{clock=v;},advance:ms=>{clock+=ms;},now:()=>clock,
   restart:(override=cfg)=>{bridge=createBridge(db,override,{now:()=>clock,dispatcher:f.dispatcher});},conv};
}

test('A occupies global Core fence; B waits 4m50s yet gets full 5m execution, stable event at and no late tools',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f),start=q.now();
 q.enqueue('A',f.a);q.enqueue('B',f.b);
 const firstA=q.poll();assert.equal(firstA.id,'A');assert.equal(firstA.at,start);
 assert.equal(q.poll(),null);
 q.advance(4*minute+50000);
 const retryA=q.poll();
 assert.deepEqual(retryA,firstA,'root retry keeps same ID and timestamp');
 assert.equal(q.row('B').first_delivered_at,null);
 assert.equal(q.delivery(f.b).jobs[0].state,'queued');
 assert.equal(q.reply(retryA,'A finished')[0],200);
 const firstB=q.poll();assert.equal(firstB.id,'B');assert.equal(firstB.at,q.now());
 const firstBAt=q.now();
 assert.equal(q.row('B').first_delivered_at,firstBAt);
 assert.equal(Date.parse(f.db.prepare("SELECT created_at FROM messages WHERE id='B'").get().created_at),start,'original creation stays untouched');
 assert.equal(q.row('B').queue_expires_at,start+DEFAULT_QUEUE_WAIT_MS);
 q.advance(4*minute+50000);
 const retryB=q.poll();assert.deepEqual(retryB,firstB);
 assert.equal(q.row('B').first_delivered_at,firstBAt);
 const result=q.reply(retryB,tool('homework_check','review_summary',{assignmentId:f.assignments[f.b.id]}));
 assert.equal(result[0],200);
 const step=q.poll();assert.ok(step.toolResult);assert.equal(JSON.parse(step.text).ok,true);
 assert.equal(JSON.parse(step.text).result.assignmentId,f.assignments[f.b.id]);
 assert.equal(step.at,q.now(),'continuation uses actual result creation');
 assert.equal(q.row('B').first_delivered_at,firstBAt);
 q.set(firstBAt+DELIVERY_WINDOW_MS);
 assert.equal(q.poll(),null);
 assert.equal(q.delivery(f.b).jobs[0].state,'outcome_unknown');
 assert.equal(q.row('B').terminal_at,firstBAt+DELIVERY_WINDOW_MS);
 const count=f.db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='B'").get().n;
 const denied=q.reply(step,tool('homework_build','save_draft',{items:[],title:'Must not execute'}));
 assert.equal(denied[0],200);
 assert.equal(f.db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='B'").get().n,count);
 assert.match(q.row('B').reply,/超时.*未执行/);
 assert.equal(q.row('B').terminal_state,'outcome_unknown');
 assert.deepEqual(q.reply(step,tool('homework_build','save_draft',{items:[],title:'Must not execute'})),denied);
});

test('untouched queue expiry is never_started, GET is read-only, terminal state survives restart/config and clock rewind',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f),start=q.now();
 q.enqueue('offline');
 q.set(start+DEFAULT_QUEUE_WAIT_MS-1);assert.equal(q.delivery(f.a).jobs[0].state,'queued');
 q.set(start+DEFAULT_QUEUE_WAIT_MS);assert.equal(q.delivery(f.a).jobs[0].state,'never_started');assert.equal(q.delivery(f.a).pending,false);
 assert.equal(q.row('offline').terminal_state,null,'read-only status does not write');
 assert.equal(q.poll(),null);
 assert.equal(q.row('offline').terminal_state,'never_started');
 assert.equal(q.row('offline').first_delivered_at,null);
 assert.equal(q.row('offline').terminal_at,start+DEFAULT_QUEUE_WAIT_MS);
 q.set(start+minute);q.restart({...f.cfg,queueWaitMs:60*minute});
 assert.equal(q.poll(),null);assert.equal(q.delivery(f.a).jobs[0].state,'never_started');
 assert.equal(q.reply({id:'offline'},'forged')[0],404);
});

test('persisted execution timeout preserves late plain reply and replay, rejects late legacy proposal; restart never refreshes expiry',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f),start=q.now();
 q.enqueue('plain');const e=q.poll();q.advance(DELIVERY_WINDOW_MS);
 assert.equal(q.delivery(f.a).jobs[0].state,'outcome_unknown');assert.equal(q.row('plain').terminal_state,null);
 q.restart();assert.equal(q.poll(),null);
 const oldTerminal=q.row('plain').terminal_at;
 q.set(start+1000);q.restart();assert.equal(q.poll(),null);
 const receipt=q.reply(e,'Late synthetic reply','late-key');
 assert.equal(receipt[0],200);assert.match(q.row('plain').reply,/迟到回复.*结果未知.*不证明执行成功/s);
 assert.equal(q.row('plain').reply_input,'Late synthetic reply');
 assert.deepEqual(q.reply(e,'Late synthetic reply','late-key'),receipt);
 assert.equal(q.reply(e,'Different payload','late-key')[0],409);
 assert.equal(q.row('plain').terminal_state,'outcome_unknown');assert.equal(q.row('plain').terminal_at,oldTerminal);
 q.enqueue('legacy-proposal');const proposalEvent=q.poll();q.advance(DELIVERY_WINDOW_MS);
 const forged=JSON.stringify({tool:'homework_build',action:'save_draft',params:{title:'No late mutation',items:[{prompt:'x',itemType:'解答',difficulty:'基础'}]}});
 assert.ok(proposal(forged));
 const response=q.reply(proposalEvent,forged);
 assert.equal(response[0],200);assert.equal(proposal(q.row('legacy-proposal').reply),null);
 assert.match(q.row('legacy-proposal').reply,/未执行.*操作提案/);
 assert.equal(f.db.prepare("SELECT count(*) n FROM drafts WHERE title='No late mutation'").get().n,0);
});

test('durable pending reservation survives crash, auto disable, replay and lease expiry; only root deadline releases',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f),start=q.now();
 q.enqueue('crashed',f.a);const root=q.poll();q.enqueue('waiting',f.b);
 const call=tool('homework_build','save_draft',{title:'Unknown outcome',items:[]}),key='reserved';
 f.db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,created_at) VALUES(?,?,?,?,?,'pending',?,?,?)")
   .run(root.id,root.id,1,key,call,'durable-receipt','durable-result',start);
 q.restart({...f.cfg,autoDraft:false});
 q.advance(DELIVERY_WINDOW_MS-1);
 assert.equal(q.poll(),null,'auto disable cannot release crashed effect fence');
 assert.deepEqual(q.reply(root,call,key),[200,{message_id:'durable-receipt'}]);
 assert.equal(q.reply(root,'changed',key)[0],409);
 assert.equal(q.row('crashed').reply,null);
 q.advance(1);
 assert.equal(q.poll().id,'waiting');
 assert.equal(q.row('crashed').terminal_state,'outcome_unknown');
 assert.equal(f.db.prepare("SELECT status FROM vika_tool_steps WHERE job_id='crashed'").get().status,'pending');
 assert.equal(f.db.prepare("SELECT count(*) n FROM drafts WHERE title='Unknown outcome'").get().n,0);
});

test('revoked delivered root holds global fence; unclaimed revoked root permanently expires; regrant cannot revive either',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f);
 q.enqueue('revoked-delivered',f.a);const a=q.poll();
 q.enqueue('revoked-waiting',f.c);q.enqueue('still-owned',f.b);
 f.db.prepare('UPDATE classes SET teacher_id=? WHERE id IN (?,?)').run(f.outside.id,f.a.id,f.c.id);
 q.advance(minute);assert.equal(q.poll(),null,'still-owned class cannot bypass leased revoked root');
 assert.equal(q.reply(a,'forbidden after revoke')[0],404);
 assert.equal(q.row('revoked-waiting').terminal_state,'never_started');
 f.db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(f.owner.id,f.c.id);
 q.advance(DELIVERY_WINDOW_MS-minute);
 assert.equal(q.poll().id,'still-owned');
 assert.equal(q.row('revoked-delivered').terminal_state,'outcome_unknown');
 f.db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(f.owner.id,f.a.id);
 assert.equal(q.poll(),null);
 assert.equal(q.row('revoked-waiting').terminal_state,'never_started');
 assert.equal(q.row('revoked-delivered').terminal_state,'outcome_unknown');
});

test('migration14 retains original 5 minute old deadlines, preserves completed legacy records and never resurrects expired roots',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
 for(const m of MIGRATIONS.filter(m=>m.version<=13)){db.exec(m.sql);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version,m.name,'old');}
 const teacher=A.createUser(db,{role:'teacher',username:'migration-owner',displayName:'Synthetic',password:'pw'});
 const cls=A.createClass(db,teacher.id,'Migration class'),now=Date.now();
 db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run('oldconv',teacher.id,cls.id,'Old',stamp(now));
 const ins=db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)');
 const job=db.prepare('INSERT INTO vika_jobs(id,lease_until) VALUES(?,?)');
 for(const [id,age,leased] of [['old-active',4*minute,true],['old-queued',4*minute,false],['old-waiting-later',3*minute,false],['old-expired-active',6*minute,true],['old-expired-waiting',6*minute,false],['old-finished',6*minute,true],['old-step-only',6*minute,false]]){
   ins.run(id,'oldconv','user',id,stamp(now-age));job.run(id,leased?now+minute:0);
 }
 ins.run('old-reply','oldconv','assistant','Original reply',stamp(now-5*minute));
 db.prepare("UPDATE vika_jobs SET reply_id='old-reply',reply='Original reply',delivery_key='old-key',reply_event_id='old-finished',reply_input='Original reply' WHERE id='old-finished'").run();
 db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,created_at) VALUES(?,?,?,?,?,'pending',?,?,?)").run('old-step-only','old-step-only',1,'old-k','{}','old-r','old-result',now-6*minute);
 const snapshot=db.prepare("SELECT id,lease_until,reply_id,reply,delivery_key,applied,reply_event_id,reply_input FROM vika_jobs WHERE id='old-finished'").get();
 migrate(db);migrate(db);
 const row=id=>db.prepare('SELECT * FROM vika_jobs WHERE id=?').get(id);
 assert.equal(row('old-finished').local_stop_at,null);assert.equal(row('old-active').local_stop_at,null);
 assert.deepEqual(db.prepare("SELECT id,lease_until,reply_id,reply,delivery_key,applied,reply_event_id,reply_input FROM vika_jobs WHERE id='old-finished'").get(),snapshot);
 assert.equal(row('old-finished').first_delivered_at,null);assert.equal(row('old-finished').queue_expires_at,null);assert.equal(row('old-finished').terminal_state,null);assert.equal(row('old-finished').legacy_deadline_at,null);
 assert.ok(row('old-active').first_delivered_at<=now-4*minute&&row('old-active').first_delivered_at>=now-4*minute-1);
 assert.ok(row('old-queued').queue_expires_at<=now+minute&&row('old-queued').queue_expires_at>=now+minute-1);
 assert.equal(row('old-expired-active').terminal_state,'outcome_unknown');
 assert.equal(row('old-expired-waiting').terminal_state,'never_started');
 assert.equal(row('old-step-only').terminal_state,'outcome_unknown');
 const cfg={teacher:teacher.id,classroom:cls.id,token};
 let clock=now+minute+1;
 let bridge=createBridge(db,cfg,{now:()=>clock});
 const remaining=bridge.handle('poll',{})[1].event;
 assert.equal(remaining.id,'old-waiting-later');assert.equal(remaining.at,clock);
 assert.equal(row('old-waiting-later').first_delivered_at,clock);
 assert.ok(row('old-waiting-later').legacy_deadline_at<=now+2*minute);
 clock=now+2*minute;
 assert.equal(bridge.handle('poll',{})[1].event,null);
 assert.equal(row('old-active').terminal_state,'outcome_unknown');assert.equal(row('old-queued').terminal_state,'never_started');
 assert.equal(row('old-waiting-later').terminal_state,'outcome_unknown','old waited task consumes only remaining legacy budget, not a new five minutes');
 bridge=createBridge(db,{...cfg,queueWaitMs:60*minute},{now:()=>now});
 assert.equal(bridge.handle('poll',{})[1].event,null,'terminal no revival after restart and clock rewind');
 assert.deepEqual(bridge.handle('reply',{id:'old-finished',key:'old-key',text:'Original reply'}),[200,{message_id:'old-reply'}]);
});

test('capacity rejection is HTTP429 and atomically rolls back unified canonical, legacy message and revision proposal',async(t)=>{
 const f=fixture();const {db,owner,a,b,c}=f;
 const draft=f.dispatcher.dispatch(owner,'homework_build','save_draft',{title:'Synthetic revision candidate',unit:'Synthetic unit',items:Array.from({length:8},(_,i)=>({prompt:'Revision Q'+i,itemType:'解答',difficulty:'基础'}))},{classId:c.id}).draftId;
 const item=db.prepare('SELECT id FROM draft_items WHERE draft_id=? ORDER BY ordinal').get(draft).id;
 const server=createAppServer({db,vika:{...f.cfg,queueCapacity:1,revisionProposals:true,proposalScope:'synthetic-demo'}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
 const origin='http://127.0.0.1:'+server.address().port;
 const api=async(path,body,auth='')=>{
   const response=await fetch(origin+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify(body)});
   return {status:response.status,data:await response.json()};
 };
 const auth=(await api('/api/login',{username:'queue-owner',password:'pw'})).data.token;
 const counts=()=>['conversations','messages','vika_jobs','ai_proposal_requests'].map(name=>db.prepare('SELECT count(*) n FROM '+name).get().n);
 const sends=await Promise.all([api('/api/teacher/chat/messages',{classId:a.id,content:'Synthetic request A'},auth),api('/api/teacher/chat/messages',{classId:b.id,content:'Synthetic request B'},auth)]);
 assert.deepEqual(sends.map(x=>x.status).sort(),[202,429]);assert.equal(sends.find(x=>x.status===429).data.code,'queue_full');
 assert.deepEqual(counts(),[1,1,1,0],'rejecting unified request does not create an empty conversation');
 const accepted=sends.find(x=>x.status===202).data,otherId=accepted.classId===a.id?b.id:a.id;
 const legacy=await api('/api/conversations',{classId:otherId},auth);
 const baseline=counts();
 const legacyFull=await api('/api/conversations/'+legacy.data.conversation.id+'/messages',{content:'Synthetic legacy request'},auth);
 assert.equal(legacyFull.status,429);assert.deepEqual(counts(),baseline);
 const revisionFull=await api('/api/teacher/drafts/'+draft+'/revision-request',{revision:0,itemIds:[item],intent:'Clarify selected synthetic question',consent:true},auth);
 assert.equal(revisionFull.status,429);assert.deepEqual(counts(),baseline);
 const poll=await api('/api/vika/poll',{},token);assert.equal(poll.data.event.id,accepted.messageId);
 assert.equal((await api('/api/vika/reply',{id:accepted.messageId,key:'done',text:'Synthetic answer'},token)).status,200);
 assert.equal((await api('/api/teacher/chat/messages',{classId:otherId,content:'Synthetic now admitted'},auth)).status,202);
});

test('strict bounded queue settings, default configuration and direct injected invalid values',()=>{
 const env={HS_VIKA_TOKEN:token,HS_VIKA_TEACHER:'t',HS_VIKA_CLASS:'c'};
 const defaultCfg=bridgeConfig(env);assert.equal(defaultCfg.queueWaitMs,DEFAULT_QUEUE_WAIT_MS);assert.equal(defaultCfg.queueCapacity,DEFAULT_QUEUE_CAPACITY);
 assert.equal(bridgeConfig({...env,HS_VIKA_QUEUE_WAIT_MINUTES:'5',HS_VIKA_QUEUE_CAPACITY:'200'}).queueWaitMs,5*minute);
 for(const invalid of [{HS_VIKA_QUEUE_WAIT_MINUTES:'4'},{HS_VIKA_QUEUE_WAIT_MINUTES:'61'},{HS_VIKA_QUEUE_CAPACITY:'0'},{HS_VIKA_QUEUE_CAPACITY:'201'},{HS_VIKA_QUEUE_CAPACITY:'3.5'},{HS_VIKA_QUEUE_CAPACITY:' 3'},{HS_VIKA_QUEUE_WAIT_MINUTES:'Infinity'}])assert.throws(()=>bridgeConfig({...env,...invalid}));
 assert.throws(()=>bridgeConfig({HS_VIKA_QUEUE_CAPACITY:'2'}));
 const f=fixture();try{assert.throws(()=>createBridge(f.db,{...f.cfg,queueCapacity:0}));}finally{f.db.close();}
});

test('explicit allowlist changes across restart retain delivered fence; full disable is suspended until original deadline',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f);
 q.enqueue('old-active',f.a);const old=q.poll();
 q.enqueue('removed-waiting',f.c);q.enqueue('remaining',f.b);
 const when=q.now();
 const disabled=createBridge(f.db,null,{now:()=>when});
 assert.equal(disabled.delivery(q.conv(f.a)).jobs[0].state,'scope_unavailable_delivered');
 assert.equal(disabled.delivery(q.conv(f.c)).jobs[0].state,'scope_unavailable_queued');
 assert.equal(q.row('removed-waiting').terminal_state,null,'temporary disable is not a terminal outcome');
 f.db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(f.outside.id,f.a.id);
 const reduced={...f.cfg,classroom:f.b.id,classrooms:[f.b.id]};
 q.restart(reduced);
 q.advance(minute);
 assert.equal(q.poll(),null,'removed previously delivered root still fences restarted connector');
 assert.equal(q.reply(old,'not authorized')[0],404);
 assert.equal(q.row('removed-waiting').terminal_state,'never_started');
 q.set(when+DELIVERY_WINDOW_MS);
 assert.equal(q.poll().id,'remaining');
 assert.equal(q.row('old-active').terminal_state,'outcome_unknown');
 f.db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(f.owner.id,f.a.id);
 q.restart(f.cfg);
 assert.equal(q.poll(),null,'previous completed timeout or never-started roots cannot revive after re-add');
});

test('switching configured owner preserves single-Core fence and never exposes old owner event content',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f),start=q.now();
 q.enqueue('old-owner-active',f.a);const prior=q.poll();q.enqueue('old-owner-waiting',f.b);
 const nextClass=A.createClass(f.db,f.outside.id,'Next owner class');
 let now=start+minute;
 const nextCfg={teacher:f.outside.id,classroom:nextClass.id,token,autoDraft:false};
 const bridge=createBridge(f.db,nextCfg,{now:()=>now});
 f.db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run('new-owner-conv',f.outside.id,nextClass.id,'New',stamp(now));
 f.db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run('new-owner-root','new-owner-conv','user','New owner request',stamp(now));
 bridge.queue('new-owner-root');
 assert.deepEqual(bridge.handle('poll',{}),[200,{event:null}]);
 assert.equal(bridge.handle('reply',{id:prior.id,key:'old-owner',text:'No access'})[0],404);
 assert.equal(q.row('old-owner-waiting').terminal_state,'never_started');
 assert.equal(q.row('old-owner-active').reply_id,null);
 now=start+DELIVERY_WINDOW_MS;
 const event=bridge.handle('poll',{})[1].event;
 assert.equal(event.id,'new-owner-root');assert.equal(event.teacherId,f.outside.id);assert.equal(event.text,'New owner request');
 assert.equal(q.row('old-owner-active').terminal_state,'outcome_unknown');
 assert.equal(q.row('old-owner-active').reply_id,null);
});

test('revision proposal uses queue/first-delivery clock; late revision and A2UI never become executable or surfaces',async(t)=>{
 const f=fixture(),{db,owner,a}=f;
 const draft=f.dispatcher.dispatch(owner,'homework_build','save_draft',{title:'Lifecycle revision',unit:'Synthetic unit',items:Array.from({length:8},(_,i)=>({prompt:'Lifecycle Q'+i,itemType:'解答',difficulty:'基础'}))},{classId:a.id}).draftId;
 const selected=db.prepare('SELECT id FROM draft_items WHERE draft_id=? ORDER BY ordinal').get(draft).id;
 const server=createAppServer({db,vika:{...f.cfg,revisionProposals:true,proposalScope:'synthetic-demo'}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
 const origin='http://127.0.0.1:'+server.address().port;
 const api=async(path,body,auth='')=>{
   const response=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:response.status,data:await response.json()};
 };
 const auth=(await api('/api/login',{username:'queue-owner',password:'pw'})).data.token;
 const requestPath='/api/teacher/drafts/'+draft+'/revision-request',request={revision:0,itemIds:[selected],intent:'Synthetic revision',consent:true};
 const queued=await api(requestPath,request,auth);assert.equal(queued.status,202);
 const job=queued.data.proposalId,old=stamp(Date.now()-6*minute),view='/api/teacher/revision-proposals/'+job;
 db.prepare('UPDATE ai_proposal_requests SET created_at=? WHERE job_id=?').run(old,job);
 db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(old,job);
 assert.equal((await api(view,undefined,auth)).data.proposal.state,'queued');
 assert.equal((await api(requestPath,request,auth)).status,409,'still pending even after original creation+5m');
 const e=(await api('/api/vika/poll',{},token)).data.event;
 assert.equal(e.id,job);assert.ok(e.at>Date.parse(old)+DELIVERY_WINDOW_MS);
 db.prepare('UPDATE vika_jobs SET first_delivered_at=? WHERE id=?').run(Date.now()-6*minute,job);
 assert.equal((await api(view,undefined,auth)).data.proposal.state,'expired');
 assert.equal(db.prepare('SELECT terminal_state FROM vika_jobs WHERE id=?').get(job).terminal_state,null,'proposal view is read-only');
 const input=JSON.parse(e.text),revision=JSON.stringify({type:'homework.revision_proposal',version:1,requestId:input.requestId,draftId:input.draftId,baseRevision:input.baseRevision,changes:[{itemId:selected,prompt:'Late changed question'}]});
 const reply=await api('/api/vika/reply',{id:e.id,key:'late-revision',text:revision},token);
 assert.equal(reply.status,200);
 assert.equal((await api(view,undefined,auth)).data.proposal.state,'failed');
 assert.equal(db.prepare('SELECT revision FROM drafts WHERE id=?').get(draft).revision,0);
 assert.equal(db.prepare('SELECT prompt FROM draft_items WHERE id=?').get(selected).prompt,'Lifecycle Q0');
 const root=await api('/api/teacher/chat/messages',{classId:a.id,content:'Synthetic A2UI display'},auth);
 assert.equal(root.status,202);
 const uiEvent=(await api('/api/vika/poll',{},token)).data.event;
 assert.equal(uiEvent.id,root.data.messageId);
 db.prepare('UPDATE vika_jobs SET first_delivered_at=? WHERE id=?').run(Date.now()-6*minute,uiEvent.id);
 const text=JSON.stringify({type:'homework.a2ui',version:1,text:'Late fallback only',messages:[{version:'1.0',createSurface:{surfaceId:'view',catalogId:'https://homework-studio.local/a2ui/v1/catalog',components:[{id:'root',component:'Column',children:['heading']},{id:'heading',component:'Text',text:'Must not display surface',variant:'h3'}]}}]});
 const uiReply=await api('/api/vika/reply',{id:uiEvent.id,key:'late-a2ui',text},token);
 assert.equal(uiReply.status,200);
 const history=await api('/api/teacher/chat/messages?after=0',undefined,auth);
 const m=history.data.messages.find(x=>x.id===uiReply.data.message_id);
 assert.match(m.content,/迟到回复.*Late fallback only/s);
 assert.equal(m.a2ui,undefined);assert.equal(m.proposal,null);
 assert.equal(db.prepare('SELECT terminal_state FROM vika_jobs WHERE id=?').get(uiEvent.id).terminal_state,'outcome_unknown');
});

function revisionFixture(f){
 const draft=f.dispatcher.dispatch(f.owner,'homework_build','save_draft',{title:'Unpublished synthetic cancellation',unit:'Synthetic unit',items:Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'简答',difficulty:'基础'}))},{classId:f.a.id}).draftId;
 const item=f.db.prepare('SELECT id FROM draft_items WHERE draft_id=? ORDER BY ordinal').get(draft).id;
 return {draft,item};
}
test('teacher discard after delivery retains fence; safe actual reply releases it; queued discard never executes',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const cfg={...f.cfg,revisionProposals:true,proposalScope:'synthetic-demo'},q=timeline(f,{cfg});
 const {draft,item}=revisionFixture(f);
 const a=q.requestRevision(draft,item).proposalId;const event=q.poll();assert.equal(event.id,a);
 q.enqueue('B',f.b);
 discardRevisionProposal(f.db,f.owner,a);discardRevisionProposal(f.db,f.owner,a);
 assert.ok(q.row(a).local_stop_at!==null);assert.equal(q.row(a).reply,null);
 q.restart(cfg);q.advance(minute);assert.equal(q.poll(),null);
 const raw='never display discarded private model content';
 const response=q.reply(event,raw);assert.equal(response[0],200);assert.deepEqual(q.reply(event,raw),response);
 assert.notEqual(q.row(a).reply,raw);assert.equal(q.poll().id,'B');
 assert.equal(f.db.prepare('SELECT state FROM ai_proposal_requests WHERE job_id=?').get(a).state,'discarded');
 assert.equal(f.db.prepare('SELECT revision FROM drafts WHERE id=?').get(draft).revision,0);
 q.reply({id:'B'},'done');
 const c=q.requestRevision(draft,item).proposalId;
 discardRevisionProposal(f.db,f.owner,c);q.enqueue('D',f.b);
 assert.equal(q.row(c).terminal_state,'never_started');assert.equal(q.poll().id,'D');
});
test('delivered revision disabled keeps fence through original deadline and cannot re-enable',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const cfg={...f.cfg,revisionProposals:true,proposalScope:'synthetic-demo'},q=timeline(f,{cfg});
 const {draft,item}=revisionFixture(f);
 const a=q.requestRevision(draft,item).proposalId;const event=q.poll();assert.equal(event.id,a);
 q.enqueue('B',f.b);q.restart({...cfg,revisionProposals:false});q.advance(minute);
 assert.equal(q.poll(),null);assert.notEqual(q.row(a).local_stop_at,null);
 assert.equal(q.row(a).reply,null);q.restart(cfg);assert.equal(q.poll(),null);
 q.set(event.at+DELIVERY_WINDOW_MS);assert.equal(q.poll().id,'B');
 assert.equal(q.row(a).terminal_state,'outcome_unknown');
 assert.equal(q.reply(event,'old proposal body')[0],200);
 assert.equal(f.db.prepare('SELECT state FROM ai_proposal_requests WHERE job_id=?').get(a).state,'failed');
});
test('delivered continuation disabled keeps root fenced; no redispatch; original valid reply safely closes',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const q=timeline(f);q.enqueue('A',f.a);const event=q.poll();
 assert.equal(q.reply(event,tool('homework_check','review_summary',{assignmentId:f.assignments[f.a.id]}))[0],200);
 const step=q.poll();assert.equal(step.toolResult,true);
 q.enqueue('B',f.b);q.restart({...f.cfg,autoDraft:false});q.advance(minute);
 assert.equal(q.poll(),null);assert.equal(q.row('A').reply,null);assert.notEqual(q.row('A').local_stop_at,null);
 q.restart(f.cfg);assert.equal(q.poll(),null);
 const next=tool('homework_check','review_summary',{assignmentId:f.assignments[f.a.id]});
 const accepted=q.reply(step,next);assert.equal(accepted[0],200);assert.deepEqual(q.reply(step,next),accepted);
 assert.equal(f.db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='A'").get().n,1);
 assert.equal(q.poll().id,'B');
});

test('delivered revision becomes stale; stopped root without reply fences until its unchanged deadline',t=>{
 const f=fixture();t.after(()=>f.db.close());
 const cfg={...f.cfg,revisionProposals:true,proposalScope:'synthetic-demo'},q=timeline(f,{cfg});
 const {draft,item}=revisionFixture(f);
 const a=q.requestRevision(draft,item).proposalId;const event=q.poll();
 f.db.prepare('UPDATE drafts SET revision=revision+1 WHERE id=?').run(draft);
 q.enqueue('B',f.b);assert.equal(q.poll(),null);
 assert.notEqual(q.row(a).local_stop_at,null);assert.equal(q.row(a).reply,null);
 q.set(event.at+DELIVERY_WINDOW_MS-1);assert.equal(q.poll(),null);
 q.advance(1);assert.equal(q.poll().id,'B');assert.equal(q.row(a).terminal_state,'outcome_unknown');
 assert.equal(f.db.prepare('SELECT revision FROM drafts WHERE id=?').get(draft).revision,1);
});
