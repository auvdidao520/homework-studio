import {ToolError} from './tools/dispatch.mjs';
import {isClassTeacher} from './accounts.mjs';
import {PYTHON_NESTED_LOOP_SEED,PYTHON_BANK_SOURCE as SOURCE,PYTHON_BANK_UNIT as SEED_UNIT} from './question-bank.mjs';

const DIFFICULTIES=['基础','中等','困难'];
const CONCEPTS=[...new Set(PYTHON_NESTED_LOOP_SEED.map(s=>s.concept))];
function validFilter(v,allowed) {
  return v===undefined||(Array.isArray(v)&&v.length>0&&v.length<=allowed.length&&
    new Set(v).size===v.length&&v.every(k=>allowed.includes(k)));
}
// Only exact, repository-reviewed fixtures ever cross the shared Core boundary.
// Teacher-authored or edited rows aren't trusted even if a DB marker is present.
export function trustedBankRows(db,unit) {
  if(unit!==SEED_UNIT) return [];
  const rows=db.prepare('SELECT id,unit,prompt,item_type,difficulty,exam_method,hint,reference_answer,concept FROM question_bank WHERE unit=? AND source=? ORDER BY difficulty,prompt,id LIMIT 25').all(unit,SOURCE);
  return rows.filter(row=>PYTHON_NESTED_LOOP_SEED.some(s=>
    s.unit===row.unit&&s.prompt===row.prompt&&s.itemType===row.item_type&&s.difficulty===row.difficulty&&
    (s.examMethod??null)===row.exam_method&&(s.hint??'')===row.hint&&(s.referenceAnswer??'')===row.reference_answer&&s.concept===row.concept))
    .slice(0,24);
}

export function searchCuratedBank(ctx,params) {
  const {db,actor,classId}=ctx;
  if(!classId||!isClassTeacher(db,classId,actor.id)) throw new ToolError('forbidden','仅允许检索本人班级');
  if(!params||Object.keys(params).some(k=>!['assignmentId','difficulties','concepts'].includes(k))||typeof params.assignmentId!=='string'||!params.assignmentId||params.assignmentId.length>128||!validFilter(params.difficulties,DIFFICULTIES)||!validFilter(params.concepts,CONCEPTS))
    throw new ToolError('invalid_params','只能指定本班历史作业');
  const assignment=db.prepare('SELECT unit FROM assignments WHERE id=? AND class_id=? AND teacher_id=?').get(params.assignmentId,classId,actor.id);
  if(!assignment) throw new ToolError('forbidden','作业不在已授权班级范围');
  return {unit:assignment.unit,source:SOURCE,questions:trustedBankRows(db,assignment.unit)
    .filter(row=>(!params.difficulties||params.difficulties.includes(row.difficulty))&&(!params.concepts||params.concepts.includes(row.concept)))
    .map(row=>({
    bankId:row.id,prompt:row.prompt,itemType:row.item_type,difficulty:row.difficulty,concept:row.concept,examMethod:row.exam_method
  }))};
}