import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createAppServer} from '../src/server.mjs';
import {setQuotas} from '../src/config.mjs';
import {masteryDifficulty} from '../src/difficulty.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';

async function fixture(t) {
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'t',displayName:'Teacher',password:'pw'});
  const outsider=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
  const classroom=A.createClass(db,teacher.id,'Class');
  const empty=A.createClass(db,teacher.id,'Empty');
  const [a,b]=A.importStudents(db,teacher.id,classroom.id,[
    {username:'a',displayName:'Student A',password:'pw'},
    {username:'b',displayName:'Student B',password:'pw'},
  ]);
  const server=createAppServer({db,vika:null});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));db.close()});
  async function request(path, token, body, method=body===undefined?'GET':'POST'){
    const r=await fetch('http://127.0.0.1:'+server.address().port+path,{
      method,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    return {...await r.json(),status:r.status};
  }
  const login=async username=>(await request('/api/login','',{username,password:'pw'})).token;
  const auth=await login('t'), studentA=await login('a'),studentB=await login('b');
  const api=(path,body)=>request(path,auth,body);
  const count=(table,where='',...params)=>db.prepare('SELECT count(*) n FROM '+table+' '+where).get(...params).n;
  const makeDraft=async (classId=classroom.id,items=Array.from({length:8},(_,i)=>({prompt:'Question '+i,itemType:'解答',difficulty:'基础'})))=>{
    const r=await api('/api/teacher/drafts',{title:'Draft',classId,items});assert.equal(r.status,200);return r.draftId
  };
  return {db,teacher,outsider,classroom,empty,a,b,api,request,studentA,studentB,count,makeDraft};
}

test('classification edits and frozen publication reject blank classifications and incomplete hard items', async t=>{
  const {db,api,classroom,a,count,makeDraft}=await fixture(t);
  const draftId=await makeDraft();
  const path='/api/teacher/drafts/'+draftId;
  const original=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(draftId)[0];
  for(const classification of [{itemType:''},{itemType:'   '},{difficulty:''},{difficulty:'困难'},{difficulty:'困难',examMethod:'   '},{examMethod:123}]){
    const r=await api(path+'/revise',{itemId:original.id,classification});
    assert.equal(r.status,400,JSON.stringify(r));assert.equal(r.code,'invalid_draft');
  }
  assert.equal(db.prepare('SELECT revision FROM drafts WHERE id=?').get(draftId).revision,0);
  assert.equal(count('draft_revisions','WHERE draft_id=?',draftId),0);
  assert.deepEqual(db.prepare('SELECT * FROM draft_items WHERE id=?').get(original.id),original);
  const edited=await api(path+'/revise',{itemId:original.id,classification:{difficulty:'困难',examMethod:'推导'}});
  assert.equal(edited.status,200);assert.equal(edited.originalClassification.difficulty,'基础');
  assert.equal(edited.finalClassification.examMethod,'推导');
  const after=db.prepare('SELECT * FROM draft_items WHERE id=?').get(original.id);
  assert.equal(after.original_classification,original.original_classification);
  const recipients=[{studentId:a.id,variantKey:'base',support:{hints:true}}];
  // Simulate the old revise_classification bug or corrupt legacy draft rows.
  db.prepare("UPDATE draft_items SET item_type='',exam_method=NULL WHERE id=?").run(original.id);
  assert.equal((await api(path+'/preview-publish',{recipients})).status,400);
  assert.equal((await api(path+'/publish',{})).status,400);
  assert.equal(count('assignments'),0);
  assert.equal(count('notifications'),0);
  assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId).status,'draft');
  db.prepare('UPDATE draft_items SET item_type=?,exam_method=? WHERE id=?').run(after.item_type,after.exam_method,original.id);
  // The stored variant is invalid even though another tier could be valid.
  db.prepare("UPDATE draft_items SET variant_key='  ' WHERE id=?").run(original.id);
  assert.equal((await api(path+'/publish',{})).status,400);
  db.prepare('UPDATE draft_items SET variant_key=? WHERE id=?').run(after.variant_key,original.id);
  // A later class quota change must not change the frozen draft contract.
  setQuotas(db,classroom.id,{total:10,minItems:10,maxItems:10});
  const pub=await api(path+'/publish',{});
  assert.equal(pub.status,200);assert.equal(pub.recipientCount,2);
  const frozen=db.prepare('SELECT * FROM assignment_items WHERE assignment_id=? AND ordinal=?').get(pub.assignmentId,after.ordinal);
  assert.equal(frozen.item_type,'解答');assert.equal(frozen.difficulty,'困难');assert.equal(frozen.exam_method,'推导');
  assert.equal(frozen.original_classification,original.original_classification);
  assert.equal(frozen.final_classification,after.final_classification);
});

test('implicit publication rejects empty/invalid student roster; explicit preview and publication agree', async t=>{
  const {db,api,empty,classroom,teacher,outsider,a,b,count,makeDraft}=await fixture(t);
  const emptyDraft=await makeDraft(empty.id), emptyPath='/api/teacher/drafts/'+emptyDraft;
  assert.equal((await api(emptyPath+'/publish',{})).status,400);
  assert.equal(count('assignments'),0);
  // Historical role-corrupt membership must not yield a teacher recipient.
  db.prepare('INSERT INTO class_members(class_id,user_id) VALUES(?,?)').run(empty.id,outsider.id);
  assert.equal((await api(emptyPath+'/publish',{})).status,400);
  assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(emptyDraft).status,'draft');
  const draft=await makeDraft(),path='/api/teacher/drafts/'+draft;
  db.prepare('INSERT INTO class_members(class_id,user_id) VALUES(?,?)').run(classroom.id,teacher.id);
  assert.equal((await api(path+'/preview-publish',{recipients:[{studentId:teacher.id,variantKey:'base',support:{hints:true}}]})).status,400);
  const pub=await api(path+'/publish',{});
  assert.equal(pub.status,200);assert.equal(pub.recipientCount,2);
  assert.deepEqual(db.prepare('SELECT student_id FROM assignment_recipients WHERE assignment_id=? ORDER BY student_id').all(pub.assignmentId).map(r=>r.student_id),[a.id,b.id].sort());
  assert.equal(count('notifications','WHERE assignment_id=?',pub.assignmentId),2);
});

test('multi-tier GUI confirmation consumes a failed ticket without partial publication; retry freezes exact papers and notifications',async t=>{
  const {db,api,request,a,b,studentA,studentB,count,makeDraft}=await fixture(t);
  const items=Array.from({length:10},(_,i)=>({prompt:'Tier '+i,itemType:'解答',difficulty:'基础',variantKey:i<6?'base':i<8?'A':'B',hint:'Hint '+i}));
  const draft=await makeDraft(undefined,items),path='/api/teacher/drafts/'+draft;
  const recipients=[{studentId:a.id,variantKey:'A',support:{hints:true}},{studentId:b.id,variantKey:'B',support:{hints:false}}];
  const preview=(await api(path+'/preview-publish',{recipients})).preview;
  // Abort insertion of the second student's notice after the first was written.
  db.exec("CREATE TRIGGER fail_publish_notice BEFORE INSERT ON notifications WHEN NEW.type='assignment_published' AND (SELECT count(*) FROM notifications WHERE type=NEW.type AND assignment_id=NEW.assignment_id)=1 BEGIN SELECT RAISE(ABORT,'forced publish notification failure'); END");
  const failed=await api(path+'/publish-confirmed',{recipients,confirmation:preview.confirmation});
  assert.equal(failed.status,500,JSON.stringify(failed));
  for(const table of ['assignments','assignment_items','assignment_recipients','notifications'])assert.equal(count(table),0,table);
  assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(draft).status,'draft');
  db.exec('DROP TRIGGER fail_publish_notice');
  assert.equal((await api(path+'/publish-confirmed',{recipients,confirmation:preview.confirmation})).status,409);
  const fresh=(await api(path+'/preview-publish',{recipients})).preview;
  const pub=await api(path+'/publish-confirmed',{recipients,confirmation:fresh.confirmation});
  assert.equal(pub.status,200);assert.equal(pub.recipientCount,2);
  assert.equal((await api(path+'/publish-confirmed',{recipients,confirmation:fresh.confirmation})).status,409);
  assert.equal(count('assignments'),1);assert.equal(count('notifications','WHERE assignment_id=? AND type=?',pub.assignmentId,'assignment_published'),2);
  const pA=await request('/api/student/assignments/'+pub.assignmentId,studentA);
  const pB=await request('/api/student/assignments/'+pub.assignmentId,studentB);
  assert.deepEqual(pA.items.map(x=>x.prompt),['Tier 0','Tier 1','Tier 2','Tier 3','Tier 4','Tier 5','Tier 6','Tier 7']);
  assert.deepEqual(pB.items.map(x=>x.prompt),['Tier 0','Tier 1','Tier 2','Tier 3','Tier 4','Tier 5','Tier 8','Tier 9']);
  assert(pA.items.every(x=>x.hint));assert(pB.items.every(x=>!x.hint));

  const revision='/api/teacher/assignments/'+pub.assignmentId+'/revision';
  const opened=()=>db.prepare('SELECT revision_open FROM assignments WHERE id=?').get(pub.assignmentId).revision_open;
  const notices=()=>count('notifications','WHERE assignment_id=? AND type=?',pub.assignmentId,'revision_open');
  db.exec("CREATE TRIGGER fail_revision_notice BEFORE INSERT ON notifications WHEN NEW.type='revision_open' AND (SELECT count(*) FROM notifications WHERE type=NEW.type AND assignment_id=NEW.assignment_id)=1 BEGIN SELECT RAISE(ABORT,'forced revision notification failure'); END");
  assert.equal((await api(revision,{open:true})).status,500);
  assert.equal(opened(),0);assert.equal(notices(),0);
  db.exec('DROP TRIGGER fail_revision_notice');
  assert.equal((await api(revision,{open:true})).status,200);
  assert.equal(opened(),1);assert.equal(notices(),2);
  assert.equal((await api(revision,{open:true})).status,200);assert.equal(notices(),2);
  assert.equal((await api(revision,{open:false})).status,200);assert.equal(opened(),0);assert.equal(notices(),2);
  assert.equal((await api(revision,{open:false})).status,200);assert.equal(notices(),2);
  assert.equal((await api(revision,{open:true})).status,200);assert.equal(opened(),1);assert.equal(notices(),4);
});

test('difficulty labels match learning exactly through save, full revision, classification revision and publication',async t=>{
  const {db,api,request,teacher,classroom,a,count,makeDraft}=await fixture(t);
  const auth=(await request('/api/login','',{username:'t',password:'pw'})).token;
  const valid=['基础','中等','困难','easy','medium','hard','基础','中等'].map((difficulty,i)=>({
    prompt:'Exact label '+i,itemType:'解答',difficulty,examMethod:['困难','hard'].includes(difficulty)?'推导':undefined,
  }));
  const invalid=[{difficulty:'未知'},{difficulty:'hard',examMethod:undefined},{difficulty:'hard',examMethod:' '},{difficulty:' 困难 ',examMethod:'推导'},{difficulty:'medium '},{difficulty:'constructor'}];
  for(const bad of invalid){
    const items=valid.map((row,i)=>i===0?{...row,...bad}:row);
    const save=await api('/api/teacher/drafts',{title:'Invalid',classId:classroom.id,items});
    assert.equal(save.status,400,JSON.stringify(bad));assert.equal(save.code,'invalid_draft');
  }
  assert.equal(count('drafts'),0);
  const old=await makeDraft(undefined,valid), oldPath='/api/teacher/drafts/'+old;
  const pub=await api(oldPath+'/publish',{});assert.equal(pub.status,200);
  const frozen=db.prepare('SELECT difficulty,exam_method FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(pub.assignmentId);
  assert.deepEqual(frozen.map(x=>x.difficulty),valid.map(x=>x.difficulty));
  assert.deepEqual(frozen.map(x=>masteryDifficulty(x.difficulty)),['easy','medium','hard','easy','medium','hard','easy','medium']);
  // Old malformed history still exists untouched, not migrated or silently reclassified.
  db.prepare("UPDATE assignment_items SET difficulty=' legacy ' WHERE assignment_id=? AND ordinal=1").run(pub.assignmentId);
  const history=db.prepare('SELECT * FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(pub.assignmentId);
  const draft=await makeDraft(undefined,valid), path='/api/teacher/drafts/'+draft;
  const original=db.prepare('SELECT * FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(draft)[0];
  for(const bad of invalid){
    const edit=await api(path+'/revise',{itemId:original.id,classification:bad});
    assert.equal(edit.status,400,JSON.stringify(bad));
    const save=await request(path,auth,{expectedRevision:0,title:'Invalid',items:valid.map((r,i)=>({...r,variantKey:'base',...(i===0?bad:{})}))},'PUT');
    assert.equal(save.status,400,JSON.stringify(bad));
    db.prepare('UPDATE draft_items SET difficulty=?,exam_method=? WHERE id=?').run(bad.difficulty,bad.examMethod??null,original.id);
    assert.equal((await api(path+'/publish',{})).status,400,JSON.stringify(bad));
    assert.equal((await api(path+'/preview-publish',{recipients:[{studentId:a.id,variantKey:'base',support:{hints:true}}]})).status,400);
    db.prepare('UPDATE draft_items SET difficulty=?,exam_method=? WHERE id=?').run(original.difficulty,original.exam_method,original.id);
  }
  assert.equal(count('draft_revisions','WHERE draft_id=?',draft),0);
  const accepted=await api(path+'/revise',{itemId:original.id,classification:{difficulty:'hard',examMethod:'新考法'}});
  assert.equal(accepted.status,200);assert.equal(accepted.finalClassification.difficulty,'hard');
  assert.equal((await api(path+'/publish',{})).status,200);
  assert.deepEqual(db.prepare('SELECT * FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(pub.assignmentId),history);
});

test('same teacher cannot revise, inspect or close outside an explicit class scope; legacy unscoped calls still work',async t=>{
  const {db,api,teacher,empty,classroom,makeDraft}=await fixture(t);
  const dispatch=createDispatcher({db,handlers:[buildHandlers(),assignHandlers()]});
  const draftId=await makeDraft(),itemId=db.prepare('SELECT id FROM draft_items WHERE draft_id=? ORDER BY ordinal').get(draftId).id;
  const revise={draftId,itemId,classification:{difficulty:'medium'}};
  const wrong={classId:empty.id},right={classId:classroom.id};
  const reject=(tool,action,params)=>assert.throws(()=>dispatch.dispatch(teacher,tool,action,params,wrong),e=>e.code==='forbidden');
  reject('homework_build','revise_classification',revise);
  assert.equal(dispatch.dispatch(teacher,'homework_build','revise_classification',revise).finalClassification.difficulty,'medium');
  const {assignmentId}=await api('/api/teacher/drafts/'+draftId+'/publish',{});
  reject('homework_assign','status',{assignmentId});reject('homework_assign','close',{assignmentId});
  assert.equal(dispatch.dispatch(teacher,'homework_assign','status',{assignmentId},right).status,'published');
  assert.equal(dispatch.dispatch(teacher,'homework_assign','close',{assignmentId}).status,'closed');
});
