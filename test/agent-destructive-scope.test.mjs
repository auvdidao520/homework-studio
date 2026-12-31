import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';

function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role:'teacher', username:'t', displayName:'T', password:'pw' });
  const t2 = A.createUser(db, { role:'teacher', username:'t2', displayName:'T2', password:'pw' });
  const a = A.createClass(db,t.id,'A');
  const b = A.createClass(db,t.id,'B');
  A.importStudents(db,t.id,a.id,[{ username:'s', displayName:'S',password:'pw' }]);
  const d = createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
  const items = Array.from({length:8},(_,i)=>({prompt:'Question '+i,itemType:'fill',difficulty:'easy'}));
  const save = (title='Draft')=>d.dispatch(t,'homework_build','save_draft',{title,items},{classId:a.id}).draftId;
  return {db,t,t2,a,b,d,save};
}
test('draft deletion rejects same teacher wrong class and class reassignment; rollback preserves draft and items',()=>{
  const {db,t,t2,a,b,d,save}=fixture();
  const draftId=save();
  const remove=(ctx)=>d.dispatch(t,'homework_build','delete_draft',{draftId},ctx);
  assert.throws(()=>remove({classId:b.id}),{code:'forbidden'});
  db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(t2.id,a.id);
  assert.throws(()=>remove({}),{code:'forbidden'});
  assert.equal(db.prepare('SELECT count(*) AS n FROM draft_items WHERE draft_id=?').get(draftId).n,8);
  db.prepare('UPDATE classes SET teacher_id=? WHERE id=?').run(t.id,a.id);
  assert.equal(remove({classId:a.id}).deleted,true);
  db.close();
});
test('draft deletion cascades revision history and removes personal metadata, but not other drafts',()=>{
  const {db,t,a,d,save}=fixture();
  const draftId=save(), keep=save('Keep');
  db.prepare('INSERT INTO draft_revisions(draft_id,revision,snapshot,created_at) VALUES(?,?,?,?)').run(draftId,0,'{}',new Date().toISOString());
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('personal-draft:'+draftId,'{}');
  d.dispatch(t,'homework_build','delete_draft',{draftId},{classId:a.id});
  assert.equal(db.prepare('SELECT count(*) AS n FROM draft_revisions WHERE draft_id=?').get(draftId).n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM settings WHERE key=?').get('personal-draft:'+draftId).n,0);
  assert.ok(db.prepare('SELECT id FROM drafts WHERE id=?').get(keep));
  db.close();
});
test('close rejects wrong class even same teacher and is idempotent without altering frozen data',()=>{
  const {db,t,a,b,d,save}=fixture();
  const draftId=save();
  const {assignmentId}=d.dispatch(t,'homework_assign','publish',{draftId},{classId:a.id});
  const close=(cls)=>d.dispatch(t,'homework_assign','close',{assignmentId},{classId:cls.id});
  assert.throws(()=>close(b),{code:'forbidden'});
  assert.equal(db.prepare('SELECT status FROM assignments WHERE id=?').get(assignmentId).status,'published');
  assert.equal(close(a).status,'closed');
  assert.equal(close(a).status,'closed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM assignment_items WHERE assignment_id=?').get(assignmentId).n,8);
  db.close();
});