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
