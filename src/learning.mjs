// 学情与掌握参考分（I-11）：全平台唯一一套规则，仍以 evaluateMastery 为引擎。
// 首次正式作答计分，订正不计分；教师范围仅当前班级，学生内部本人查询可跨班。
import {evaluateMastery} from './classroom-mastery.mjs';

import {masteryDifficulty} from './difficulty.mjs';
const RESULT_MAP={correct:'met',wrong:'gap'};

function learningScope({teacherId=null,classId=null}={}){
  if((teacherId===null)!==(classId===null))throw new Error('Incomplete learning scope');
  return teacherId===null?null:{teacherId,classId};
}

// Rank every initial submission within the permitted scope BEFORE filtering to
// goals; otherwise the engine would lose the original attempt sequence.
function collectRows(db,{teacherId=null,classId=null,studentId=null,goalId=null}={}){
  const scope=learningScope({teacherId,classId});
  if(!scope&&!studentId)throw new Error('Learning requires a class or student scope');
  const conditions=["s.kind='initial'"],args=[];
  if(scope){conditions.push('a.teacher_id=?','a.class_id=?');args.push(scope.teacherId,scope.classId);}
  if(studentId){conditions.push('s.student_id=?');args.push(studentId);}
  const goalFilter=goalId?'ai.goal_id=?':'ai.goal_id IS NOT NULL';
  if(goalId)args.push(goalId);
  // Use the original learning verdict precedence, including correction ordering.
  // Do not change classroom mastery scores merely because the fetch was batched.
  return db.prepare(`
    WITH scoped AS (
      SELECT s.id,s.assignment_id,s.student_id,s.received_at,a.title,
             ROW_NUMBER() OVER(PARTITION BY s.student_id ORDER BY s.received_at,s.rowid) AS sequence
      FROM submissions s JOIN assignments a ON a.id=s.assignment_id
      ${scope?'JOIN class_members cm ON cm.class_id=a.class_id AND cm.user_id=s.student_id':''}
      WHERE ${conditions.join(' AND ')}
    )
    SELECT sc.student_id,sc.assignment_id,sc.received_at,sc.sequence,sc.title,
           an.text,ai.goal_id,ai.id AS item_id,ai.prompt,ai.difficulty,ai.exam_method,ai.ordinal,j.verdict
    FROM scoped sc
    JOIN answers an ON an.submission_id=sc.id
    JOIN assignment_items ai ON ai.id=an.assignment_item_id
    LEFT JOIN judgments j ON j.id=(
      SELECT je.id FROM judgments je WHERE je.answer_id=an.id
      ORDER BY (je.source='teacher') DESC,je.created_at DESC,je.rowid DESC LIMIT 1
    )
    WHERE ${goalFilter}
    ORDER BY sc.student_id,sc.sequence,ai.ordinal
  `).all(...args);
}
function toMasteryRow(r){
  return {
    difficulty:masteryDifficulty(r.difficulty),family:r.exam_method??'',
    round:1,original:r.text,result:RESULT_MAP[r.verdict]??'unjudged',
    item_key:r.item_id,prompt:r.prompt,assignment_id:r.assignment_id,
    submission_id:r.sequence,position:r.ordinal,submitted_at:r.received_at,
    title:r.title,firstIssue:null,
  };
}
export function collectGoalRows(db,studentId,goalId,scope={}){
  if(!goalId)return [];
  return collectRows(db,{...scope,studentId,goalId}).map(toMasteryRow);
}
// Resolve only goals actually linked to submissions already filtered to the
// authorized scope. This preserves historical references and scores without
// listing another teacher's private goal catalogue or reading unrelated goals.
function loadEvidenceGoals(db,evidence){
  const ids=[...new Set([...evidence.values()].flatMap(goals=>[...goals.keys()]))];
  const rows=[];
  for(let i=0;i<ids.length;i+=500){
    const chunk=ids.slice(i,i+500);
    rows.push(...db.prepare('SELECT id,name,unit,created_at,rowid AS sequence FROM goals WHERE id IN ('+chunk.map(()=>'?').join(',')+')').all(...chunk));
  }
  return rows.sort((a,b)=>a.created_at.localeCompare(b.created_at)||a.sequence-b.sequence);
}
function groupRows(rows){
  const students=new Map();
  for(const row of rows){
    if(!students.has(row.student_id))students.set(row.student_id,new Map());
    const goals=students.get(row.student_id);
    if(!goals.has(row.goal_id))goals.set(row.goal_id,[]);
    goals.get(row.goal_id).push(toMasteryRow(row));
  }
  return students;
}
function evaluateGoals(goals,evidence){
  const result=[];
  for(const goal of goals){
    const rows=evidence?.get(goal.id);
    if(!rows?.length)continue;
    const evaluation=evaluateMastery(rows);
    result.push({
      goalId:goal.id,goalName:goal.name,unit:goal.unit,
      score:evaluation.score,state:evaluation.state,stage:evaluation.stage,
      stability:evaluation.stability,audit:evaluation.audit,
    });
  }
  return result;
}
export function learningForStudent(db,studentId,{goalId=null,teacherId=null,classId=null}={}){
  const evidence=groupRows(collectRows(db,{teacherId,classId,studentId,goalId}));
  return evaluateGoals(loadEvidenceGoals(db,evidence),evidence.get(studentId));
}
export function learningForClass(db,{teacherId,classId,goalId=null}){
  if(!teacherId||!classId)throw new Error('Incomplete learning scope');
  const members=db.prepare('SELECT user_id FROM class_members WHERE class_id=?').all(classId);
  const evidence=groupRows(collectRows(db,{teacherId,classId,goalId}));
  const goals=loadEvidenceGoals(db,evidence);
  return members.map(s=>({studentId:s.user_id,goals:evaluateGoals(goals,evidence.get(s.user_id))}));
}
