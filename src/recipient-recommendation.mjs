import { isClassTeacher } from './accounts.mjs';
import { getEffectiveJudgment } from './grading.mjs';
import { publishableVariants } from './variants.mjs';

// Local read-only heuristic; never called through the shared Core bridge.
// Difficulty is determined by each actual paper, not by arbitrary variant names.
const LEVEL = new Map([['基础',0],['中等',1],['困难',2]]);
export function recommendRecipients(db,teacherId,draftId) {
  const draft=db.prepare("SELECT * FROM drafts WHERE id=? AND teacher_id=? AND status='draft'").get(draftId,teacherId);
  if(!draft || !isClassTeacher(db,draft.class_id,teacherId)) return null;
  const members=db.prepare('SELECT user_id FROM class_members WHERE class_id=? ORDER BY user_id').all(draft.class_id);
  const items=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(draft.id);
  const variants=publishableVariants(items,JSON.parse(draft.quotas));
  const papers=variants.map(({variant,count})=>{
    const paper=items.filter(it=>it.variant_key==='base'||it.variant_key===variant);
    return {variantKey:variant,count,points:paper.every(it=>LEVEL.has(it.difficulty))?paper.reduce((n,it)=>n+LEVEL.get(it.difficulty),0)/count:null};
  }).sort((a,b)=>(a.points??Infinity)-(b.points??Infinity)||a.variantKey.localeCompare(b.variantKey));
  // Require three distinct, fully classified levels; don't make up meaning
  // in arbitrary A/B/C labels or choose silently among identical papers.
  const rankable=papers.length===3&&papers.every(p=>p.points!==null)&&papers[0].points<papers[1].points&&papers[1].points<papers[2].points;
  const source=draft.unit?.trim()?db.prepare(
    'SELECT id,title,published_at FROM assignments WHERE teacher_id=? AND class_id=? AND unit=? ORDER BY published_at DESC,rowid DESC LIMIT 1'
  ).get(teacherId,draft.class_id,draft.unit):null;
  const recommendations=members.map(({user_id:studentId})=>{
    const unknown=(reason,evidence=null)=>({studentId,variantKey:null,reason,evidence});
    if(!rankable)return unknown('当前稿件没有三个难度明确且不同的完整卷面');
    if(!source)return unknown('本班本单元尚无历史作业');
    const recipient=db.prepare('SELECT variant_key FROM assignment_recipients WHERE assignment_id=? AND student_id=?').get(source.id,studentId);
    if(!recipient)return unknown('未参与最近一次同单元作业');
    const latest=db.prepare('SELECT id FROM submissions WHERE assignment_id=? AND student_id=? ORDER BY received_at DESC,rowid DESC LIMIT 1').get(source.id,studentId);
    if(!latest)return unknown('最近一次同单元作业尚未提交');
    const assigned=db.prepare("SELECT id FROM assignment_items WHERE assignment_id=? AND (variant_key='base' OR variant_key=?)").all(source.id,recipient.variant_key);
    const evidence={correct:0,partial:0,wrong:0,unjudged:0,total:assigned.length};
    for(const item of assigned){
      const answer=db.prepare('SELECT id,text FROM answers WHERE submission_id=? AND assignment_item_id=?').get(latest.id,item.id);
      const verdict=answer?.text?.trim()?getEffectiveJudgment(db,answer.id)?.verdict:null;
      if(['correct','partial','wrong'].includes(verdict))evidence[verdict]++;
      else evidence.unjudged++;
    }
    if(evidence.total<3 || evidence.unjudged>0)return unknown('已判证据不足（至少三题且全部有效判定），请教师手动分配',evidence);
    const rate=(evidence.correct+evidence.partial*0.5)/evidence.total;
    const index=rate<0.5?0:rate>=0.8?2:1;
    return {studentId,variantKey:papers[index].variantKey,hints:index!==2,evidence,
      reason:index===0?'加强基础练习':index===1?'巩固与拓展':'尝试挑战练习'};
  });
  return {draftId:draft.id,revision:draft.revision,source:source?{...source}:null,rankable,papers,recommendations};
}
