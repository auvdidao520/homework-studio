import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {gradingHandlers} from '../src/grading.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {importPythonQuestionBank,importLeetCodeQuestionBank,PYTHON_BANK_UNIT,LEETCODE_BANK_UNIT} from '../src/question-bank.mjs';
import {bridgeConfig} from '../src/vika.mjs';

const token='unified-chat-bridge-local-only-test-123';
const tool=(tool,action,params)=>JSON.stringify({type:'homework.tool_call',version:1,tool,action,params});
async function fixture(t,{multi=true,allowAll=false}={}){
 const db=openDb(':memory:');
 const owner=A.createUser(db,{role:'teacher',username:'chat-owner',displayName:'Synthetic owner',password:'pw'});
 const outside=A.createUser(db,{role:'teacher',username:'chat-outside',displayName:'Outside teacher',password:'pw'});
 const a=A.createClass(db,owner.id,'七年级1班');
 const b=A.createClass(db,owner.id,'七年级2班');
 const c=A.createClass(db,owner.id,'七年级3班');
 const x=A.createClass(db,outside.id,'八年级9班');
 const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
 const assignments={};
 for(const cls of [a,b,c]){
   A.importStudents(db,owner.id,cls.id,[{username:'student-'+cls.id,displayName:'Synthetic student',password:'pw'}]);
   const draft=d.dispatch(owner,'homework_build','save_draft',{title:'Assignment '+cls.name,unit:'Synthetic Unit',items:Array.from({length:8},(_,i)=>({prompt:cls.name+' item '+i,itemType:'解答',difficulty:'基础'}))},{classId:cls.id});
   assignments[cls.id]=d.dispatch(owner,'homework_assign','publish',{draftId:draft.draftId},{classId:cls.id}).assignmentId;
 }
 const cfg={teacher:owner.id,classroom:a.id,token,autoDraft:true,...(multi?{classrooms:allowAll?[a.id,b.id,c.id]:[a.id,b.id],classScopeMode:'synthetic-demo'}:{})};
 const server=createAppServer({db,vika:cfg});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close();});
 const api=async(path,body,auth)=>{
   const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+auth}:{})},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:r.status,data:await r.json()};
 };
 const ok=async(path,body,auth)=>{const r=await api(path,body,auth);assert.ok(r.status>=200&&r.status<300,path+' failed '+r.status);return r.data;};
 const auth=(await ok('/api/login',{username:'chat-owner',password:'pw'})).token;
 const stranger=(await ok('/api/login',{username:'chat-outside',password:'pw'})).token;
 const resolve=content=>ok('/api/teacher/chat/resolve',{content},auth);
 const chat=(classId,content)=>ok('/api/teacher/chat/messages',{classId,content},auth);
 const history=(after=0,who=auth)=>ok('/api/teacher/chat/messages?after='+after,undefined,who);
 const legacy=(cls,title,who=auth)=>ok('/api/conversations',{classId:cls?.id??null,title},who).then(r=>r.conversation.id);
 const addMessage=(conv,content,role='user')=>{
   const id='legacy-'+String(db.prepare('SELECT count(*) n FROM messages').get().n+1);
   db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,conv,role,content,new Date().toISOString());
   return id;
 };
 const poll=async()=> (await ok('/api/vika/poll',{},token)).event;
 const reply=(event,text,key='key-'+event.id)=>ok('/api/vika/reply',{id:event.id,key,text},token);
 const counts=()=>['conversations','messages','vika_jobs','drafts','assignments'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
 return {db,owner,outside,a,b,c,x,assignments,api,ok,auth,stranger,resolve,chat,history,legacy,addMessage,poll,reply,counts};
}

test('unified teacher chat resolves scope, aggregates current ownership and preserves global cursor/job origins',async(t)=>{
 const f=await fixture(t),{db,a,b,c,x,owner,outside,auth,stranger}=f;
 const a1=await f.legacy(a,'legacy A1'),a2=await f.legacy(a,'legacy A2'),a3=await f.legacy(a,'legacy A3');
 const b1=await f.legacy(b,'legacy B'),c1=await f.legacy(c,'legacy C'),x1=await f.legacy(x,'foreign X',stranger);
 const noClass=await f.legacy(null,'legacy no class');
 const messages=[
   [a1,'A ONE',a],[b1,'B ONE',b],[a2,'A TWO',a],[x1,'FOREIGN SECRET',x],[a3,'A THREE',a],[c1,'C ONE',c],
 ];
 for(const [conv,text] of messages)f.addMessage(conv,text);
 f.addMessage(noClass,'UNSCOPED SECRET');
 const before=f.counts();
 const all=await f.history();
 assert.deepEqual(all.messages.map(m=>m.content),messages.filter(r=>r[2]!==x).map(r=>r[1]));
 assert.deepEqual(all.messages.filter(m=>m.classId===a.id).map(m=>m.conversationId),[a1,a2,a3]);
 assert.ok(all.messages.every(m=>m.className===([a,b,c].find(cls=>cls.id===m.classId)?.name)));
 assert.ok(all.messages.every((m,i)=>Number.isSafeInteger(m.seq)&&(i===0||m.seq>all.messages[i-1].seq)));
 for(const m of all.messages)assert.equal(m.seq,db.prepare('SELECT rowid seq FROM messages WHERE id=?').get(m.id).seq);
 const cursor=all.messages.at(-1).seq;
 assert.deepEqual((await f.history(0,stranger)).messages.map(m=>m.content),['FOREIGN SECRET']);
 assert.deepEqual(f.counts(),before,'read history does not create records');

 const resolved=await f.resolve(a.name+' 最近一次作业讲评');
 assert.equal(resolved.status,'resolved');assert.equal(resolved.classId,a.id);
 const zero=await f.resolve('请讲评最近一次作业');
 assert.equal(zero.status,'needs_class');
 const ambiguous=await f.resolve(a.name+' 和 '+b.name+' 同时讲评');
 assert.equal(ambiguous.status,'ambiguous');
 const unknown=await f.resolve('八年级99班 最近一次作业');
 assert.equal(unknown.status,'unknown');
 assert.equal((await f.resolve(x.name+' 最近一次作业')).status,'unknown');
 assert.equal((await f.resolve('请给二班讲评')).classId,b.id);
 assert.equal((await f.resolve('不要二班')).status,'ambiguous');
 assert.deepEqual(resolved.classes.map(cls=>[cls.id,cls.aiAvailable]).sort(),[[a.id,true],[b.id,true],[c.id,false]].sort());
 assert.deepEqual(ambiguous.candidates.map(cls=>cls.id).sort(),[a.id,b.id].sort());
 assert.deepEqual(f.counts(),before,'scope resolution must be read-only');
 for(const input of [
   {content:'missing scope'}, {classId:'',content:'empty scope'}, {classId:x.id,content:'foreign'},
   {classId:b.id,content:a.name+' 最近一次作业'}, {classId:a.id,content:a.name+' 和 '+b.name+' 同时讲评'},
   {classId:a.id,content:'八年级99班 最近一次作业'}, {classId:a.id,content:''}, {classId:a.id,content:'x',conversationId:a2},
 ]){
   const r=await f.api('/api/teacher/chat/messages',input,auth);
   assert.ok(r.status>=400,'rejected invalid scope or body '+r.status);
 }
 assert.equal((await f.api('/api/teacher/chat/messages',{classId:a.id,content:'foreign actor'},stranger)).status,403);
 assert.deepEqual(f.counts(),before,'invalid sends cannot create even empty conversations/messages');

 const rootA=await f.chat(a.id,'请讲评最近一次作业');
 const rootB=await f.chat(b.id,b.name+' 最近一次作业讲评');
 const localC=await f.chat(c.id,'请讲评最近一次作业');
 assert.equal(rootA.routed,'queued');assert.equal(rootB.routed,'queued');assert.equal(localC.routed,'stored');
 assert.equal(rootA.classId,a.id);assert.equal(rootB.classId,b.id);assert.equal(localC.classId,c.id);
 assert.equal(rootA.conversationId,a1);assert.equal(rootB.conversationId,b1);assert.equal(localC.conversationId,c1);
 const getConv=id=>db.prepare('SELECT conversation_id FROM messages WHERE id=?').get(id).conversation_id;
 assert.equal(getConv(rootA.messageId),a1);assert.equal(getConv(rootB.messageId),b1);assert.equal(getConv(localC.messageId),c1);
 const delta=await f.history(cursor);
 assert.deepEqual(delta.messages.map(m=>m.id),[rootA.messageId,rootB.messageId,localC.messageId]);
 assert.ok(delta.messages.every((m,i)=>m.seq>cursor&&(i===0||m.seq>delta.messages[i-1].seq)));

 // Global serial lease: B cannot be delivered until A and its continuation
 // complete. A tool may not read B's assignment even though both are owned.
 let event=await f.poll();assert.equal(event.id,rootA.messageId);assert.equal(event.conversationId,a1);
 assert.equal(db.prepare('SELECT class_id FROM conversations WHERE id=?').get(event.conversationId).class_id,a.id);
 assert.equal(await f.poll(),null);
 await f.reply(event,tool('homework_check','review_summary',{assignmentId:f.assignments[b.id]}));
 event=await f.poll();assert.equal(event.conversationId,a1);assert.equal(db.prepare('SELECT class_id FROM conversations WHERE id=?').get(event.conversationId).class_id,a.id);assert.ok(event.toolResult);
 assert.equal(JSON.parse(event.text).ok,false);
 assert.equal(await f.poll(),null);
 await f.reply(event,tool('homework_check','review_summary',{assignmentId:f.assignments[a.id]}));
 event=await f.poll();assert.equal(event.conversationId,a1);assert.equal(db.prepare('SELECT class_id FROM conversations WHERE id=?').get(event.conversationId).class_id,a.id);
 const resultA=JSON.parse(event.text);assert.equal(resultA.ok,true);assert.equal(resultA.result.assignmentId,f.assignments[a.id]);
 assert.equal(resultA.requestId,rootA.messageId);
 await f.reply(event,'A final result');
 event=await f.poll();assert.equal(event.id,rootB.messageId);assert.equal(event.conversationId,b1);assert.equal(db.prepare('SELECT class_id FROM conversations WHERE id=?').get(event.conversationId).class_id,b.id);
 await f.reply(event,tool('homework_check','review_summary',{assignmentId:f.assignments[a.id]}));
 event=await f.poll();assert.equal(db.prepare('SELECT class_id FROM conversations WHERE id=?').get(event.conversationId).class_id,b.id);assert.equal(event.conversationId,b1);assert.equal(JSON.parse(event.text).ok,false);
 await f.reply(event,tool('homework_check','review_summary',{assignmentId:f.assignments[b.id]}));
 event=await f.poll();const resultB=JSON.parse(event.text);assert.equal(resultB.ok,true);assert.equal(resultB.result.assignmentId,f.assignments[b.id]);assert.equal(resultB.requestId,rootB.messageId);
 await f.reply(event,'B final result');
 assert.equal(await f.poll(),null);
 assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,3);
 const finalHistory=await f.history();
 for(const root of [rootA,rootB]){
   const scoped=finalHistory.messages.filter(m=>m.workflow?.jobId===root.messageId);
   assert.ok(scoped.length>=3);
   assert.ok(scoped.every(m=>m.classId===root.classId&&m.conversationId===getConv(root.messageId)));
 }

 // Forged durable jobs from a same-owner but unlisted class and from another
 // teacher are never accepted, even if DB rows simulate already leased jobs.
 const inject=conv=>{
   const id=f.addMessage(conv,'FORGED ROOT');
   db.prepare('INSERT INTO vika_jobs(id,lease_until) VALUES(?,?)').run(id,Date.now()+60000);
   return id;
 };
 for(const id of [inject(c1),inject(x1)]){
   const r=await f.api('/api/vika/reply',{id,key:'forged-'+id,text:'Must not persist'},token);
   assert.ok([403,404].includes(r.status));
 }
 assert.equal(await f.poll(),null);
 const revoke=await f.chat(b.id,'B request before revocation');
 event=await f.poll();assert.equal(event.id,revoke.messageId);
 db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(outside.id,b.id);
 const denied=await f.api('/api/vika/reply',{id:event.id,key:'revoked',text:'must not leak'},token);
 assert.ok([403,404].includes(denied.status));
 assert.ok(!(await f.history()).messages.some(m=>m.classId===b.id));
 assert.equal((await f.api('/api/teacher/chat/messages',{classId:b.id,content:'after ownership change'},auth)).status,403);
 assert.equal(db.prepare('SELECT reply_id FROM vika_jobs WHERE id=?').get(revoke.messageId).reply_id,null);
 assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,3);
});

test('legacy bridge binding keeps second owned class local-only',async(t)=>{
 const f=await fixture(t,{multi:false});
 const first=await f.chat(f.a.id,'Explicit class A request');
 const second=await f.chat(f.b.id,'Explicit class B request');
 assert.equal(first.routed,'queued');assert.equal(second.routed,'stored');
 const event=await f.poll();assert.equal(event.id,first.messageId);
 await f.reply(event,'finished');
 assert.equal(await f.poll(),null);
 assert.equal(f.db.prepare('SELECT count(*) n FROM vika_jobs').get().n,1);
});

test('multi-class bridge config requires explicit synthetic mode, unique bounded IDs and primary classroom',()=>{
 const env={HS_VIKA_TOKEN:token,HS_VIKA_TEACHER:'owner',HS_VIKA_CLASS:'a'};
 assert.equal(bridgeConfig(env).classrooms,undefined);
 assert.throws(()=>bridgeConfig({...env,HS_VIKA_CLASSES:'["a","b"]'}));
 assert.throws(()=>bridgeConfig({...env,HS_VIKA_CLASS_SCOPE_MODE:'synthetic-demo'}));
 for(const raw of ['[]','["b"]','["a","a"]','not json']){
   assert.throws(()=>bridgeConfig({...env,HS_VIKA_CLASSES:raw,HS_VIKA_CLASS_SCOPE_MODE:'synthetic-demo'}));
 }
 assert.deepEqual(bridgeConfig({...env,HS_VIKA_CLASSES:'["a","b"]',HS_VIKA_CLASS_SCOPE_MODE:'synthetic-demo'}).classrooms,['a','b']);
});
test('second and third class old draft proposals preserve original receipt route, and bare publish cannot write',async(t)=>{
 const f=await fixture(t,{multi:true,allowAll:true});
 const {db,b,c,auth}=f;
 const before=f.counts();
 for(const bare of ['发布','确认发布','发下去','发布作业','发布吧','分发']){
   const route=await f.resolve(bare);
   assert.equal(route.status,'ambiguous',bare);
   for(const input of [{content:bare},{classId:b.id,content:bare}]){
     assert.equal((await f.api('/api/teacher/chat/messages',input,auth)).status,400,bare);
   }
 }
 assert.deepEqual(f.counts(),before,'bare publish must not create a conversation, message, job, draft or assignment');
 const proposalFor=title=>JSON.stringify({tool:'homework_build',action:'save_draft',params:{title,items:Array.from({length:8},(_,i)=>({prompt:title+' Q'+i,itemType:'解答',difficulty:'基础'}))}});
 const second=await f.chat(b.id,'给二班准备一份新练习草稿');
 const eventB=await f.poll();
 assert.equal(eventB.id,second.messageId);
 assert.equal(eventB.conversationId,second.conversationId);
 const textB=proposalFor('Synthetic B draft'),keyB='legacy-B-proposal';
 const receiptB=await f.reply(eventB,textB,keyB);
 const third=await f.chat(c.id,'给三班准备一份新练习草稿');
 const eventC=await f.poll();
 assert.equal(eventC.id,third.messageId);
 assert.equal(eventC.conversationId,third.conversationId);
 const textC=proposalFor('Synthetic C draft'),keyC='legacy-C-proposal';
 const receiptC=await f.reply(eventC,textC,keyC);
 assert.notEqual(receiptB.message_id,receiptC.message_id);
 // Delayed retry of B's already completed response remains idempotent after
 // C has become newest. It must not append another assistant message or job.
 const pendingDrafts=f.counts();
 assert.deepEqual(await f.reply(eventB,textB,keyB),receiptB);
 assert.deepEqual(f.counts(),pendingDrafts);
 const history=await f.history();
 const recordB=history.messages.find(m=>m.id===receiptB.message_id),recordC=history.messages.find(m=>m.id===receiptC.message_id);
 assert.ok(recordB.proposal&&recordC.proposal);
 assert.equal(recordB.classId,b.id);assert.equal(recordB.conversationId,second.conversationId);
 assert.equal(recordC.classId,c.id);assert.equal(recordC.conversationId,third.conversationId);
 assert.equal(recordB.workflow.jobId,second.messageId);assert.equal(recordC.workflow.jobId,third.messageId);
 const confirm=(conv,receipt)=>f.api('/api/conversations/'+conv+'/confirm/'+receipt,{},auth);
 assert.ok([403,404].includes((await confirm(third.conversationId,receiptB.message_id)).status));
 assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE title='Synthetic B draft' OR title='Synthetic C draft'").get().n,0);
 const confirmedB=await confirm(second.conversationId,receiptB.message_id);
 assert.equal(confirmedB.status,200);
 const draftB=confirmedB.data.toolResult.draftId;
 const confirmedC=await confirm(third.conversationId,receiptC.message_id);
 assert.equal(confirmedC.status,200);
 const draftC=confirmedC.data.toolResult.draftId;
 assert.notEqual(draftB,draftC);
 for(const [id,classId,title] of [[draftB,b.id,'Synthetic B draft'],[draftC,c.id,'Synthetic C draft']]){
   const row=db.prepare('SELECT * FROM drafts WHERE id=?').get(id);
   assert.equal(row.class_id,classId);assert.equal(row.title,title);assert.equal(row.status,'draft');
 }
 const beforeForged=f.counts();
 // A legitimate B root receives a malicious model-shaped proposal to
 // publish C's draft. Confirmation must refuse even same-teacher resources.
 const forgedRoot=await f.chat(b.id,'给二班查看已保存草稿');
 const forgedEvent=await f.poll();
 assert.equal(forgedEvent.id,forgedRoot.messageId);
 const forgedReceipt=await f.reply(forgedEvent,JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId:draftC}}));
 const forgedRecord=(await f.history()).messages.find(m=>m.id===forgedReceipt.message_id);
 assert.equal(forgedRecord.classId,b.id);
 assert.equal(forgedRecord.publication,null);
 const forbidden=await confirm(forgedRoot.conversationId,forgedReceipt.message_id);
 assert.ok([403,409].includes(forbidden.status));
 assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftC).status,'draft');
 assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,before[4]);
 assert.equal(db.prepare('SELECT count(*) n FROM drafts').get().n,beforeForged[3]);
});

test('unified direct slash publication cannot bypass preview, including a valid same-class single paper draft',async(t)=>{
 const f=await fixture(t,{multi:true,allowAll:true});
 const {db,owner,a,b,x,auth}=f;
 const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
 const draft=d.dispatch(owner,'homework_build','save_draft',{title:'Valid yet unconfirmed B draft',unit:'Synthetic Unit',items:Array.from({length:8},(_,i)=>({prompt:'Fresh B item '+i,itemType:'解答',difficulty:'基础'}))},{classId:b.id});
 // Prove the same-class draft would be publishable absent the new UI guard.
 const row=db.prepare('SELECT id,status,class_id FROM drafts WHERE id=?').get(draft.draftId);
 assert.equal(row.status,'draft');assert.equal(row.class_id,b.id);
 assert.equal(db.prepare('SELECT count(*) n FROM draft_items WHERE draft_id=?').get(row.id).n,8);
 assert.equal(db.prepare('SELECT count(*) n FROM class_members WHERE class_id=?').get(b.id).n,1);
 const before=f.counts();
 const bodies=['/assign publish','/assign publish   ','/assign publish invalid-draft','/assign publish '+row.id,' /ASSIGN PUBLISH '+row.id,'/assign\tpublish\t'+row.id];
 for(const content of bodies){
   const route=await f.resolve(content);assert.equal(route.status,'ambiguous');assert.match(route.message,/预览.*确认发布/);
   for(const input of [{content},{classId:b.id,content},{classId:a.id,content},{classId:'',content}]){
     const r=await f.api('/api/teacher/chat/messages',input,auth);
     assert.equal(r.status,400);assert.equal(r.data.code,'publication_requires_confirmation');assert.match(r.data.error,/预览.*确认发布/);
   }
   const denied=await f.api('/api/teacher/chat/messages',{classId:x.id,content},auth);assert.equal(denied.status,403);
 }
 assert.deepEqual(f.counts(),before,'direct publication attempts cannot create even an empty class conversation or user message');
 assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(row.id).status,'draft');
 assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(row.id).n,0);
 assert.equal(await f.poll(),null);
});

test('B and C complete independent review/search/save workflows using only their judged evidence and curated units',async(t)=>{
 const f=await fixture(t,{multi:true,allowAll:true});
 const {db,owner,b,c}=f;
 importPythonQuestionBank(db);importLeetCodeQuestionBank(db);
 const dispatch=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),gradingHandlers()]});
 const training=(cls,unit)=>{
   const draft=dispatch.dispatch(owner,'homework_build','save_draft',{title:'Historical '+cls.name,unit,items:Array.from({length:8},(_,i)=>({prompt:cls.name+' historical question '+i,itemType:'解答',difficulty:'基础'}))},{classId:cls.id});
   const pub=dispatch.dispatch(owner,'homework_assign','publish',{draftId:draft.draftId},{classId:cls.id});
   const member=db.prepare('SELECT user_id FROM class_members WHERE class_id=?').get(cls.id).user_id;
   const source=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(pub.assignmentId).id;
   submitAnswers(db,member,pub.assignmentId,{[source]:'SYNTHETIC PRIVATE ANSWER'});
   const answer=db.prepare('SELECT a.id FROM answers a JOIN submissions s ON s.id=a.submission_id WHERE s.assignment_id=? AND a.assignment_item_id=?').get(pub.assignmentId,source).id;
   dispatch.dispatch(owner,'homework_check','manual_judge',{answerId:answer,verdict:'wrong',cause:'SYNTHETIC PRIVATE CAUSE'},{classId:cls.id});return {assignmentId:pub.assignmentId,source,unit};
 };
 const priorB=training(b,PYTHON_BANK_UNIT),priorC=training(c,LEETCODE_BANK_UNIT);
 const before=db.prepare('SELECT count(*) n FROM assignments').get().n;
 const rootB=await f.chat(b.id,'给二班根据错题分层练习'),rootC=await f.chat(c.id,'给三班根据错题分层练习');
 const next=(root)=>async()=>{const e=await f.poll();assert.ok(e);assert.equal(e.conversationId,root.conversationId);return e;};
 const btn=next(rootB),ctn=next(rootC);
 let ev=await btn();assert.equal(ev.id,rootB.messageId);assert.equal(await f.poll(),null);
 await f.reply(ev,tool('homework_check','review_summary',{assignmentId:priorC.assignmentId}));
 ev=await btn();assert.equal(JSON.parse(ev.text).ok,false,'B cannot review C');
 await f.reply(ev,tool('homework_check','review_summary',{assignmentId:priorB.assignmentId}));
 ev=await btn();const reviewB=JSON.parse(ev.text);assert.ok(reviewB.ok);assert.equal(reviewB.result.assignmentId,priorB.assignmentId);assert.equal(reviewB.result.unit,PYTHON_BANK_UNIT);assert.doesNotMatch(ev.text,/SYNTHETIC PRIVATE/);
 await f.reply(ev,tool('homework_build','search_bank',{reviewId:reviewB.resultId}));
 ev=await btn();const bankB=JSON.parse(ev.text);assert.ok(bankB.ok);assert.equal(bankB.result.unit,PYTHON_BANK_UNIT);assert.equal(bankB.result.questions.length,24);
 const select=(bank,source)=>bank.result.questions.slice(0,16).map((q,i)=>({bankId:q.bankId,sourceItemId:source,variantKey:i<8?'foundation':'challenge'}));
 await f.reply(ev,tool('homework_build','save_draft',{reviewId:reviewB.resultId,title:'B scoped bank draft',items:select(bankB,priorB.source)}));
 ev=await btn();const savedB=JSON.parse(ev.text);assert.ok(savedB.ok);assert.equal(savedB.result.published,false);
 await f.reply(ev,'B scoped draft finished');
 ev=await ctn();assert.equal(ev.id,rootC.messageId);assert.equal(await f.poll(),null);
 await f.reply(ev,tool('homework_check','review_summary',{assignmentId:priorC.assignmentId}));
 ev=await ctn();const reviewC=JSON.parse(ev.text);assert.ok(reviewC.ok);assert.equal(reviewC.result.assignmentId,priorC.assignmentId);assert.equal(reviewC.result.unit,LEETCODE_BANK_UNIT);assert.doesNotMatch(ev.text,/SYNTHETIC PRIVATE/);
 await f.reply(ev,tool('homework_build','search_bank',{reviewId:reviewC.resultId}));
 ev=await ctn();const bankC=JSON.parse(ev.text);assert.ok(bankC.ok);assert.equal(bankC.result.unit,LEETCODE_BANK_UNIT);assert.equal(bankC.result.questions.length,24);
 assert.ok(bankC.result.questions.every(q=>!bankB.result.questions.some(v=>v.bankId===q.bankId)));
 const legitimateC=select(bankC,priorC.source);
 const crossed=[{...legitimateC[0],bankId:bankB.result.questions[0].bankId,sourceItemId:priorB.source},...legitimateC.slice(1)];
 await f.reply(ev,tool('homework_build','save_draft',{reviewId:reviewC.resultId,title:'C forged crossed draft',items:crossed}));
 ev=await ctn();assert.equal(JSON.parse(ev.text).ok,false);assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE title='C forged crossed draft'").get().n,0);
 await f.reply(ev,tool('homework_build','save_draft',{reviewId:reviewC.resultId,title:'C scoped bank draft',items:legitimateC}));
 ev=await ctn();const savedC=JSON.parse(ev.text);assert.ok(savedC.ok);assert.equal(savedC.result.published,false);await f.reply(ev,'C scoped draft finished');assert.equal(await f.poll(),null);
 for(const [saved,cls,unit,bank] of [[savedB,b,PYTHON_BANK_UNIT,bankB],[savedC,c,LEETCODE_BANK_UNIT,bankC]]){
   const row=db.prepare('SELECT class_id,unit,status FROM drafts WHERE id=?').get(saved.result.draftId);
   assert.deepEqual({...row},{class_id:cls.id,unit,status:'draft'});
   const items=db.prepare('SELECT prompt,reference_answer FROM draft_items WHERE draft_id=?').all(saved.result.draftId);
   assert.equal(items.length,16);assert.ok(items.every(i=>i.reference_answer&&bank.result.questions.some(q=>q.prompt===i.prompt)));
 }
 assert.equal(db.prepare('SELECT count(*) n FROM assignments').get().n,before);
 const history=await f.history();
 for(const root of [rootB,rootC])assert.ok(history.messages.filter(m=>m.workflow?.jobId===root.messageId).every(m=>m.classId===root.classId&&m.conversationId===root.conversationId));
});

test('A2UI authenticated replies are message-local, replay safe, never confirmation or foreign scope',async(t)=>{
 const f=await fixture(t),{a,b,auth,stranger,db}=f;
 const {CATALOG_ID}=await import('../src/a2ui.mjs');
 const raw=(surface,text='可视化建议')=>JSON.stringify({type:'homework.a2ui',version:1,text,messages:[{version:'1.0',createSurface:{surfaceId:'same',catalogId:CATALOG_ID,components:surface}}]});
 const aRoot=await f.chat(a.id,a.name+' 可视化建议');
 const bRoot=await f.chat(b.id,b.name+' 可视化建议');
 const ae=await f.poll();assert.equal(ae.id,aRoot.messageId);assert.match(ae.text,/Homework Studio display-only capability/);
 const input=raw([{id:'root',component:'Column',children:['one']},{id:'one',component:'Text',text:'A'}]);
 const received=await f.reply(ae,input);
 const replay=await f.reply(ae,input);assert.deepEqual(received,replay);
 assert.equal((await f.api('/api/vika/reply',{id:ae.id,key:'key-'+ae.id,text:raw([{id:'root',component:'Text',text:'changed'}])},token)).status,409);
 const be=await f.poll();assert.equal(be.id,bRoot.messageId);
 await f.reply(be,raw([{id:'root',component:'Metric',label:'B',value:8}],JSON.stringify({tool:'homework_assign',action:'publish',params:{draftId:'test'}})));
 const h=await f.history(),views=h.messages.filter(m=>m.a2ui);
 assert.equal(views.length,2);assert.deepEqual(views.map(m=>m.classId),[a.id,b.id]);
 assert.deepEqual(views.map(m=>m.conversationId),[aRoot.conversationId,bRoot.conversationId]);assert.ok(views.every(m=>m.a2uiSource==='agent'&&!m.proposal));
 assert.deepEqual((await f.history()).messages.filter(m=>m.a2ui),views);
 assert.equal((await f.history(views.at(-1).seq)).messages.length,0);
 assert.equal((await f.history(0,stranger)).messages.length,0);
 const before=f.counts();
 assert.equal(db.prepare("SELECT count(*) n FROM assignments").get().n,3);
 const badRoot=await f.chat(a.id,a.name+' 生成界面');const badEvent=await f.poll();assert.equal(badEvent.id,badRoot.messageId);
 const bad=await f.reply(badEvent,raw([{id:'root',component:'Button',action:{event:{name:'publish'}}}],'安全文字'));
 const invalid=(await f.history()).messages.find(m=>m.id===bad.message_id);
 assert.equal(invalid.content,'AI 建议：安全文字');assert.equal(invalid.a2ui,undefined);assert.equal(invalid.proposal,null);
 assert.equal(f.counts()[4],before[4]);assert.equal(f.counts()[3],before[3]);
 const standardRoot=await f.chat(a.id,a.name+' 普通文字');const standard=await f.poll();assert.equal(standard.id,standardRoot.messageId);assert.equal(standard.text,a.name+' 普通文字');
 await f.reply(standard,'普通回答');
 assert.equal((await f.history()).messages.at(-1).content,'普通回答');
 const reviewRoot=await f.chat(a.id,a.name+' 讲评图表');const reviewEvent=await f.poll();assert.equal(reviewEvent.id,reviewRoot.messageId);
 await f.reply(reviewEvent,tool('homework_check','review_summary',{}));
 const real=(await f.history()).messages.find(m=>m.role==='tool'&&m.workflow?.jobId===reviewRoot.messageId);
 assert.equal(real.a2uiSource,'tool');assert.equal(real.a2ui[0].createSurface.dataModel.received,1);assert.equal(real.a2ui[0].createSurface.dataModel.submitted,0);
});
