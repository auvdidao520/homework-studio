import {evaluateMastery} from '../src/classroom-mastery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {checkHandlers} from '../src/check.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {collectGoalRows,learningForClass,learningForStudent} from '../src/learning.mjs';

function fixture(t){
  const db=openDb(':memory:');t.after(()=>db.close());
  const user=(username,role)=>A.createUser(db,{username,password:'pw',displayName:username,role});
  const teacherA=user('teacher-a','teacher'),teacherB=user('teacher-b','teacher'),student=user('shared','student'),other=user('other','student');
  const a=A.createClass(db,teacherA.id,'A'),b=A.createClass(db,teacherB.id,'B'),a2=A.createClass(db,teacherA.id,'A2');
  A.addExistingStudent(db,teacherA.id,a.id,student.id);
  A.addExistingStudent(db,teacherB.id,b.id,student.id);
  A.addExistingStudent(db,teacherA.id,a2.id,other.id);
  const time=new Date(Date.now()-60000).toISOString();
  db.prepare("INSERT INTO goals(id,unit,name,kind,created_at) VALUES('g','unit','Goal shared','observation',?)").run(time);
  function add(id,teacher,cls,stu,difficulty,offset,kind='initial',verdict='correct'){
    const at=new Date(Date.now()-60000+offset).toISOString();
    db.prepare("INSERT INTO assignments(id,class_id,teacher_id,title,unit,created_at,published_at) VALUES(?,?,?,?,?,?,?)").run(id,cls.id,teacher.id,id,'unit',time,time);
    db.prepare("INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,item_type,difficulty,goal_id) VALUES(?,?,1,?,'解答',?,'g')").run(id+'i',id,id+' distinct prompt',difficulty);
    db.prepare("INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES(?,?,?)").run(id+'r',id,stu.id);
    db.prepare("INSERT INTO submissions(id,assignment_id,student_id,kind,received_at) VALUES(?,?,?,?,?)").run(id+'s',id,stu.id,kind,at);
    db.prepare("INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES(?,?,?,?,?)").run(id+'an',id+'s',id+'i','synthetic answer',at);
    if(verdict)db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at) VALUES(?,?,'teacher',?,?)").run(id+'j',id+'an',verdict,at);
  }
  const dispatcher=createDispatcher({db,handlers:checkHandlers()});
  const learn=(teacher,cls,studentId)=>dispatcher.dispatch(teacher,'homework_check','learning',studentId?{studentId,goalId:'g'}:{goalId:'g'},cls?{classId:cls.id}:{});
  return {db,teacherA,teacherB,student,other,a,b,a2,add,learn};
}
test('teacher learning scope is current class; same student and goal never imports other teacher or class evidence',t=>{
  const {db,teacherA,teacherB,student,other,a,b,a2,add,learn}=fixture(t);
  add('paper-a',teacherA,a,student,'基础',1000);
  const baseline=learn(teacherA,a);
  add('paper-b',teacherB,b,student,'中等',0);
  add('paper-a2',teacherA,a2,other,'基础',2000);
  assert.deepEqual(learn(teacherA,a),baseline);
  assert.equal(learn(teacherA,a,student.id).goals[0].score,20);
  assert.equal(learn(teacherB,b,student.id).goals[0].score,30);
  assert.equal(learn(teacherB,b).students[0].goals[0].score,30);
  assert.throws(()=>learn(teacherA,a,other.id),e=>e.code==='forbidden');
  assert.throws(()=>learn(teacherA,b,student.id),e=>e.code==='forbidden');
  assert.throws(()=>learn(teacherA,null,student.id),e=>e.code==='invalid_params');
  assert.deepEqual(collectGoalRows(db,student.id,'g',{teacherId:teacherA.id,classId:a.id}).map(x=>[x.assignment_id,x.submission_id]),[['paper-a',1]]);
  assert.deepEqual(collectGoalRows(db,student.id,'g').map(x=>[x.assignment_id,x.submission_id]),[['paper-b',1],['paper-a',2]]);
  assert.equal(learningForStudent(db,student.id,{goalId:'g'})[0].score,50);
  assert.throws(()=>collectGoalRows(db,student.id,'g',{classId:a.id}),/Incomplete learning scope/);
});

test('bulk learning uses constant statement count and preserves goal filtering, revisions and unjudged entries',t=>{
  const {db,teacherA,student,other,a,add,learn}=fixture(t);
  A.addExistingStudent(db,teacherA.id,a.id,other.id);
  add('a-initial',teacherA,a,student,'基础',0);
  add('a-revision',teacherA,a,student,'中等',1000,'revision');
  add('other-unjudged',teacherA,a,other,'基础',2000,'initial',null);
  const scoped={teacherId:teacherA.id,classId:a.id,goalId:'g'};
  const direct=learn(teacherA,a);
  const counts={prepare:0};
  const wrapped={prepare(sql){counts.prepare++;return db.prepare(sql);}};
  const expected=direct.students.map(s=>({studentId:s.studentId,goals:learningForStudent(db,s.studentId,scoped)}));
  assert.deepEqual(direct.students,expected);
  assert.equal(direct.students.find(s=>s.studentId===student.id).goals[0].score,20);
  assert.equal(direct.students.find(s=>s.studentId===other.id).goals[0].score,null);
  assert.deepEqual(learningForClass(wrapped,scoped),expected);
  assert.equal(counts.prepare,3);
  assert.deepEqual(learningForClass(db,{...scoped,goalId:'missing'}).map(s=>s.goals),[[],[]]);
});

test('bulk matches independent old scoped-row oracle on tied submissions, goal gaps and verdict edge cases',t=>{
  const {db,teacherA,student,a,add}=fixture(t);
  add('a-correct',teacherA,a,student,'基础',0);
  add('a-no-goal',teacherA,a,student,'基础',0);
  add('a-partial',teacherA,a,student,'中等',0,'initial','partial');
  add('a-blank',teacherA,a,student,'基础',0);
  add('a-auto-only',teacherA,a,student,'中等',0,'initial',null);
  add('a-revision',teacherA,a,student,'困难',1,'revision','correct');
  const tied=new Date(Date.now()-60000).toISOString();
  db.prepare("UPDATE submissions SET received_at=? WHERE kind='initial'").run(tied);
  db.prepare("UPDATE assignment_items SET goal_id=NULL WHERE id='a-no-goali'").run();
  db.prepare("UPDATE answers SET text=' ' WHERE id='a-blankan'").run();
  const later=new Date(Date.now()-1000).toISOString();
  // Teacher verdict remains effective even with a later auto verdict.
  db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at,superseded) VALUES('late-auto','a-correctan','auto','wrong',?,1)").run(later);
  // Legacy learning selection intentionally did not filter superseded auto;
  // preserve that behavior in the optimization instead of silently changing scores.
  db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at,superseded) VALUES('old-auto','a-auto-onlyan','auto','wrong',?,0)").run(tied);
  db.prepare("INSERT INTO judgments(id,answer_id,source,verdict,created_at,superseded) VALUES('new-auto','a-auto-onlyan','auto','correct',?,1)").run(later);
  const scope={teacherId:teacherA.id,classId:a.id,goalId:'g'};
  // Independent pre-bulk 4dfd39e algorithm: scope initial submissions, sequence
  // all before filtering a goal, then read effective legacy verdict by answer.
  const seq=new Map(db.prepare("SELECT s.id FROM submissions s JOIN assignments a ON a.id=s.assignment_id WHERE s.student_id=? AND s.kind='initial' AND a.teacher_id=? AND a.class_id=? ORDER BY s.received_at,s.rowid").all(student.id,teacherA.id,a.id).map((r,i)=>[r.id,i+1]));
  const raw=db.prepare(`SELECT an.id AS answer_id,an.text,an.submission_id,s.assignment_id,s.received_at,ai.id AS item_id,ai.prompt,ai.difficulty,ai.exam_method,ai.ordinal,a.title FROM answers an JOIN submissions s ON s.id=an.submission_id JOIN assignments a ON a.id=s.assignment_id JOIN assignment_items ai ON ai.id=an.assignment_item_id WHERE s.student_id=? AND s.kind='initial' AND ai.goal_id=? AND a.teacher_id=? AND a.class_id=? ORDER BY s.received_at,ai.ordinal`).all(student.id,'g',teacherA.id,a.id);
  const diff={基础:'easy',中等:'medium',困难:'hard'},verdicts={correct:'met',wrong:'gap'};
  const rows=raw.map(r=>({difficulty:diff[r.difficulty]??'',family:r.exam_method??'',round:1,original:r.text,result:verdicts[db.prepare("SELECT verdict FROM judgments WHERE answer_id=? ORDER BY (source='teacher') DESC,created_at DESC,rowid DESC LIMIT 1").get(r.answer_id)?.verdict]??'unjudged',item_key:r.item_id,prompt:r.prompt,assignment_id:r.assignment_id,submission_id:seq.get(r.submission_id)??0,position:r.ordinal,submitted_at:r.received_at,title:r.title,firstIssue:null}));
  assert.deepEqual(collectGoalRows(db,student.id,'g',scope),rows);
  assert.deepEqual(rows.map(r=>r.submission_id),[1,3,4,5]);
  const expected=evaluateMastery(rows);
  assert.deepEqual(learningForClass(db,scope)[0].goals[0],{goalId:'g',goalName:'Goal shared',unit:'unit',score:expected.score,state:expected.state,stage:expected.stage,stability:expected.stability,audit:expected.audit});
});
