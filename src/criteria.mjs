// 判据按教师隔离：公共底座只读，教师私有版本不可变。
// 历史作业按原冻结外键读取，不通过当前有效版本替换。
import { randomUUID } from 'node:crypto';

const now = () => new Date().toISOString();
const metadata = row => ({...row,visibility:row.owner_teacher_id===null?'public':'private'});
const criterion = row => row?metadata({...row,content:JSON.parse(row.content)}):null;
function requireTeacher(db,teacherId){
  if(typeof teacherId!=='string'||!db.prepare("SELECT 1 FROM users WHERE id=? AND role='teacher'").get(teacherId))throw new Error('须由教师创建');
}

export function createStandard(db, { title, source = '', content = '' }) {
  const row = { id: randomUUID(), title, source, content };
  db.prepare('INSERT INTO standards (id, title, source, content, created_at) VALUES (?,?,?,?,?)')
    .run(row.id, title, source, content, now());
  return row;
}

// ownerTeacherId omitted only in trusted local fixture/static import code.
// HTTP handlers always pass the authenticated teacher, never caller metadata.
export function createGoal(db, { unit, name, kind, standardId = null, ownerTeacherId = null }) {
  if (!['unit_target', 'observation'].includes(kind)) throw new Error('goal kind 不合法');
  if(ownerTeacherId!==null)requireTeacher(db,ownerTeacherId);
  const row = { id: randomUUID(), unit, name, kind, standard_id: standardId, owner_teacher_id:ownerTeacherId };
  db.prepare('INSERT INTO goals (id, unit, name, kind, standard_id, created_at,owner_teacher_id) VALUES (?,?,?,?,?,?,?)')
    .run(row.id, unit, name, kind, standardId, now(),ownerTeacherId);
  return metadata(row);
}

export function listGoals(db, unit, teacherId = null) {
  return db.prepare('SELECT * FROM goals WHERE unit=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?) ORDER BY created_at,id')
    .all(unit,teacherId).map(metadata);
}

export function canUseGoal(db,id,unit,teacherId) {
  if(id===undefined||id===null)return true;
  if(typeof id!=='string'||!id)return false;
  return !!db.prepare('SELECT 1 FROM goals WHERE id=? AND unit=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?)')
    .get(id,unit,teacherId);
}

export function canUseCriteria(db,id,scopeKey,teacherId) {
  if(id===undefined||id===null)return true;
  return !!db.prepare('SELECT 1 FROM criteria_versions WHERE id=? AND scope_key=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?)')
    .get(id,scopeKey,teacherId);
}

// New writes cannot propagate a forbidden historical binding. Existing
// published content is read via its authorized assignment and frozen IDs.
export function draftScopeIssue(db,draft,items,teacherId) {
  if(!canUseCriteria(db,draft.criteria_version_id,draft.unit,teacherId))return '此草稿冻结的判据不属于本人或公共基线，请另建草稿，不修改原冻结记录';
  if(items.some(i=>!canUseGoal(db,Object.hasOwn(i,'goal_id')?i.goal_id:i.goalId,draft.unit,teacherId)))
    return '题目目标不存在、非当前单元或无权使用，请先替换为本单元公共或本人目标';
  return null;
}

// Preserve global scope/version identity and gaps in old histories. New
// versions receive the authenticated creator as owner; append-only as before.
export function saveCriteria(db, { scopeKey, content, createdBy }) {
  if (!scopeKey) throw new Error('scopeKey 必填（如单元名或目标 id）');
  requireTeacher(db,createdBy);
  db.exec('BEGIN IMMEDIATE');
  try{
    const prev = db.prepare('SELECT MAX(version) AS v FROM criteria_versions WHERE scope_key = ?').get(scopeKey);
    const version = (prev?.v ?? 0) + 1;
    const row = { id: randomUUID(), scope_key: scopeKey, version, content, created_by: createdBy, owner_teacher_id:createdBy };
    db.prepare('INSERT INTO criteria_versions (id, scope_key, version, content, created_by, created_at,owner_teacher_id) VALUES (?,?,?,?,?,?,?)')
      .run(row.id, scopeKey, version, JSON.stringify(content ?? {}), createdBy, now(),createdBy);
    db.exec('COMMIT');
    return metadata({...row,content:content??{}});
  }catch(e){db.exec('ROLLBACK');throw e;}
}

// Unbound lookup defaults to public only. Historical frozen references may
// be read separately only through an already-authorized owning assignment.
export function getCriteriaVersion(db, id, teacherId = null) {
  return criterion(db.prepare('SELECT * FROM criteria_versions WHERE id=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?)').get(id,teacherId));
}

export function getCurrentCriteria(db, scopeKey, teacherId = null) {
  return criterion(db.prepare(
    'SELECT * FROM criteria_versions WHERE scope_key=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?) ORDER BY (owner_teacher_id IS NOT NULL) DESC,version DESC LIMIT 1',
  ).get(scopeKey,teacherId));
}

export function listCriteriaVersions(db, scopeKey, teacherId = null) {
  return db.prepare('SELECT * FROM criteria_versions WHERE scope_key=? AND (owner_teacher_id IS NULL OR owner_teacher_id=?) ORDER BY version')
    .all(scopeKey,teacherId).map(criterion);
}
