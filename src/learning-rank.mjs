// Restricted, read-only, named synthetic classroom learning view for the teaching bridge.
// Reuse the same first-submission mastery engine as the teacher matrix.
import {learningForClass} from './learning.mjs';
import {canUseGoal} from './criteria.mjs';
import {isClassTeacher} from './accounts.mjs';
import {ToolError} from './tools/dispatch.mjs';
const fail=(message)=>{throw new ToolError('invalid_params',message)};
const name=s=>typeof s==='string'?s.normalize('NFKC').trim():'';
const crop=(s,n)=>String(s??'').slice(0,n);
const rounded=x=>Math.round(x*100)/100;
export function learningRank(db,actor,classId,params){
  if(actor?.role!=='teacher'||!classId||!isClassTeacher(db,classId,actor.id))throw new ToolError('forbidden','无权读取该班学情');
  if(!params||typeof params!=='object'||Array.isArray(params)||Object.keys(params).some(k=>!['studentName','goalName','limit'].includes(k)))fail('仅接受可选学生姓名、知识点名称与限量参数');
  for(const k of ['studentName','goalName'])if(Object.hasOwn(params,k)&&(typeof params[k]!=='string'||!name(params[k])||params[k].length>80))fail('姓名或知识点参数无效');
  const limit=params.limit??5;
  if(!Number.isInteger(limit)||limit<1||limit>10)fail('最多返回10位学生');
  const members=db.prepare("SELECT u.id,u.display_name AS displayName FROM class_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND u.role='student'").all(classId);
  const roster=new Map(members.map(x=>[x.id,x]));
  const goalAccess=new Map();
  const students=learningForClass(db,{teacherId:actor.id,classId}).filter(s=>roster.has(s.studentId)).map(s=>({id:s.studentId,displayName:crop(roster.get(s.studentId).displayName,80),goals:s.goals.filter(g=>{
    if(!goalAccess.has(g.goalId))goalAccess.set(g.goalId,canUseGoal(db,g.goalId,g.unit,actor.id));
    return goalAccess.get(g.goalId)&&Number.isFinite(g.score)&&(!params.goalName||name(g.goalName)===name(params.goalName));
  })}));
  const method='沿用学情矩阵：首次正式作答参考分，订正不计分；未判、空白、部分正确不作为达到或失误的计分证据。仅按共同可比目标计算平均参考分；初步判断不等同综合评价。';
  const shortGoal=g=>({goal:crop(g.goalName,80),unit:crop(g.unit,80),score:g.score,evidenceState:g.state});
  const lowGoals=goals=>goals.slice().sort((a,b)=>a.score-b.score||a.goalId.localeCompare(b.goalId)).slice(0,5).map(shortGoal);
  if(params.studentName){
    const found=students.filter(s=>name(s.displayName)===name(params.studentName));
    if(found.length!==1)return {mode:'student',status:found.length?'ambiguous_name':'not_found',method,message:'请确认本人班内唯一学生姓名，未返回任何人数据。'};
    const s=found[0];return {mode:'student',status:s.goals.length?'ok':'insufficient_evidence',method,student:{displayName:s.displayName,observedGoalCount:s.goals.length,preliminaryGoalCount:s.goals.filter(g=>g.state!=='综合评价').length,weakGoals:lowGoals(s.goals)}};
  }
  const assessed=students.filter(s=>s.goals.length>0);
  const common=assessed.length?assessed[0].goals.filter(g=>assessed.every(s=>s.goals.some(x=>x.goalId===g.goalId))).map(g=>g.goalId):[];
  const base={mode:'ranking',method,studentCount:students.length,assessedCount:assessed.length,insufficientCount:students.length-assessed.length,comparableGoalCount:common.length};
  if(assessed.length<2||!common.length)return {...base,status:'insufficient_comparable_evidence',students:[],message:'没有足够共同目标和有效判定，不能可靠进行全班排名。'};
  const ranked=assessed.map(s=>{const comparable=s.goals.filter(g=>common.includes(g.goalId));return {displayName:s.displayName,score:rounded(comparable.reduce((sum,g)=>sum+g.score,0)/comparable.length),observedGoalCount:s.goals.length,preliminaryGoalCount:comparable.filter(g=>g.state!=='综合评价').length,weakGoals:lowGoals(comparable)};}).sort((a,b)=>a.score-b.score||a.displayName.localeCompare(b.displayName,'zh'));
  const lowestTieCount=ranked.filter(s=>s.score===ranked[0].score).length;
  return {...base,status:'ok',lowestTieCount,returnedCount:Math.min(limit,ranked.length),omittedCount:Math.max(0,ranked.length-limit),students:ranked.slice(0,limit).map(s=>({...s,rank:ranked.findIndex(x=>x.score===s.score)+1})),message:'仅用于教师支持学习，不能给学生贴标签。证据不足者未参与比较；最低分并列时不应宣称唯一最低。'};
}
