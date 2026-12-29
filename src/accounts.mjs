// 账号体系（I-05）：教师/学生同一张 users 表；密码 scrypt 哈希；
// 会话令牌只存哈希、可吊销、可过期、落库（重启不掉登录）；权限以服务端为准。
import { randomUUID, randomBytes, scryptSync, createHash, timingSafeEqual } from 'node:crypto';

const now = () => new Date().toISOString();
const id = () => randomUUID();

function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function checkPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored).split(':');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

const tokenHash = (token) => createHash('sha256').update(String(token)).digest('hex');

export function createUser(db, { role, username, displayName, password }) {
  if (!['teacher', 'student'].includes(role)) throw new Error('role 必须是 teacher 或 student');
  if (!username || !displayName || !password) throw new Error('username/displayName/password 必填');
  const user = { id: id(), role, username, display_name: displayName };
  db.prepare('INSERT INTO users (id, role, username, display_name, password_hash, created_at) VALUES (?,?,?,?,?,?)')
    .run(user.id, role, username, displayName, hashPassword(password), now());
  return user;
}

export function listTeachers(db) {
  return db.prepare(
    "SELECT id, username, display_name, created_at FROM users WHERE role = 'teacher' ORDER BY created_at, username",
  ).all();
}

export function verifyCredentials(db, username, password) {
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!row || !checkPassword(password, row.password_hash)) return null;
  return { id: row.id, role: row.role, username: row.username, display_name: row.display_name };
}

export function createSession(db, userId, { ttlMs = 7 * 24 * 3600 * 1000 } = {}) {
  const token = randomBytes(32).toString('base64url');
  const t = now();
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(id(), userId, tokenHash(token), t, new Date(Date.now() + ttlMs).toISOString());
  return token;
}

export function authenticate(db, token) {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.id, u.role, u.username, u.display_name FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
  ).get(tokenHash(token), now());
  return row ?? null;
}

export function revokeSession(db, token) {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?').run(now(), tokenHash(token));
}

export function resetPassword(db,userId,newPassword,{expectedRole=null}={}){
  const passwordHash=hashPassword(newPassword);
  db.exec('BEGIN IMMEDIATE');
  try{
    const updated=expectedRole===null
      ?db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash,userId)
      :db.prepare('UPDATE users SET password_hash=? WHERE id=? AND role=?').run(passwordHash,userId,expectedRole);
    if(expectedRole!==null&&updated.changes!==1){db.exec('ROLLBACK');return false;}
    db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(),userId);
    db.exec('COMMIT');
    return true;
  }catch(e){db.exec('ROLLBACK');throw e;}
}

// Student password reset has its own authorization boundary. Keep the
// general resetPassword helper available for unrelated authorized flows.
export function resetStudentPassword(db, teacherId, studentId, newPassword) {
  const owned = db.prepare(
    `SELECT 1 FROM class_members m
     JOIN classes c ON c.id = m.class_id
     JOIN users u ON u.id = m.user_id
     WHERE m.user_id = ? AND c.teacher_id = ? AND u.role = 'student' LIMIT 1`,
  ).get(studentId, teacherId);
  if (!owned) return false;
  if (typeof newPassword !== 'string' || newPassword.length < 4) throw new Error('新密码至少 4 位');
  return resetPassword(db,studentId,newPassword,{expectedRole:'student'});
}

export function createClass(db, teacherId, name) {
  const teacher = db.prepare('SELECT role FROM users WHERE id = ?').get(teacherId);
  if (!teacher || teacher.role !== 'teacher') throw new Error('只有教师能建班');
  const cls = { id: id(), teacher_id: teacherId, name };
  db.prepare('INSERT INTO classes (id, teacher_id, name, created_at) VALUES (?,?,?,?)')
    .run(cls.id, teacherId, name, now());
  return cls;
}

export function isClassTeacher(db, classId, userId) {
  return !!db.prepare('SELECT 1 FROM classes WHERE id = ? AND teacher_id = ?').get(classId, userId);
}

export function isClassMember(db, classId, userId) {
  return !!db.prepare('SELECT 1 FROM class_members WHERE class_id = ? AND user_id = ?').get(classId, userId);
}

function requireClassTeacher(db, classId, teacherId) {
  if (!isClassTeacher(db, classId, teacherId)) throw new Error('无权操作该班级');
}

export function importStudents(db, teacherId, classId, students) {
  requireClassTeacher(db, classId, teacherId);
  const created = [];
  const insertMember = db.prepare('INSERT OR IGNORE INTO class_members (class_id, user_id) VALUES (?,?)');
  db.exec('BEGIN');
  try {
    for (const s of students) {
      // Only these fields belong to student registration. A caller cannot
      // override the student role, even outside the HTTP validation boundary.
      const { username, displayName, password } = s;
      const user = createUser(db, { username, displayName, password, role: 'student' });
      insertMember.run(classId, user.id);
      created.push(user);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return created;
}

export function addExistingStudent(db, teacherId, classId, studentId) {
  requireClassTeacher(db, classId, teacherId);
  const stu = db.prepare('SELECT role FROM users WHERE id = ?').get(studentId);
  if (!stu || stu.role !== 'student') throw new Error('目标用户不是学生');
  db.prepare('INSERT OR IGNORE INTO class_members (class_id, user_id) VALUES (?,?)').run(classId, studentId);
}

export function listClassStudents(db, teacherId, classId) {
  requireClassTeacher(db, classId, teacherId);
  return db.prepare(
    `SELECT u.id, u.username, u.display_name FROM class_members m
     JOIN users u ON u.id = m.user_id WHERE m.class_id = ? ORDER BY u.display_name`,
  ).all(classId);
}

export function listTeacherClasses(db, teacherId) {
  return db.prepare('SELECT * FROM classes WHERE teacher_id = ? ORDER BY created_at').all(teacherId);
}

export function listStudentClasses(db, studentId) {
  return db.prepare(
    `SELECT c.* FROM class_members m JOIN classes c ON c.id = m.class_id
     WHERE m.user_id = ? ORDER BY c.created_at`,
  ).all(studentId);
}
