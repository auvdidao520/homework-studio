// 单库数据层（I-04）：整个平台只有一个 SQLite 库。
// 迁移按版本号顺序执行、可重复运行（已执行的跳过），记录在 schema_migrations。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const MIGRATIONS = [
  {
    version: 1,
    name: 'core-schema',
    sql: `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('teacher','student')),
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE classes (
      id TEXT PRIMARY KEY,
      teacher_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE class_members (
      class_id TEXT NOT NULL REFERENCES classes(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      PRIMARY KEY (class_id, user_id)
    );
    CREATE TABLE standards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE goals (
      id TEXT PRIMARY KEY,
      unit TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('unit_target','observation')),
      standard_id TEXT REFERENCES standards(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE criteria_versions (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      version INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE (scope_key, version)
    );
    CREATE TABLE drafts (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL REFERENCES classes(id),
      teacher_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL CHECK (mode IN ('by_goal','reinforcement','comprehensive')),
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
      quotas TEXT NOT NULL DEFAULT '{}',
      criteria_version_id TEXT REFERENCES criteria_versions(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE draft_items (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL REFERENCES drafts(id),
      ordinal INTEGER NOT NULL,
      variant_key TEXT NOT NULL DEFAULT 'base',
      prompt TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '',
      difficulty TEXT NOT NULL DEFAULT '',
      exam_method TEXT,
      goal_id TEXT REFERENCES goals(id),
      original_classification TEXT NOT NULL DEFAULT '{}',
      final_classification TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE assignments (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL REFERENCES classes(id),
      teacher_id TEXT NOT NULL REFERENCES users(id),
      draft_id TEXT REFERENCES drafts(id),
      title TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','closed')),
      criteria_version_id TEXT REFERENCES criteria_versions(id),
      revision_open INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
    CREATE TABLE assignment_items (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL REFERENCES assignments(id),
      ordinal INTEGER NOT NULL,
      variant_key TEXT NOT NULL DEFAULT 'base',
      prompt TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '',
      difficulty TEXT NOT NULL DEFAULT '',
      exam_method TEXT,
      goal_id TEXT REFERENCES goals(id),
      original_classification TEXT NOT NULL DEFAULT '{}',
      final_classification TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE assignment_recipients (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL REFERENCES assignments(id),
      student_id TEXT NOT NULL REFERENCES users(id),
      variant_key TEXT NOT NULL DEFAULT 'base',
      support TEXT NOT NULL DEFAULT '{}',
      UNIQUE (assignment_id, student_id)
    );
    CREATE TABLE submissions (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL REFERENCES assignments(id),
      student_id TEXT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL DEFAULT 'initial' CHECK (kind IN ('initial','revision')),
      hint_seen INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL
    );
    CREATE TABLE answers (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL REFERENCES submissions(id),
      assignment_item_id TEXT NOT NULL REFERENCES assignment_items(id),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (submission_id, assignment_item_id)
    );
    CREATE TABLE judgments (
      id TEXT PRIMARY KEY,
      answer_id TEXT NOT NULL REFERENCES answers(id),
      source TEXT NOT NULL CHECK (source IN ('auto','teacher')),
      verdict TEXT NOT NULL CHECK (verdict IN ('correct','wrong','partial','unjudgeable')),
      cause TEXT NOT NULL DEFAULT '',
      evidence_quote TEXT NOT NULL DEFAULT '',
      criteria_version_id TEXT REFERENCES criteria_versions(id),
      superseded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE corrections (
      id TEXT PRIMARY KEY,
      answer_id TEXT NOT NULL REFERENCES answers(id),
      teacher_id TEXT NOT NULL REFERENCES users(id),
      from_judgment_id TEXT REFERENCES judgments(id),
      verdict TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE ai_tasks (
      id TEXT PRIMARY KEY,
      answer_id TEXT NOT NULL UNIQUE REFERENCES answers(id),
      kind TEXT NOT NULL DEFAULT 'grade',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      teacher_id TEXT NOT NULL REFERENCES users(id),
      class_id TEXT REFERENCES classes(id),
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      attachments TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    `,
  },
  {
    version: 2,
    name: 'question_bank',
    sql: `
    CREATE TABLE question_bank (
      id TEXT PRIMARY KEY,
      unit TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      item_type TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      exam_method TEXT,
      created_at TEXT NOT NULL
    );
    `,
  },
  {
    version: 3,
    name: 'hint-field',
    sql: `
    ALTER TABLE draft_items ADD COLUMN hint TEXT NOT NULL DEFAULT '';
    ALTER TABLE assignment_items ADD COLUMN hint TEXT NOT NULL DEFAULT '';
    ALTER TABLE question_bank ADD COLUMN hint TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 4,
    name: 'due-date',
    sql: `
    ALTER TABLE assignments ADD COLUMN due_at TEXT;
    `,
  },
  {
    version: 5,
    name: 'notifications',
    sql: `
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      assignment_id TEXT,
      created_at TEXT NOT NULL,
      read_at TEXT
    );
    CREATE INDEX idx_notifications_user ON notifications(user_id, read_at);
    `,
  },
  {
    version: 6, name: 'vika-message-delivery',
    sql: `CREATE TABLE vika_jobs (
      id TEXT PRIMARY KEY REFERENCES messages(id), lease_until INTEGER NOT NULL DEFAULT 0,
      reply_id TEXT UNIQUE REFERENCES messages(id), reply TEXT, delivery_key TEXT, applied TEXT
    ); CREATE INDEX vika_pending ON vika_jobs(lease_until) WHERE reply IS NULL;`,
  },
  {
    version: 7, name: 'vika-tool-roundtrip',
    sql: `ALTER TABLE vika_jobs ADD COLUMN reply_event_id TEXT;
    ALTER TABLE vika_jobs ADD COLUMN reply_input TEXT;
    CREATE TABLE vika_tool_steps (
      event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES vika_jobs(id),
      ordinal INTEGER NOT NULL, delivery_key TEXT NOT NULL, call_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','done')),
      receipt_id TEXT UNIQUE NOT NULL, result_id TEXT UNIQUE NOT NULL,
      result_json TEXT, result_message_id TEXT UNIQUE REFERENCES messages(id),
      created_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0,
      UNIQUE(job_id,ordinal)
    );`,
  },
  {
    version: 8, name: 'draft-content-revisions',
    sql: `ALTER TABLE drafts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE draft_items ADD COLUMN reference_answer TEXT NOT NULL DEFAULT '';
      ALTER TABLE assignment_items ADD COLUMN reference_answer TEXT NOT NULL DEFAULT '';
      CREATE TABLE draft_revisions (
        draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(draft_id,revision)
      );`,
  },
  {
    version: 9,name:'student-submission-idempotency',
    sql:`ALTER TABLE submissions ADD COLUMN request_key TEXT;
      CREATE UNIQUE INDEX submission_request_key ON submissions(assignment_id,student_id,request_key) WHERE request_key IS NOT NULL;`,
  },
  {
    version:10,name:'teacher-confirmed-ai-proposals',
    sql:`CREATE TABLE ai_proposal_requests(
      job_id TEXT PRIMARY KEY REFERENCES vika_jobs(id),kind TEXT NOT NULL CHECK(kind IN ('revision','grading')),
      teacher_id TEXT NOT NULL REFERENCES users(id),class_id TEXT NOT NULL REFERENCES classes(id),target_id TEXT NOT NULL,
      base_version INTEGER NOT NULL,snapshot_hash TEXT NOT NULL,selected_ids TEXT NOT NULL,model_input TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','pending','confirmed','discarded','failed')),
      proposal_json TEXT,applied_json TEXT,created_at TEXT NOT NULL
    );
    CREATE INDEX ai_proposal_scope ON ai_proposal_requests(teacher_id,class_id,target_id,base_version,state);`,
  },
  {
    version:11,name:'synthetic-question-bank-metadata',
    sql:`ALTER TABLE question_bank ADD COLUMN reference_answer TEXT NOT NULL DEFAULT '';
      ALTER TABLE question_bank ADD COLUMN source TEXT NOT NULL DEFAULT '';
      ALTER TABLE question_bank ADD COLUMN concept TEXT NOT NULL DEFAULT '';`,
  },
  {
    version:12,name:'private-teacher-bank-ownership',
    sql:`ALTER TABLE question_bank ADD COLUMN owner_teacher_id TEXT REFERENCES users(id);
    CREATE INDEX question_bank_owner ON question_bank(owner_teacher_id);`,
  },
  {
    version:13,name:'recipient-recommendation-indices',
    sql:`CREATE INDEX idx_rec_source ON assignments(teacher_id,class_id,unit,published_at);
    CREATE INDEX idx_rec_submission ON submissions(assignment_id,student_id,received_at);
    CREATE INDEX idx_rec_items ON assignment_items(assignment_id,variant_key);
    CREATE INDEX idx_rec_judgment ON judgments(answer_id,source,created_at,superseded);`,
  },
  {
    version:14,name:'vika-queue-execution-lifecycle',
    sql:`ALTER TABLE vika_jobs ADD COLUMN first_delivered_at INTEGER;
    ALTER TABLE vika_jobs ADD COLUMN queue_expires_at INTEGER;
    ALTER TABLE vika_jobs ADD COLUMN terminal_state TEXT CHECK(terminal_state IN ('never_started','outcome_unknown'));
    ALTER TABLE vika_jobs ADD COLUMN terminal_at INTEGER;
    ALTER TABLE vika_jobs ADD COLUMN legacy_deadline_at INTEGER;
    ALTER TABLE vika_jobs ADD COLUMN local_stop_at INTEGER;
    -- Legacy unreplied jobs consumed the old 5-minute budget from creation.
    -- An old unclaimed job can be picked up only within its remaining old
    -- budget; first actual delivery is still real, but cannot extend it.
    UPDATE vika_jobs SET legacy_deadline_at=COALESCE(CAST(unixepoch((SELECT created_at FROM messages WHERE id=vika_jobs.id),'subsec')*1000 AS INTEGER),0)+300000
      WHERE reply IS NULL;
    UPDATE vika_jobs SET first_delivered_at=legacy_deadline_at-300000
      WHERE reply IS NULL AND (lease_until<>0 OR EXISTS(SELECT 1 FROM vika_tool_steps WHERE job_id=vika_jobs.id));
    UPDATE vika_jobs SET queue_expires_at=legacy_deadline_at
      WHERE reply IS NULL AND first_delivered_at IS NULL;
    UPDATE vika_jobs SET terminal_state='outcome_unknown',terminal_at=first_delivered_at+300000
      WHERE reply IS NULL AND first_delivered_at IS NOT NULL AND first_delivered_at+300000<=CAST(unixepoch('subsec')*1000 AS INTEGER);
    UPDATE vika_jobs SET terminal_state='never_started',terminal_at=queue_expires_at
      WHERE reply IS NULL AND first_delivered_at IS NULL AND queue_expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER);`,
  },

  {
    version:15,name:'teacher-criteria-goal-ownership',
    sql:`ALTER TABLE criteria_versions ADD COLUMN owner_teacher_id TEXT REFERENCES users(id);
      ALTER TABLE goals ADD COLUMN owner_teacher_id TEXT REFERENCES users(id);
      UPDATE criteria_versions SET owner_teacher_id=created_by
        WHERE EXISTS(SELECT 1 FROM users u WHERE u.id=criteria_versions.created_by AND u.role='teacher');
      CREATE INDEX idx_criteria_owner_scope ON criteria_versions(scope_key,owner_teacher_id,version);
      CREATE INDEX idx_goals_owner_unit ON goals(unit,owner_teacher_id);`,
  },
];

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
  );`);
  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export function listTables(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((r) => r.name);
}
