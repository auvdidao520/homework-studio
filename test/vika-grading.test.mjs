
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {gradingHandlers} from '../src/grading.mjs';
import {checkHandlers} from '../src/check.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {executeGradingCall,prepareTeacherJudgmentAction} from '../src/vika-grading.mjs';
test('conversation grading binds genuine job receipts, actual frozen answer, student and assignment scope; teacher proposals do not mutate',()=>{
 const db=openDb(':memory:');
 try{
 const t=A.createUser(db,{role:'teacher',username:'t',displayName:'Teacher',password:'pw'}),other=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
 const c=A.createClass(db,t.id,'A'),b=A.createClass(db,t.id,'B'),foreign=A.createClass(db,other.id,'Foreign');
 const [s,s2]=A.importStudents(db,t.id,c.id,[{username:'student',displayName:'Student',password:'pw'},{username:'student2',displayName:'Student2',password:'pw'}]);
 const [sb]=A.importStudents(db,t.id,b.id,[{username:'studentb',displayName:'StudentB',password:'pw'}]);
 const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),gradingHandlers(),checkHandlers()]});
 const items=Array.from({length:8},(_,i)=>({prompt:'题'+i,itemType:'解答',difficulty:'基础',referenceAnswer:'冻结参考答案'+i}));
 function assignment(cls,students,title){
   const ctx={classId:cls.id};const {draftId}=d.dispatch(t,'homework_build','save_draft',{title,items},ctx);
   const {assignmentId}=d.dispatch(t,'homework_assign','publish',{draftId},ctx);
   const paper=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(assignmentId);
   for(const student of students)submitAnswers(db,student.id,assignmentId,Object.fromEntries(paper.slice(0,2).map(x=>[x.id,'实际作答'])));
   return assignmentId;
 }
 const a=assignment(c,[s,s2],'A-1'),a2=assignment(c,[s],'A-2'),ba=assignment(b,[sb],'B-1');
 const call=(action,params)=>({type:'homework.tool_call',version:1,tool:'homework_check',action,params});
 function root(actor){
   const conv=randomUUID(),job=randomUUID(),at=new Date().toISOString();
   db.prepare('INSERT INTO conversations(id,teacher_id,title,created_at) VALUES(?,?,?,?)').run(conv,actor.id,'合成测试',at);
   db.prepare("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user','批改',?)").run(job,conv,at);
   db.prepare('INSERT INTO vika_jobs(id,lease_until) VALUES(?,?)').run(job,Date.now()+10000);return job;
 }
 const job=root(t),another=root(t),otherJob=root(other);
 function receipt(jobId,cls,action,result){
   const resultId=randomUUID(),ordinal=db.prepare('SELECT count(*) n FROM vika_tool_steps WHERE job_id=?').get(jobId).n+1;
   const r={type:'homework.tool_result',version:1,requestId:jobId,resultId,classId:cls.id,tool:'homework_check',action,ok:true,result};
   db.prepare("INSERT INTO vika_tool_steps(event_id,job_id,ordinal,delivery_key,call_json,status,receipt_id,result_id,result_json,created_at) VALUES(?,?,?,?,?,'done',?,?,?,?)").run(randomUUID(),jobId,ordinal,'key','{}',randomUUID(),resultId,JSON.stringify(r),Date.now());
 }
 const execute=(jobId,cls,action,params,act=t)=>executeGradingCall(db,d,act,cls.id,[],call(action,params),{jobId});
 assert.throws(()=>execute(otherJob,c,'fetch_pending',{},t),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,foreign,'fetch_pending',{}),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,c,'fetch_pending',{assignmentId:ba}),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,c,'fetch_pending',{studentId:sb.id}),e=>e.code==='forbidden');
 const fetched=execute(job,c,'fetch_pending',{assignmentId:a,studentId:s.id});
 assert.equal(fetched.tasks.length,2);assert(fetched.tasks.every(x=>x.assignmentId===a&&x.referenceAnswer.startsWith('冻结参考答案')));
 assert.equal(db.prepare("SELECT count(*) n FROM ai_tasks WHERE status='processing'").get().n,2);
 const task=fetched.tasks[0],p={answerId:task.answerId,taskId:task.taskId,claimAttempt:task.claimAttempt,verdict:'correct',evidenceQuote:'实际作答'};
 assert.throws(()=>execute(job,c,'record_judgment',p),e=>e.code==='forbidden');
 receipt(job,c,'fetch_pending',fetched);
 assert.throws(()=>execute(another,c,'record_judgment',p),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,b,'record_judgment',p),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,c,'record_judgment',{...p,claimAttempt:2}),e=>e.code==='forbidden');
 assert.throws(()=>execute(job,c,'record_judgment',{...p,evidenceQuote:'伪造引文'}),e=>e.code==='invalid_params');
 assert.equal(db.prepare('SELECT count(*) n FROM judgments').get().n,0);
 const r=execute(job,c,'record_judgment',p);assert(r.recorded);
 assert.equal(execute(job,c,'record_judgment',p).judgmentId,r.judgmentId);
 assert.equal(db.prepare('SELECT count(*) n FROM judgments').get().n,1);
 const manual={answerId:fetched.tasks[1].answerId,verdict:'wrong',cause:'教师判断',expectedJudgmentId:null};
 const correct={answerId:task.answerId,verdict:'partial',reason:'复核',expectedJudgmentId:r.judgmentId};
 assert.throws(()=>prepareTeacherJudgmentAction(db,t,c.id,[],call('manual_judge',manual),{jobId:job}),e=>e.code==='invalid_params');
 const detail=d.dispatch(t,'homework_check','student_detail',{studentId:s.id,assignmentId:a},{classId:c.id});
 receipt(job,c,'student_detail',detail);
 const prepared=prepareTeacherJudgmentAction(db,t,c.id,[],call('manual_judge',manual),{jobId:job});assert.deepEqual(prepared.params,manual);
 assert.throws(()=>execute(job,c,'manual_judge',manual),e=>e.code==='confirmation_required');
 assert.throws(()=>prepareTeacherJudgmentAction(db,t,c.id,[],call('correct',{...correct,expectedJudgmentId:'fake'}),{jobId:job}),e=>e.code==='invalid_params');
 assert.deepEqual(prepareTeacherJudgmentAction(db,t,c.id,[],call('correct',correct),{jobId:job}).params,correct);
 assert.throws(()=>execute(job,c,'correct',correct),e=>e.code==='confirmation_required');
 assert.equal(db.prepare('SELECT count(*) n FROM judgments').get().n,1);
 db.prepare('UPDATE vika_jobs SET reply=? WHERE id=?').run('final',job);
 assert.throws(()=>execute(job,c,'fetch_pending',{}),e=>e.code==='forbidden');
 assert.equal(db.prepare("SELECT count(*) n FROM ai_tasks WHERE status='processing'").get().n,1);
 }finally{db.close();}
});
