import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';

function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw' });
  const cls = A.createClass(db, t.id, '一班');
  const students = A.importStudents(db, t.id, cls.id, [
    { username: 's1', displayName: '学生甲', password: 'pw' },
    { username: 's2', displayName: '学生乙', password: 'pw' },
  ]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['v1'] }, createdBy: t.id });
  const d = createDispatcher({ db, handlers: [buildHandlers(), assignHandlers()] });
  const items = Array.from({ length: 12 }, (_, i) => ({
    prompt: `题 ${i + 1}`, itemType: '解答', difficulty: '基础',
    variantKey: i<8 ? 'base' : 'support',
  }));
  const draft = d.dispatch(t, 'homework_build', 'save_draft',
    { title: '方程练习', unit: '一元一次方程', items }, { classId: cls.id });
  return { db, t, cls, students, d, draft };
}

test('S1 publish 冻结：发布后改判据、改草稿题，已发布作业不变', () => {
  const { db, t, cls, students, d, draft } = fixture();
  const pub = d.dispatch(t, 'homework_assign', 'publish', {
    draftId: draft.draftId,
    recipients: [
      { studentId: students[0].id, variantKey: 'base' },
      { studentId: students[1].id, variantKey: 'support', support: { hints: true } },
    ],
  }, { classId: cls.id });
  assert.equal(pub.recipientCount, 2);
  // 发布后：判据升 v2、草稿题面被直接改
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['v2'] }, createdBy: t.id });
  db.prepare('UPDATE draft_items SET prompt = ? WHERE draft_id = ?').run('被改掉的题面', draft.draftId);
  const frozen = db.prepare('SELECT * FROM assignments WHERE id = ?').get(pub.assignmentId);
  const v1 = db.prepare('SELECT content FROM criteria_versions WHERE id = ?').get(frozen.criteria_version_id);
  assert.deepEqual(JSON.parse(v1.content), { rules: ['v1'] });
  const prompts = db.prepare('SELECT prompt FROM assignment_items WHERE assignment_id = ?').all(pub.assignmentId);
  assert.ok(prompts.every((p) => p.prompt !== '被改掉的题面'));
  const rec = db.prepare('SELECT * FROM assignment_recipients WHERE assignment_id = ? AND student_id = ?')
    .get(pub.assignmentId, students[1].id);
  assert.deepEqual(JSON.parse(rec.support), { hints: true });
});

test('S2 重复发布被拒；非班级成员不能作收件人；多变体缺映射被拒', () => {
  const { t, cls, students, d, draft } = fixture();
  const ctx = { classId: cls.id };
  assert.throws(() => d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, ctx), /显式/);
  assert.throws(() => d.dispatch(t, 'homework_assign', 'publish',
    { draftId: draft.draftId, recipients: [{ studentId: 'outsider', variantKey: 'base' }] }, ctx), /成员/);
  d.dispatch(t, 'homework_assign', 'publish',
    { draftId: draft.draftId, recipients: [{ studentId: students[0].id, variantKey: 'base' }] }, ctx);
  assert.throws(() => d.dispatch(t, 'homework_assign', 'publish',
    { draftId: draft.draftId, recipients: [{ studentId: students[0].id, variantKey: 'base' }] }, ctx), /重复发布/);
});

test('S3 status 给出应交/已交/未交；close 后状态关闭', () => {
  const { t, cls, students, d, draft } = fixture();
  const ctx = { classId: cls.id };
  const pub = d.dispatch(t, 'homework_assign', 'publish',
    { draftId: draft.draftId, recipients: students.map((s) => ({ studentId: s.id, variantKey: 'base' })) }, ctx);
  const st = d.dispatch(t, 'homework_assign', 'status', { assignmentId: pub.assignmentId }, ctx);
  assert.equal(st.recipientCount, 2);
  assert.equal(st.submittedCount, 0);
  assert.equal(st.pending.length, 2);
  const cl = d.dispatch(t, 'homework_assign', 'close', { assignmentId: pub.assignmentId }, ctx);
  assert.equal(cl.status, 'closed');
});
