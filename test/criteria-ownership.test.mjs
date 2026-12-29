import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openDb,migrate,MIGRATIONS} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import {createAppServer} from '../src/server.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {checkHandlers} from '../src/check.mjs';
import {gradingHandlers} from '../src/grading.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {executeWorkflow} from '../src/vika-workflow.mjs';

const UNIT='Shared Unit';
const props=(goalId)=>Array.from({length:8},(_,i)=>({prompt:'synthetic question '+i,itemType:'解答',difficulty:'基础',variantKey:'base',goalId}));
const viewItems=(rows,goalId)=>rows.map(it=>({id:it.id,prompt:it.prompt,itemType:it.item_type,difficulty:it.difficulty,variantKey:it.variant_key,goalId}));
function people(db){
  const teachers=['a','b','c'].map(username=>A.createUser(db,{role:'teacher',username,displayName:username,password:'pw'}));
  const classes=teachers.map(t=>A.createClass(db,t.id,'class-'+t.username));
  const students=teachers.map((t,i)=>A.importStudents(db,t.id,classes[i].id,[{username:'s'+i,displayName:'student '+i,password:'pw'}])[0]);
  return {teachers,classes,students};
}
async function fixture(t){
  const db=openDb(':memory:');const p=people(db);
  const server=createAppServer({db,vika:null});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close()});
  const base='http://127.0.0.1:'+server.address().port;
  const tokens=p.teachers.map(u=>A.createSession(db,u.id));
  async function call(i,path,method='GET',body){
    const r=await fetch(base+path,{method,headers:{authorization:'Bearer '+tokens[i],'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:r.status,data:await r.json()};
  }
  const save=(i,goalId)=>call(i,'/api/teacher/drafts','POST',{title:'synthetic draft',classId:p.classes[i].id,unit:UNIT,items:props(goalId)});
  const criteria=(i)=>call(i,'/api/teacher/criteria?unit='+encodeURIComponent(UNIT));
  return {db,...p,call,save,criteria};
}
test('同单元三教师：公共基线 fallback，私有判据/目标仅本人可见，POST不可伪造owner/public',async t=>{
  const f=await fixture(t),[a,b,c]=f.teachers;
  f.db.prepare('INSERT INTO criteria_versions(id,scope_key,version,content,created_by,created_at) VALUES(?,?,?,?,?,?)')
    .run('public-v',UNIT,1,'{"public":true}',f.students[0].id,'old');
  const old=C.createGoal(f.db,{unit:UNIT,name:'public goal',kind:'observation'});
  const aa=await f.call(0,'/api/teacher/criteria','POST',{unit:UNIT,content:{a:'private'}});
  const bb=await f.call(1,'/api/teacher/criteria','POST',{unit:UNIT,content:{b:'private'}});
  assert.equal(aa.status,200);assert.equal(bb.status,200);
  const va=aa.data.criteria,vb=bb.data.criteria;
  assert.equal(va.owner_teacher_id,a.id);assert.equal(vb.owner_teacher_id,b.id);
  const ga=(await f.call(0,'/api/teacher/goals','POST',{unit:UNIT,name:'private A',kind:'observation'})).data.goal;
  const gb=(await f.call(1,'/api/teacher/goals','POST',{unit:UNIT,name:'private B',kind:'observation'})).data.goal;
  for(const [i,v,g] of [[0,va,ga],[1,vb,gb]]){
    const r=(await f.criteria(i)).data;
    assert.equal(r.current.id,v.id);
    assert.equal(r.current.visibility,'private');
    assert.deepEqual(r.versions.map(x=>x.id),['public-v',v.id]);
    assert.deepEqual(new Set(r.goals.map(x=>x.id)),new Set([old.id,g.id]));
  }
  const fallback=(await f.criteria(2)).data;
  assert.equal(fallback.current.id,'public-v');assert.equal(fallback.current.visibility,'public');
  assert.deepEqual(fallback.goals.map(x=>x.id),[old.id]);
  assert.equal(C.getCriteriaVersion(f.db,va.id,b.id),null);
  assert.equal(C.getCriteriaVersion(f.db,va.id),null);
  for(const payload of [{owner_teacher_id:null},{ownerTeacherId:b.id},{createdBy:b.id},{visibility:'public'},{role:'admin'}]){
    assert.equal((await f.call(0,'/api/teacher/criteria','POST',{unit:UNIT,content:{},...payload})).status,400);
    assert.equal((await f.call(0,'/api/teacher/goals','POST',{unit:UNIT,name:'fake',kind:'observation',...payload})).status,400);
  }
  // Later private B version cannot replace A's current frozen criterion.
  assert.equal((await f.save(0,ga.id)).status,200);
  const draft=f.db.prepare('SELECT criteria_version_id FROM drafts WHERE teacher_id=?').get(a.id);
  assert.equal(draft.criteria_version_id,va.id);
  assert.equal((await f.save(0,gb.id)).status,400);
  const otherUnit=C.createGoal(f.db,{unit:'DIFFERENT',name:'public but wrong unit',kind:'observation'});
  assert.equal((await f.save(0,otherUnit.id)).status,400);
  assert.equal((await f.save(0,old.id)).status,200);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM drafts WHERE teacher_id=?').get(a.id).n,2);
  assert.equal(C.listGoals(f.db,UNIT,c.id).length,1);
});
test('旧冻结草稿仍可读；非法判据禁止新修订/发布，非法目标须在同单元合法替换',async t=>{
  const f=await fixture(t),[a,b]=f.teachers;
  const pub=C.createGoal(f.db,{unit:UNIT,name:'shared',kind:'observation'});
  const foreign=C.createGoal(f.db,{unit:UNIT,name:'B secret goal',kind:'observation',ownerTeacherId:b.id});
  const v=C.saveCriteria(f.db,{scopeKey:UNIT,content:{secret:true},createdBy:b.id});
  const created=(await f.save(0,pub.id)).data.draftId;
  const route='/api/teacher/drafts/'+created;
  const edit=(r,goalId)=>({expectedRevision:r.data.draft.revision,title:r.data.draft.title,items:viewItems(r.data.items,goalId)});
  // Simulate persisted pre-isolation freeze (no write path can create it now).
  f.db.prepare('UPDATE drafts SET criteria_version_id=? WHERE id=?').run(v.id,created);
  const legacy=await f.call(0,route);
  assert.equal(legacy.status,200);assert.equal(legacy.data.draft.criteria_version_id,v.id);assert.equal(legacy.data.criteriaLocked,true);assert.equal(legacy.data.publishableVariants.length,0);
  assert.equal((await f.call(1,route)).status,403);
  const revision=await f.call(0,route,'PUT',edit(legacy,pub.id));
  assert.equal(revision.status,400);assert.match(revision.data.error,/另建草稿/);
  assert.equal((await f.call(0,route+'/publish','POST',{})).status,400);
  assert.equal((await f.call(0,route+'/preview-publish','POST',{recipients:[{studentId:f.students[0].id,variantKey:'base',support:{hints:true}}]})).status,400);
  assert.equal(f.db.prepare('SELECT criteria_version_id FROM drafts WHERE id=?').get(created).criteria_version_id,v.id);
  const ownDraft=(await f.save(0,pub.id)).data.draftId,path='/api/teacher/drafts/'+ownDraft;
  f.db.prepare('UPDATE draft_items SET goal_id=? WHERE draft_id=?').run(foreign.id,ownDraft);
  const historical=await f.call(0,path);
  assert.equal(historical.status,200);assert.equal(historical.data.items[0].goal_id,foreign.id);assert.equal(historical.data.criteriaLocked,false);assert.match(historical.data.scopeIssue,/目标/);
  assert.equal((await f.call(0,path,'PUT',edit(historical,foreign.id))).status,400);
  assert.equal((await f.call(0,path+'/revise','POST',{itemId:historical.data.items[0].id,classification:{difficulty:'中等'}})).status,400);
  assert.equal((await f.call(0,path+'/publish','POST',{})).status,400);
  assert.equal((await f.call(0,path,'PUT',edit(historical,pub.id))).status,200);
  assert.equal((await f.call(0,path+'/publish','POST',{})).status,200);
});
test('历史班级学情按已授权答卷引用保持，自动讲评不泄漏不能用于新草稿的目标',()=>{
  const db=openDb(':memory:');const p=people(db),[a,b]=p.teachers;
  const privateB=C.createGoal(db,{unit:UNIT,name:'B legacy bound',kind:'observation',ownerTeacherId:b.id});
  C.createGoal(db,{unit:UNIT,name:'B unrelated secret',kind:'observation',ownerTeacherId:b.id});
  const d=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),checkHandlers(),gradingHandlers()]});
  const draft=d.dispatch(a,'homework_build','save_draft',{title:'historical',unit:UNIT,items:props(null)},{classId:p.classes[0].id}).draftId;
  const assignment=d.dispatch(a,'homework_assign','publish',{draftId:draft},{classId:p.classes[0].id}).assignmentId;
  const first=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignment).id;
  db.prepare('UPDATE assignment_items SET goal_id=? WHERE id=?').run(privateB.id,first);
  const oldCriterion=C.saveCriteria(db,{scopeKey:UNIT,content:{historicallyFrozen:'old'},createdBy:b.id});
  db.prepare('UPDATE assignments SET criteria_version_id=? WHERE id=?').run(oldCriterion.id,assignment);
  const sub=submitAnswers(db,p.students[0].id,assignment,{[first]:'wrong answer'});
  assert.equal(d.dispatch(b,'homework_check','fetch_pending',{}, {classId:p.classes[1].id}).tasks.length,0);
  const pending=d.dispatch(a,'homework_check','fetch_pending',{}, {classId:p.classes[0].id}).tasks;
  assert.equal(pending.length,1);assert.deepEqual(pending[0].criteria.content,{historicallyFrozen:'old'});
  const answer=db.prepare('SELECT id FROM answers WHERE submission_id=?').get(sub.submissionId);
  d.dispatch(a,'homework_check','manual_judge',{answerId:answer.id,verdict:'wrong',cause:'synthetic'},{classId:p.classes[0].id});
  const learning=d.dispatch(a,'homework_check','learning',{}, {classId:p.classes[0].id});
  assert.deepEqual(learning.students[0].goals.map(g=>g.goalId),[privateB.id]);
  const other=d.dispatch(b,'homework_check','learning',{}, {classId:p.classes[1].id});
  assert.equal(other.students[0].goals.length,0);
  const workflow=executeWorkflow(db,d,a,p.classes[0].id,[],{type:'homework.tool_call',version:1,tool:'homework_check',action:'review_summary',params:{assignmentId:assignment}});
  assert.ok(!JSON.stringify(workflow).includes(privateB.id));assert.ok(!JSON.stringify(workflow).includes('B unrelated secret'));
  assert.equal(workflow.items.find(x=>x.itemId===first).goalId,null);
  db.close();
});
test('迁移15：仅可靠教师created_by归属、旧goals保持公共、历史外键和原版本完全不改',()=>{
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
  for(const m of MIGRATIONS.filter(m=>m.version<15)){db.exec(m.sql);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version,m.name,'old')}
  const p=people(db),[a,b]=p.teachers;
  db.prepare('INSERT INTO goals(id,unit,name,kind,created_at) VALUES(?,?,?,?,?)').run('goal-old',UNIT,'old','observation','old');
  const add=db.prepare('INSERT INTO criteria_versions(id,scope_key,version,content,created_by,created_at) VALUES(?,?,?,?,?,?)');
  add.run('cv-a',UNIT,1,'{"a":1}',a.id,'old');
  add.run('cv-b',UNIT,2,'{"b":1}',b.id,'old');
  add.run('cv-legacy',UNIT,3,'{"legacy":1}',p.students[0].id,'old');
  db.prepare("INSERT INTO drafts(id,class_id,teacher_id,title,unit,mode,status,criteria_version_id,created_at,updated_at) VALUES(?,?,?,?,?,'by_goal','draft',?,?,?)").run('d',p.classes[0].id,a.id,'old',UNIT,'cv-b','old','old');
  db.prepare('INSERT INTO draft_items(id,draft_id,ordinal,prompt,goal_id) VALUES(?,?,?,?,?)').run('di','d',1,'old prompt','goal-old');
  migrate(db);migrate(db);
  assert.equal(db.prepare("SELECT owner_teacher_id FROM criteria_versions WHERE id='cv-a'").get().owner_teacher_id,a.id);
  assert.equal(db.prepare("SELECT owner_teacher_id FROM criteria_versions WHERE id='cv-b'").get().owner_teacher_id,b.id);
  assert.equal(db.prepare("SELECT owner_teacher_id FROM criteria_versions WHERE id='cv-legacy'").get().owner_teacher_id,null);
  assert.equal(db.prepare("SELECT owner_teacher_id FROM goals WHERE id='goal-old'").get().owner_teacher_id,null);
  assert.equal(C.getCurrentCriteria(db,UNIT,a.id).id,'cv-a');assert.equal(C.getCurrentCriteria(db,UNIT,b.id).id,'cv-b');
  assert.equal(C.getCurrentCriteria(db,UNIT,p.teachers[2].id).id,'cv-legacy');
  assert.equal(db.prepare("SELECT criteria_version_id FROM drafts WHERE id='d'").get().criteria_version_id,'cv-b');
  assert.equal(db.prepare("SELECT goal_id FROM draft_items WHERE id='di'").get().goal_id,'goal-old');
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
  db.close();
});
