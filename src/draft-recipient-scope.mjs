import {ToolError} from './tools/dispatch.mjs';

const key=id=>'personal-draft:'+id;
export function validatePersonalStudent(db,teacherId,classId,studentId){
  if(typeof studentId!=='string'||!studentId||!db.prepare("SELECT 1 FROM class_members m JOIN users u ON u.id=m.user_id AND u.role='student' JOIN classes c ON c.id=m.class_id WHERE m.class_id=? AND m.user_id=? AND c.teacher_id=?").get(classId,studentId,teacherId))
    throw new ToolError('invalid_params','个人作业须绑定当前教师授权班级中的实际学生');
  return {studentId,classId,teacherId};
}
// Called inside the draft creation transaction; metadata is never derived from a title or model prose.
export function bindPersonalDraft(db,draftId,binding){
  const checked=validatePersonalStudent(db,binding.teacherId,binding.classId,binding.studentId);
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(key(draftId),JSON.stringify(checked));
}
export function personalDraftBinding(db,draft){
  const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key(draft.id));
  if(!row)return null;
  let binding;
  try{binding=JSON.parse(row.value);}catch{throw new ToolError('invalid_state','个人作业收件范围无效');}
  if(!binding||binding.teacherId!==draft.teacher_id||binding.classId!==draft.class_id)
    throw new ToolError('invalid_state','个人作业收件范围与草稿不一致');
  return validatePersonalStudent(db,binding.teacherId,binding.classId,binding.studentId);
}
export function restrictDraftRoster(db,draft,members){
  const binding=personalDraftBinding(db,draft);
  return binding?members.filter(m=>m.user_id===binding.studentId):members;
}
