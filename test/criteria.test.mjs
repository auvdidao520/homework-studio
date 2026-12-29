import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';

test('C1 保存判据生成新版本，旧版本内容不变', () => {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw' });
  const v1 = C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const v2 = C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整', '写检验'] }, createdBy: t.id });
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.deepEqual(C.getCriteriaVersion(db, v1.id,t.id).content, { rules: ['列式完整'] });
  assert.equal(C.getCurrentCriteria(db, '一元一次方程',t.id).version, 2);
  assert.equal(C.listCriteriaVersions(db, '一元一次方程',t.id).length, 2);
  db.close();
});

test('C2 不同 scope 版本各自独立；目标与课标可建可查', () => {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw' });
  const std = C.createStandard(db, { title: '义务教育数学课程标准', source: '2022 年版', content: '……' });
  const g = C.createGoal(db, { unit: '一元一次方程', name: '列式', kind: 'observation', standardId: std.id });
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { a: 1 }, createdBy: t.id });
  C.saveCriteria(db, { scopeKey: '几何初步', content: { b: 2 }, createdBy: t.id });
  assert.equal(C.getCurrentCriteria(db, '几何初步',t.id).version, 1);
  assert.deepEqual(C.listGoals(db, '一元一次方程').map((x) => x.id), [g.id]);
  db.close();
});
