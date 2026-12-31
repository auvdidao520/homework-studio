import { isClassTeacher } from './accounts.mjs';
import {restrictDraftRoster} from './draft-recipient-scope.mjs';

import { publishableVariants } from './variants.mjs';

// Local read-only heuristic; never called through the shared Core bridge.
// Difficulty is determined by each actual paper, not by arbitrary variant names.
const LEVEL = new Map([['基础',0],['中等',1],['困难',2]]);
// Match JavaScript String.prototype.trim(), including NBSP, IDEOGRAPHIC SPACE
// and BOM. SQL's single-argument trim() would misclassify those blank answers.
// Embedded NUL is malformed answer evidence; exclude it on all runtimes.
// Node's SQLite text reader has differed across versions in NUL handling.
const TRIM_CHARS='\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

// Single scoped SQL call regardless of recipient count. No unbounded IN()
// parameters or answer text leave SQLite. Teacher judgments always win, even
// if superseded; otherwise choose only unsuperseded auto, preserving rowid ties
// exactly as getEffectiveJudgment does.
function batchEvidence(db,classId,assignmentId){
  const rows=db.prepare(`
    WITH recipients AS (
      SELECT r.student_id,r.variant_key
      FROM assignment_recipients r JOIN class_members m
        ON m.user_id=r.student_id AND m.class_id=?
      WHERE r.assignment_id=?
    ),
    recent AS (
      SELECT s.id,s.student_id,ROW_NUMBER() OVER (
        PARTITION BY s.student_id ORDER BY s.received_at DESC,s.rowid DESC
      ) as rn
      FROM submissions s JOIN recipients r ON r.student_id=s.student_id
      WHERE s.assignment_id=?
    ),
    evidence AS MATERIALIZED (
      SELECT r.student_id,s.id AS submission_id,i.id AS item_id,
        CASE WHEN a.text IS NOT NULL AND instr(a.text,char(0))=0 AND trim(a.text,?)<>'' THEN COALESCE(
          (SELECT j.verdict FROM judgments j WHERE j.answer_id=a.id AND j.source='teacher'
            ORDER BY j.created_at DESC,j.rowid DESC LIMIT 1),
          (SELECT j.verdict FROM judgments j WHERE j.answer_id=a.id AND j.source='auto' AND j.superseded=0
            ORDER BY j.created_at DESC,j.rowid DESC LIMIT 1)
        ) END AS verdict
      FROM recipients r LEFT JOIN recent s ON s.student_id=r.student_id AND s.rn=1
      LEFT JOIN assignment_items i ON i.assignment_id=? AND (i.variant_key='base' OR i.variant_key=r.variant_key)
      LEFT JOIN answers a ON a.submission_id=s.id AND a.assignment_item_id=i.id
    )
    SELECT student_id,submission_id,COUNT(item_id) AS total,
      SUM(CASE WHEN verdict='correct' THEN 1 ELSE 0 END) AS correct,
      SUM(CASE WHEN verdict='partial' THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN verdict='wrong' THEN 1 ELSE 0 END) AS wrong
    FROM evidence GROUP BY student_id,submission_id
  `).all(classId,assignmentId,assignmentId,TRIM_CHARS,assignmentId);
  return new Map(rows.map(row=>[row.student_id,row]));
}

export function recommendRecipients(db,teacherId,draftId,{allowAnyOrdered=false}={}) {
  const draft=db.prepare("SELECT * FROM drafts WHERE id=? AND teacher_id=? AND status='draft'").get(draftId,teacherId);
  if(!draft || !isClassTeacher(db,draft.class_id,teacherId)) return null;
  const members=restrictDraftRoster(db,draft,db.prepare('SELECT m.user_id FROM class_members m JOIN users u ON u.id=m.user_id AND u.role=\'student\' WHERE class_id=? ORDER BY m.user_id').all(draft.class_id));
  const items=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(draft.id);
  const variants=publishableVariants(items,JSON.parse(draft.quotas));
  const papers=variants.map(({variant,count})=>{
    const paper=items.filter(it=>it.variant_key==='base'||it.variant_key===variant);
    return {variantKey:variant,count,points:paper.every(it=>LEVEL.has(it.difficulty))?paper.reduce((n,it)=>n+LEVEL.get(it.difficulty),0)/count:null};
  }).sort((a,b)=>(a.points??Infinity)-(b.points??Infinity)||a.variantKey.localeCompare(b.variantKey));
  // Require three distinct, fully classified levels; don't make up meaning
  // in arbitrary A/B/C labels or choose silently among identical papers.
  const rankable=(allowAnyOrdered?papers.length>=2:papers.length===3)&&papers.every((p,i)=>p.points!==null&&(i===0||papers[i-1].points<p.points));
  const source=draft.unit?.trim()?db.prepare(
    'SELECT id,title,published_at FROM assignments WHERE teacher_id=? AND class_id=? AND unit=? ORDER BY published_at DESC,rowid DESC LIMIT 1'
  ).get(teacherId,draft.class_id,draft.unit):null;
  const evidenceByStudent=rankable&&source?batchEvidence(db,draft.class_id,source.id):new Map();
  const recommendations=members.map(({user_id:studentId})=>{
    const unknown=(reason,evidence=null)=>({studentId,variantKey:null,reason,evidence});
    if(!rankable)return unknown('当前稿件没有三个难度明确且不同的完整卷面');
    if(!source)return unknown('本班本单元尚无历史作业');
    const previous=evidenceByStudent.get(studentId);
    if(!previous)return unknown('未参与最近一次同单元作业');
    if(!previous.submission_id)return unknown('最近一次同单元作业尚未提交');
    const evidence={correct:previous.correct,partial:previous.partial,wrong:previous.wrong,
      unjudged:previous.total-previous.correct-previous.partial-previous.wrong,total:previous.total};
    if(evidence.total<3 || evidence.unjudged>0)return unknown('已判证据不足（至少三题且全部有效判定），请教师手动分配',evidence);
    const rate=(evidence.correct+evidence.partial*0.5)/evidence.total;
    const index=rate<0.5?0:rate>=0.8?papers.length-1:papers.length===2?0:Math.min(papers.length-2,1+Math.floor((rate-0.5)/0.3*(papers.length-2)));
    return {studentId,variantKey:papers[index].variantKey,hints:index!==papers.length-1,evidence,
      reason:index===0?'加强基础练习':index===papers.length-1?'尝试挑战练习':'巩固与拓展'};
  });
  return {draftId:draft.id,revision:draft.revision,source:source?{...source}:null,rankable,papers,recommendations};
}
