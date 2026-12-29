import {ToolError} from './tools/dispatch.mjs';
import {isClassTeacher} from './accounts.mjs';
import {curatedSeedForUnit,isCuratedSeed} from './question-bank.mjs';

const DIFFICULTIES=['基础','中等','困难'];
function validFilter(v,allowed) {
  return v===undefined||(Array.isArray(v)&&v.length>0&&v.length<=allowed.length&&
    new Set(v).size===v.length&&v.every(k=>allowed.includes(k)));
}
// Only exact, repository-reviewed fixtures ever cross the shared Core boundary.
// Teacher-authored or edited rows aren't trusted even if a DB marker is present.
export function trustedBankRows(db,unit) {
  const seed=curatedSeedForUnit(unit);
  if(!seed.length)return [];
  const rows=db.prepare('SELECT * FROM question_bank WHERE unit=? AND source=? AND owner_teacher_id IS NULL ORDER BY difficulty,prompt,id LIMIT 25').all(unit,seed[0].source);
  return rows.filter(isCuratedSeed).slice(0,24);
}

export function searchCuratedBank(ctx,params) {
  const {db,actor,classId}=ctx;
  if(!classId||!isClassTeacher(db,classId,actor.id)) throw new ToolError('forbidden','仅允许检索本人班级');
  if(!params||Object.keys(params).some(k=>!['assignmentId','difficulties','concepts'].includes(k))||typeof params.assignmentId!=='string'||!params.assignmentId||params.assignmentId.length>128||!validFilter(params.difficulties,DIFFICULTIES))
    throw new ToolError('invalid_params','只能指定本班历史作业');
  const assignment=db.prepare('SELECT unit FROM assignments WHERE id=? AND class_id=? AND teacher_id=?').get(params.assignmentId,classId,actor.id);
  if(!assignment) throw new ToolError('forbidden','作业不在已授权班级范围');
  const seed=curatedSeedForUnit(assignment.unit),concepts=[...new Set(seed.map(s=>s.concept))];
  if(!validFilter(params.concepts,concepts))throw new ToolError('invalid_params','知识点必须来自本次作业单元的可信题库');
  return {unit:assignment.unit,source:seed[0]?.source??'',availableConcepts:concepts,questions:trustedBankRows(db,assignment.unit)
    .filter(row=>(!params.difficulties||params.difficulties.includes(row.difficulty))&&(!params.concepts||params.concepts.includes(row.concept)))
    .map(row=>({
    bankId:row.id,prompt:row.prompt,itemType:row.item_type,difficulty:row.difficulty,concept:row.concept,examMethod:row.exam_method
  }))};
}