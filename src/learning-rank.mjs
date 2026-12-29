// Restricted, read-only, named synthetic classroom learning view for the teaching bridge.
// Reuse the same first-submission mastery engine as the teacher matrix.
import {learningForClass} from './learning.mjs';
import {latestSubmissionByStudent,latestEvidenceBySubmission} from './check.mjs';
import {canUseGoal} from './criteria.mjs';
import {isClassTeacher} from './accounts.mjs';
import {ToolError} from './tools/dispatch.mjs';
const fail=(message)=>{throw new ToolError('invalid_params',message)};
const name=s=>typeof s==='string'?s.normalize('NFKC').trim():'';
const crop=(s,n)=>String(s??'').slice(0,n);
const rounded=x=>Math.round(x*100)/100;
// If mastery targets differ, compare only the exact latest paper per variant.
// This is the existing local recommendation evidence rate, not a mastery score.
function recentPaperPerformance(db,actor,classId,students,limit,onlyName=null){
 const a=db.prepare("SELECT id,title,unit FROM assignments WHERE teacher_id=? AND class_id=? AND published_at IS NOT NULL ORDER BY published_at DESC,rowid DESC LIMIT 1").get(actor.id,classId);
 if(!a)return null;
 const latest=latestSubmissionByStudent(db,a.id),evidence=latestEvidenceBySubmission(db,a.id);
 const items=db.prepare('SELECT id,variant_key,goal_id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal,id').all(a.id);
 const names=new Map(students.map(s=>[s.id,s.displayName]));
 const groups=new Map(),goalNames=new Map();
 for(const r of db.prepare("SELECT r.student_id,r.variant_key FROM assignment_recipients r JOIN class_members cm ON cm.class_id=? AND cm.user_id=r.student_id JOIN users u ON u.id=r.student_id AND u.role='student' WHERE r.assignment_id=?").all(classId,a.id)){
   if(!names.has(r.student_id)||onlyName!==null&&names.get(r.student_id)!==onlyName)continue;
   if(!groups.has(r.variant_key))groups.set(r.variant_key,{variant:crop(r.variant_key,50),total:0,rows:[]});
   const group=groups.get(r.variant_key);group.total++;
   const sub=latest.get(r.student_id),paper=items.filter(i=>i.variant_key==='base'||i.variant_key===r.variant_key);
   if(!sub||paper.length<3)continue;
   const byItem=evidence.get(sub.id),counts={correct:0,partial:0,wrong:0},weak=new Map();let valid=true;
   for(const item of paper){
     const row=byItem?.get(item.id),verdict=row?.judgment?.verdict;
     if(!row?.answer?.text?.trim()||!Object.hasOwn(counts,verdict)){valid=false;break;}
     counts[verdict]++;
     if(verdict==='correct'||!item.goal_id)continue;
     if(!goalNames.has(item.goal_id)){
       const g=db.prepare('SELECT name,unit FROM goals WHERE id=?').get(item.goal_id);
       goalNames.set(item.goal_id,g&&canUseGoal(db,item.goal_id,a.unit,actor.id)?{name:crop(g.name,80),unit:crop(g.unit,80)}:null);
     }
     const g=goalNames.get(item.goal_id);if(!g)continue;
     const w=weak.get(item.goal_id)??{goal:g.name,unit:g.unit,wrong:0,partial:0};
     w[verdict]++;weak.set(item.goal_id,w);
   }
   if(valid)group.rows.push({displayName:names.get(r.student_id),score:rounded((counts.correct+counts.partial*.5)/paper.length*100),itemCount:paper.length,...counts,weakGoals:[...weak.values()].sort((x,y)=>(y.wrong+y.partial)-(x.wrong+x.partial)).slice(0,5)});
 }
 const all=[...groups.values()].sort((a,b)=>a.variant.localeCompare(b.variant));
 const assessed=all.reduce((n,g)=>n+g.rows.length,0),recipientCount=all.reduce((n,g)=>n+g.total,0);
 const base={basis:'latest_same_paper_performance',assignmentTitle:crop(a.title,120),unit:crop(a.unit,80),studentCount:onlyName===null?students.length:1,recipientCount,notRecipientCount:Math.max(0,(onlyName===null?students.length:1)-recipientCount),assessedCount:assessed,insufficientCount:recipientCount-assessed,method:'共同掌握目标不足，另按最近一次同卷答题表现比较：至少3题、整卷均已有有效判定；正确=1，部分正确=0.5，错误=0。仅同一卷面可比较，不是综合掌握度。'};
 if(onlyName!==null){
   const one=all.flatMap(g=>g.rows)[0];return {...base,status:one?'ok':'insufficient_evidence',student:one??null};
 }
 const comparable=all.filter(g=>g.rows.length>=2);
 if(!comparable.length)return {...base,status:'insufficient_comparable_evidence',students:[],message:'最近作业也没有至少两位同卷完整有效判定，不能可靠比较。'};
 const ranked=g=>g.rows.sort((a,b)=>a.score-b.score||a.displayName.localeCompare(b.displayName,'zh'));
 const rows=(g,n)=>{const sorted=ranked(g);return {variant:g.variant,recipientCount:g.total,assessedCount:sorted.length,insufficientCount:g.total-sorted.length,lowestTieCount:sorted.filter(s=>s.score===sorted[0].score).length,students:sorted.slice(0,n).map(s=>({...s,rank:sorted.findIndex(x=>x.score===s.score)+1}))};};
 if(all.length===1)return {...base,...rows(comparable[0],limit),status:'ok',mode:'ranking',message:'以下仅为本次同卷表现；证据不足不参评，并列时不声称唯一最低。'};
 const selected=comparable.slice(0,limit),perGroup=Math.max(1,Math.floor(limit/selected.length));
 return {...base,status:'ok',mode:'paper_groups',paperGroupCount:all.length,omittedGroupCount:all.length-selected.length,groups:selected.map(g=>rows(g,perGroup)),message:'不同卷面不横向排名；以下仅列出各可比卷面内的低表现，未展示者不代表掌握更好。'};
}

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
    const s=found[0];return {mode:'student',status:s.goals.length?'ok':'insufficient_evidence',method,student:{displayName:s.displayName,observedGoalCount:s.goals.length,preliminaryGoalCount:s.goals.filter(g=>g.state!=='综合评价').length,weakGoals:lowGoals(s.goals)},...(!s.goals.length&&!params.goalName?{recentPerformance:recentPaperPerformance(db,actor,classId,students,1,s.displayName)}:{})};
  }
  const assessed=students.filter(s=>s.goals.length>0);
  const common=assessed.length?assessed[0].goals.filter(g=>assessed.every(s=>s.goals.some(x=>x.goalId===g.goalId))).map(g=>g.goalId):[];
  const base={mode:'ranking',method,studentCount:students.length,assessedCount:assessed.length,insufficientCount:students.length-assessed.length,comparableGoalCount:common.length};
  if(assessed.length<2||!common.length){const fallback=!params.goalName?recentPaperPerformance(db,actor,classId,students,limit):null;return {...base,status:'insufficient_comparable_evidence',students:[],message:'没有足够共同目标和有效判定，不能可靠进行全班综合掌握度排名。',...(fallback?{recentPerformance:fallback}:{})};}
  const ranked=assessed.map(s=>{const comparable=s.goals.filter(g=>common.includes(g.goalId));return {displayName:s.displayName,score:rounded(comparable.reduce((sum,g)=>sum+g.score,0)/comparable.length),observedGoalCount:s.goals.length,preliminaryGoalCount:comparable.filter(g=>g.state!=='综合评价').length,weakGoals:lowGoals(comparable)};}).sort((a,b)=>a.score-b.score||a.displayName.localeCompare(b.displayName,'zh'));
  const lowestTieCount=ranked.filter(s=>s.score===ranked[0].score).length;
  return {...base,status:'ok',lowestTieCount,returnedCount:Math.min(limit,ranked.length),omittedCount:Math.max(0,ranked.length-limit),students:ranked.slice(0,limit).map(s=>({...s,rank:ranked.findIndex(x=>x.score===s.score)+1})),message:'仅用于教师支持学习，不能给学生贴标签。证据不足者未参与比较；最低分并列时不应宣称唯一最低。'};
}
