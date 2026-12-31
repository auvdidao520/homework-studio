import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { checkHandlers } from '../src/check.mjs';
import { gradingHandlers } from '../src/grading.mjs';
import { createTeacherActionTickets } from '../src/teacher-action-confirmation.mjs';

function fixture() {
  const db=openDb(':memory:');
  const t=A.createUser(db,{role:'teacher',username:'t',displayName:'T',password:'pw'});
  const t2=A.createUser(db,{role:'teacher',username:'t2',displayName:'T2',password:'pw'});
  const cls=A.createClass(db,t.id,'Class');
  const cls2=A.createClass(db,t.id,'Other Class');
  const [student]=A.importStudents(db,t.id,cls.id,[{username:'s',displayName:'S',password:'pw'}]);
  const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),checkHandlers(),gradingHandlers()]});
  const createConv=(id,teacher,classId)=>db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)')
    .run(id,teacher,classId,id,new Date().toISOString());
  createConv('unified',t.id,null);createConv('other',t.id,null);createConv('class2',t.id,cls2.id);createConv('foreign',t2.id,null);
  const items=Array.from({length:8},(_,i)=>({prompt:'Q'+i,itemType:'fill',difficulty:'easy'}));
  const save=()=>d.dispatch(t,'homework_build','save_draft',{title:'Draft Title',items},{classId:cls.id}).draftId;
  const nowState={t:1000};
  const tickets=createTeacherActionTickets({now:()=>nowState.t,ttl:1000});
  const scope={teacherId:t.id,classId:cls.id,conversationId:'unified'};
  const issue=(action,targetId,params)=>tickets.issue(db,{...scope,action,targetId,params});
  const confirm=(token,overrides={})=>tickets.confirm(db,{actor:t,classId:cls.id,conversationId:'unified',token,dispatcher:d,...overrides});
  return {db,t,t2,cls,cls2,d,save,student,nowState,tickets,scope,issue,confirm};
}
test('delete preview is owned, single-use and retries return prior result only',()=>{
  const f=fixture(); const id=f.save();
  const preview=f.issue('homework_build.delete_draft',id);
  assert.equal(preview.snapshot.title,'Draft Title');assert.equal(preview.snapshot.itemCount,8);
  assert.ok(f.db.prepare('SELECT 1 FROM drafts WHERE id=?').get(id));
  for(const overrides of [{actor:f.t2},{conversationId:'other'},{classId:f.cls2.id},{actor:f.student}])
    assert.throws(()=>f.confirm(preview.token,overrides));
  assert.ok(f.db.prepare('SELECT 1 FROM drafts WHERE id=?').get(id));
  assert.equal(f.confirm(preview.token).deleted,true);
  assert.equal(f.confirm(preview.token).alreadyExecuted,true);
  assert.equal(f.db.prepare('SELECT 1 FROM drafts WHERE id=?').get(id),undefined);
  f.db.close();
});
test('expiring, replacing, cancelling and stale draft revision require a fresh teacher preview',()=>{
  const f=fixture();const id=f.save();
  const a=f.issue('homework_build.delete_draft',id),b=f.issue('homework_build.delete_draft',id);
  assert.throws(()=>f.confirm(a.token),{code:'invalid_confirmation'});
  f.db.prepare('UPDATE drafts SET revision=revision+1 WHERE id=?').run(id);
  assert.throws(()=>f.confirm(b.token),{code:'stale_confirmation'});
  assert.throws(()=>f.confirm(b.token),{code:'invalid_confirmation'});
  const c=f.issue('homework_build.delete_draft',id);
  assert.equal(f.tickets.cancel(f.db,{actor:f.t,classId:f.cls.id,conversationId:'unified',token:c.token}),true);
  assert.throws(()=>f.confirm(c.token));
  const e=f.issue('homework_build.delete_draft',id);f.nowState.t=2000;
  assert.throws(()=>f.confirm(e.token),{code:'invalid_confirmation'});
  assert.ok(f.db.prepare('SELECT 1 FROM drafts WHERE id=?').get(id));
  f.db.close();
});
test('close publishes authoritative pending count; changed target invalidates preview; retries are idempotent',()=>{
  const f=fixture();const draftId=f.save();
  const {assignmentId}=f.d.dispatch(f.t,'homework_assign','publish',{draftId},{classId:f.cls.id});
  const a=f.issue('homework_assign.close',assignmentId);
  assert.equal(a.snapshot.pendingCount,1);
  f.db.prepare('UPDATE assignments SET revision_open=1 WHERE id=?').run(assignmentId);
  assert.throws(()=>f.confirm(a.token),{code:'stale_confirmation'});
  const b=f.issue('homework_assign.close',assignmentId);
  assert.equal(f.confirm(b.token).status,'closed');
  assert.equal(f.confirm(b.token).alreadyExecuted,true);
  assert.equal(f.db.prepare('SELECT revision_open FROM assignments WHERE id=?').get(assignmentId).revision_open,1);
  f.db.close();
});
test('manual and corrected judgment are bound to exact answer, proposed verdict, reason and judgment CAS',()=>{
  const f=fixture();const draftId=f.save();
  const {assignmentId}=f.d.dispatch(f.t,'homework_assign','publish',{draftId},{classId:f.cls.id});
  const item=f.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignmentId);
  const time=new Date().toISOString();
  f.db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,'initial',?)").run('sub',assignmentId,f.student.id,time);
  f.db.prepare('INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)').run('answer','sub',item.id,'example answer',time);
  const params={answerId:'answer',verdict:'wrong',cause:'missing detail',expectedJudgmentId:null};
  const a=f.issue('homework_check.manual_judge','answer',params);
  params.verdict='correct';
  assert.equal(a.snapshot.proposedVerdict,'wrong');
  assert.equal(a.snapshot.currentVerdict,null);
  const result=f.confirm(a.token);assert.equal(result.judgment.verdict,'wrong');
  assert.equal(f.confirm(a.token).alreadyExecuted,true);
  assert.throws(()=>f.issue('homework_check.correct','answer',{verdict:'correct',expectedJudgmentId:null}),{code:'stale_confirmation'});
  const b=f.issue('homework_check.correct','answer',{verdict:'correct',expectedJudgmentId:result.judgmentId});
  f.d.dispatch(f.t,'homework_check','correct',{answerId:'answer',verdict:'partial',reason:'another teacher update',expectedJudgmentId:result.judgmentId},{classId:f.cls.id});
  assert.throws(()=>f.confirm(b.token),{code:'stale_confirmation'});
  const prev=f.db.prepare("SELECT id FROM judgments WHERE answer_id='answer' ORDER BY rowid DESC LIMIT 1").get();
  const c=f.issue('homework_check.correct','answer',{verdict:'correct',expectedJudgmentId:prev.id});
  assert.equal(f.confirm(c.token).judgment.verdict,'correct');
  f.db.close();
});