// 看板成绩导出（I-35）：判定只看每名学生最近一份完整提交；
// 学情继续使用 learning 的首次正式作答口径。缺答不从历史轮次补齐。
import {latestSubmissionByStudent,latestEvidenceBySubmission} from './check.mjs';

export function csvEscape(v){
  const s=String(v??'');
  return /[",\r\n]/.test(s)?`"${s.replace(/"/g,'""')}"`:s;
}
// CSV quoting alone does not stop a spreadsheet interpreting formula cells.
// Prefix text cells only, including markers after invisible/space characters;
// numeric values use normal csvEscape and retain their sign.
export function csvTextEscape(v){
  let s=String(v??'');
  if(/^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(s)||/^[\p{Cc}\p{Cf}]/u.test(s))s="'"+s;
  return csvEscape(s);
}
function tallyForStudent(evidence,itemVariants,variantKey){
  const tally={correct:0,partial:0,wrong:0,unjudgeable:0,pending:0,blank:0};
  for(const [itemId,r] of evidence??[]){
    const variant=itemVariants.get(itemId);
    if(variant===undefined||(variant!=='base'&&variant!==variantKey))continue;
    if(!r.answer.text.trim()){tally.blank++;continue;}
    if(!r.judgment)tally.pending++;
    else if(Object.hasOwn(tally,r.judgment.verdict))tally[r.judgment.verdict]++;
  }
  return tally;
}
export function buildScoreCsv(db,{assignmentId,students,learning}){
  const itemVariants=new Map(db.prepare('SELECT id,variant_key FROM assignment_items WHERE assignment_id=?').all(assignmentId).map(r=>[r.id,r.variant_key]));
  const latest=latestSubmissionByStudent(db,assignmentId);
  const evidenceBySubmission=latestEvidenceBySubmission(db,assignmentId);
  // Preserve the learning matrix's first appearance order for goal columns.
  const goals=[],seen=new Set();
  for(const s of learning.students??[])for(const g of s.goals){
    if(!seen.has(g.goalId)){seen.add(g.goalId);goals.push(g);}
  }
  const learnByStudent=new Map((learning.students??[]).map(s=>[s.studentId,new Map(s.goals.map(g=>[g.goalId,g]))]));
  const header=['学生','提交状态','提交轮次','最近提交时间','达到要求','部分达到','未达到','暂无法判断','待判断','空白',...goals.map(g=>`参考分·${g.goalName}`)];
  const lines=[header.map(csvTextEscape).join(',')];
  for(const stu of students){
    const t=tallyForStudent(evidenceBySubmission.get(latest.get(stu.studentId)?.id),itemVariants,stu.variantKey??'base');
    const byGoal=learnByStudent.get(stu.studentId);
    lines.push([
      csvTextEscape(stu.displayName),csvTextEscape(stu.status==='received'?'已交':'未交'),
      csvEscape(stu.rounds),csvTextEscape(stu.latestReceivedAt??''),
      ...[t.correct,t.partial,t.wrong,t.unjudgeable,t.pending,t.blank].map(csvEscape),
      ...goals.map(g=>csvEscape(byGoal?.get(g.goalId)?.score??'')),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
