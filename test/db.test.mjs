import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import { openDb, migrate, listTables, MIGRATIONS } from '../src/db.mjs';

const CORE_TABLES = ['users','sessions','classes','class_members','standards','goals',
  'criteria_versions','drafts','draft_items','assignments','assignment_items',
  'assignment_recipients','submissions','answers','judgments','corrections',
  'ai_tasks','conversations','messages','settings','schema_migrations'];

test('D1 迁移建出全部核心表', () => {
  const db = openDb(':memory:');
  const tables = listTables(db);
  for (const t of CORE_TABLES) assert.ok(tables.includes(t), `缺表 ${t}`);
  db.close();
});

test('D2 迁移可重复执行（幂等）', () => {
  const db = openDb(':memory:');
  migrate(db); migrate(db);
  const rows = db.prepare('SELECT version FROM schema_migrations').all();
  assert.equal(rows.length, MIGRATIONS.length);
  db.close();
});

test('D3 外键约束生效，核心行可写入', () => {
  const db = openDb(':memory:');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO users (id, role, username, display_name, password_hash, created_at) VALUES (?,?,?,?,?,?)')
    .run('u1', 'teacher', 't1', '教师', 'x', now);
  db.prepare('INSERT INTO classes (id, teacher_id, name, created_at) VALUES (?,?,?,?)')
    .run('c1', 'u1', '一班', now);
  assert.throws(() => db.prepare(
    'INSERT INTO classes (id, teacher_id, name, created_at) VALUES (?,?,?,?)',
  ).run('c2', 'nobody', '坏班', now));
  db.close();
});

test('旧 v7 草稿、已发布题目与提交升级到 v9 不改历史',()=>{
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
  for(const m of MIGRATIONS.filter(m=>m.version<=7)){
    db.exec(m.sql);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version,m.name,'old');
  }
  db.exec(`
    INSERT INTO users(id,role,username,display_name,password_hash,created_at) VALUES ('t','teacher','t','teacher','pw','old'),('s','student','s','student','pw','old');
    INSERT INTO classes(id,teacher_id,name,created_at) VALUES ('c','t','class','old');
    INSERT INTO drafts(id,class_id,teacher_id,title,mode,status,created_at,updated_at) VALUES ('d','c','t','old draft','by_goal','published','old','old');
    INSERT INTO draft_items(id,draft_id,ordinal,prompt,hint) VALUES ('di','d',1,'original question','original hint');
    INSERT INTO assignments(id,class_id,teacher_id,draft_id,title,created_at,published_at) VALUES ('a','c','t','d','old assignment','old','old');
    INSERT INTO assignment_items(id,assignment_id,ordinal,prompt,hint) VALUES ('ai','a',1,'original question','original hint');
    INSERT INTO assignment_recipients(id,assignment_id,student_id) VALUES ('ar','a','s');
    INSERT INTO submissions(id,assignment_id,student_id,received_at) VALUES ('sub','a','s','old');
    INSERT INTO answers(id,submission_id,assignment_item_id,text,created_at) VALUES ('ans','sub','ai','old answer','old');
  `);
  migrate(db);migrate(db);
  assert.equal(db.prepare('SELECT revision FROM drafts WHERE id=?').get('d').revision,0);
  assert.equal(db.prepare('SELECT reference_answer FROM assignment_items WHERE id=?').get('ai').reference_answer,'');
  assert.equal(db.prepare('SELECT hint FROM assignment_items WHERE id=?').get('ai').hint,'original hint');
  assert.equal(db.prepare('SELECT request_key FROM submissions WHERE id=?').get('sub').request_key,null);
  assert.equal(db.prepare('SELECT text FROM answers WHERE id=?').get('ans').text,'old answer');
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');db.close();
});