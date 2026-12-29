import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import {createGoal,saveCriteria} from '../src/criteria.mjs';
import {setQuotas} from '../src/config.mjs';
import {createDispatcher} from '../src/tools/dispatch.mjs';
import {buildHandlers} from '../src/build.mjs';
import {assignHandlers} from '../src/assign.mjs';
import {checkHandlers} from '../src/check.mjs';
import {gradingHandlers} from '../src/grading.mjs';
import {submitAnswers} from '../src/submissions.mjs';
import {executeWorkflow} from '../src/vika-workflow.mjs';
import {createBridge} from '../src/vika.mjs';
import {createAppServer} from '../src/server.mjs';
import {recommendRecipients} from '../src/recipient-recommendation.mjs';
import {importPythonQuestionBank,importLeetCodeQuestionBank,listQuestionBank,LEETCODE_BANK_UNIT,LEETCODE_BANK_SOURCE,LEETCODE_SEED} from '../src/question-bank.mjs';

const unit='Python 嵌套循环';
const envelope=(tool,action,params)=>({type:'homework.tool_call',version:1,tool,action,params});
const step=(id,tool,action,result)=>({status:'done',result_id:id,result_json:JSON.stringify({ok:true,tool,action,result})});

function fixture(unitOverride=unit){ const unit=unitOverride;
  const db=openDb(':memory:');
  const teacher=A.createUser(db,{role:'teacher',username:'teacher',displayName:'Teacher',password:'pw'});
  const otherTeacher=A.createUser(db,{role:'teacher',username:'other',displayName:'Other',password:'pw'});
  const cls=A.createClass(db,teacher.id,'Class'),other=A.createClass(db,teacher.id,'Other Class');
  A.importStudents(db,teacher.id,other.id,[{username:'foreign-student',displayName:'Foreign synthetic student',password:'pw'}]);
  const [student,mid,high,unknown]=A.importStudents(db,teacher.id,cls.id,[
    {username:'private-user',displayName:'PRIVATE-STUDENT',password:'pw'},
    {username:'private-mid',displayName:'PRIVATE-MID',password:'pw'},
    {username:'private-high',displayName:'PRIVATE-HIGH',password:'pw'},
    {username:'private-unknown',displayName:'PRIVATE-UNKNOWN',password:'pw'}
  ]);
  const goal=createGoal(db,{unit,name:'嵌套循环的执行顺序',kind:'observation'});
  let recalled=0;
  const dispatcher=createDispatcher({db,handlers:[buildHandlers(),assignHandlers(),checkHandlers(),gradingHandlers()],
    recallProvider:{recall(){recalled++;return {scope:{},memories:[]};}}});
  importPythonQuestionBank(db);
  setQuotas(db,cls.id,{total:8,minItems:8,maxItems:8});
  setQuotas(db,other.id,{total:8,minItems:8,maxItems:8});
  const items=Array.from({length:8},(_,i)=>({prompt:'Nested loop practice '+i,itemType:'解答',difficulty:'基础',goalId:goal.id}));
  function publish(classId){
    const {draftId}=dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'Original',unit,items},{classId});
    return dispatcher.dispatch(teacher,'homework_assign','publish',{draftId},{classId}).assignmentId;
  }
  const assignmentId=publish(cls.id),foreign=publish(other.id);
  const source=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 1').get(assignmentId).id;
  const assigned=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(assignmentId);
  for(const [member,verdict] of [[student,'wrong'],[mid,'partial'],[high,'correct']]){
    submitAnswers(db,member.id,assignmentId,Object.fromEntries(assigned.map(x=>[x.id,'PRIVATE-ANSWER'])));
    const answers=db.prepare('SELECT a.id FROM answers a JOIN submissions s ON s.id=a.submission_id WHERE s.assignment_id=? AND s.student_id=?').all(assignmentId,member.id);
    for(const ans of answers)dispatcher.dispatch(teacher,'homework_check','record_judgment',{
      answerId:ans.id,verdict,evidenceQuote:'PRIVATE-ANSWER',cause:verdict==='correct'?'':'PRIVATE-CAUSE'},{classId:cls.id});
  }
  const run=(steps,tool,action,params)=>executeWorkflow(db,dispatcher,teacher,cls.id,steps,envelope(tool,action,params));
  return {db,teacher,otherTeacher,cls,other,student,mid,high,unknown,assignmentId,foreign,source,goal,run,dispatcher,recalled:()=>recalled};
}

test('bounded curated search and local bank draft preserve evidence, the real reference solutions, and publish boundary',()=>{
  const f=fixture();const {db,teacher,cls,source,run,dispatcher}=f;
  try{
    const search={reviewId:'review'};
    assert.throws(()=>run([],'homework_build','search_bank',search));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.foreign},{classId:cls.id}));
    assert.throws(()=>dispatcher.dispatch(f.otherTeacher,'homework_build','search_bank',{assignmentId:f.assignmentId},{classId:cls.id}));
    assert.throws(()=>dispatcher.dispatch(f.student,'homework_build','search_bank',{assignmentId:f.assignmentId},{classId:cls.id}));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId}));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId,unit:'other'},{classId:cls.id}));
    const before=f.recalled();const direct=dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId},{classId:cls.id});
    assert.equal(f.recalled(),before,'bank lookup must not invoke recall provider');
    assert.equal(direct.questions.length,24);
    const filtered=dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId,difficulties:['基础'],concepts:['循环次数']},{classId:cls.id});
    assert.ok(filtered.questions.length);
    assert.ok(filtered.questions.every(q=>q.difficulty==='基础'&&q.concept==='循环次数'));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId,concepts:['PRIVATE-ANSWER']},{classId:cls.id}));
    assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId,difficulties:['基础','基础']},{classId:cls.id}));
    // Edited, custom or tampered rows are not allowed to cross the boundary.
    const badId=direct.questions.find(q=>q.difficulty==='困难').bankId;
    db.prepare('UPDATE question_bank SET reference_answer=? WHERE id=?').run('PRIVATE-ANSWER',badId);
    const review=run([],'homework_check','review_summary',{assignmentId:f.assignmentId});
    const steps=[step('review','homework_check','review_summary',review)];
    assert.throws(()=>run(steps,'homework_build','search_bank',{reviewId:'forged'}));
    assert.throws(()=>run(steps,'homework_build','search_bank',{reviewId:'review',unit:'other'}));
    const bank=run(steps,'homework_build','search_bank',search);
    assert.equal(bank.questions.length,23);
    assert.doesNotMatch(JSON.stringify(bank),/PRIVATE-|private-user|"referenceAnswer":|"hint":/);
    assert.equal(bank.reviewId,'review');
    steps.push(step('bank','homework_build','search_bank',bank));
    assert.throws(()=>run(steps,'homework_build','search_bank',search));
    const selected=[...bank.questions.filter(q=>q.difficulty==='基础').map(q=>({...q,variantKey:'foundation'})),
      ...bank.questions.filter(q=>q.difficulty==='中等').map(q=>({...q,variantKey:'challenge'}))];
    const items=selected.map(q=>({bankId:q.bankId,variantKey:q.variantKey,sourceItemId:source}));
    const save=items=>run(steps,'homework_build','save_draft',{reviewId:'review',title:'Practice',items});
    assert.throws(()=>save(items.map((i,k)=>k===0?{...i,bankId:'invented'}:i)));
    assert.throws(()=>save(items.map((i,k)=>k===0?{...i,sourceItemId:'unrelated'}:i)));
    assert.throws(()=>save(items.map((i,k)=>k===0?{...i,prompt:'modified'}:i)));
    assert.throws(()=>save(items.slice(1)),/题量|下限/,'different mix must not bypass the hard complete-paper size');
    assert.throws(()=>run(steps,'homework_build','save_draft',{reviewId:'review',title:'Practice',items,quotas:{minItems:1}}));
    const first=items[0];
    db.prepare('UPDATE question_bank SET source=? WHERE id=?').run('',first.bankId);
    assert.throws(()=>save(items),'bank edit after search must invalidate selection');
    db.prepare('UPDATE question_bank SET source=? WHERE id=?').run('synthetic-python-v1',first.bankId);
    const result=save(items);
    assert.equal(result.published,false);
    assert.equal(result.itemCount,16);
    const saved=db.prepare('SELECT prompt,reference_answer,goal_id FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(result.draftId);
    const expected=db.prepare('SELECT prompt,reference_answer FROM question_bank WHERE id=?').get(first.bankId);
    assert.equal(saved[0].prompt,expected.prompt);assert.equal(saved[0].reference_answer,expected.reference_answer);assert.ok(saved[0].reference_answer);
    assert.equal(saved[0].goal_id,f.goal.id);
    assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(result.draftId).n,0);
    assert.throws(()=>run(steps,'homework_assign','publish',{draftId:result.draftId}));
  }finally{db.close();}
});
test('connector round trips synthetic review → curated search → actual saved bank draft without model or network',()=>{
  const f=fixture();const {db,teacher,cls,source,dispatcher}=f;
  try{
    const bridge=createBridge(db,{teacher:teacher.id,classroom:cls.id,token:'test-only-synthetic',autoDraft:true},{dispatcher});
    const now=new Date().toISOString();
    db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run('synthetic-conv',teacher.id,cls.id,'fixture',now);
    db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run('synthetic-root','synthetic-conv','user','Review and build layered practice',now);
    bridge.queue('synthetic-root');
    const next=()=>bridge.handle('poll',{})[1].event;
    const reply=(e,t,a,p)=>{const r=bridge.handle('reply',{id:e.id,key:'key-'+e.id,text:JSON.stringify(envelope(t,a,p))});assert.equal(r[0],200);};
    let e=next();reply(e,'homework_check','review_summary',{assignmentId:f.assignmentId});
    e=next();const review=JSON.parse(e.text);assert.ok(review.ok);assert.doesNotMatch(e.text,/PRIVATE-|private-user/);
    const policy=review.result.quotas;
    assert.equal(policy.hardConstraints.minItemsPerPaper,8);
    assert.equal(policy.hardConstraints.maxItemsPerPaper,8);
    assert.equal(policy.hardConstraints.minimumNamedVariants,2);
    assert.equal(policy.hardConstraints.uniquePromptsAcrossDraft,true);
    assert.deepEqual(policy.advisoryPlanningTargets.defaultDifficultyMix,{'基础':4,'中等':3,'困难':1});
    assert.equal(policy.advisoryPlanningTargets.difficultyMixIsHardConstraint,false);
    assert.equal(policy.advisoryPlanningTargets.uniformMixAcrossVariantsRequired,false);
    assert.equal(policy.advisoryPlanningTargets.variantSpecificDifficultyMixAllowed,true);
    reply(e,'homework_build','search_bank',{reviewId:review.resultId});
    e=next();const result=JSON.parse(e.text);assert.ok(result.ok);assert.equal(result.result.questions.length,24);assert.doesNotMatch(e.text,/PRIVATE-|private-user|"referenceAnswer":/);
    assert.deepEqual(result.result.quotas,policy,'search repeats the explicit current policy for the next model turn');
    assert.deepEqual(result.result.availableByDifficulty,{'基础':8,'中等':8,'困难':8});
    assert.deepEqual(result.result.saveDraftContract.itemRequiredKeys,['bankId','sourceItemId','variantKey']);
    assert.equal(result.result.saveDraftContract.itemAdditionalProperties,false);
    assert.deepEqual(result.result.saveDraftContract.paramsRequiredKeys,['reviewId','title','items']);
    assert.equal(result.result.saveDraftContract.paramsAdditionalProperties,false);
    assert.equal(result.result.saveDraftContract.reviewId,review.resultId);
    const items=result.result.questions.map(q=>({bankId:q.bankId,sourceItemId:source,variantKey:({'基础':'foundation','中等':'consolidation','困难':'challenge'})[q.difficulty]}));
    reply(e,'homework_build','save_draft',{reviewId:review.resultId,title:'Local layered practice',items});
    e=next();const saved=JSON.parse(e.text);assert.ok(saved.ok);
    assert.equal(saved.result.itemCount,24);assert.equal(saved.result.published,false);
    const tiers=db.prepare('SELECT variant_key,difficulty,count(*) n FROM draft_items WHERE draft_id=? GROUP BY variant_key,difficulty ORDER BY variant_key').all(saved.result.draftId);
    assert.deepEqual(tiers.map(x=>[x.variant_key,x.difficulty,x.n]),[['challenge','困难',8],['consolidation','中等',8],['foundation','基础',8]],'three distinct homogeneous tiers are valid despite advisory 4/3/1 defaults');
    const suggested=recommendRecipients(db,teacher.id,saved.result.draftId);
    assert.equal(suggested.rankable,true);
    const byStudent=new Map(suggested.recommendations.map(r=>[r.studentId,r.variantKey]));
    assert.equal(byStudent.get(f.student.id),'foundation');
    assert.equal(byStudent.get(f.mid.id),'consolidation');
    assert.equal(byStudent.get(f.high.id),'challenge');
    assert.equal(byStudent.get(f.unknown.id),null);
    assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(saved.result.draftId).status,'draft');
    assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(saved.result.draftId).n,0);
    const response=bridge.handle('reply',{id:e.id,key:'key-'+e.id,text:'Draft saved locally, awaiting teacher.'});
    assert.equal(response[0],200);
    assert.equal(next(),null);
  }finally{db.close();}
});
test('LeetCode curated extension: immutable seeds, scoped search, real local drafts and no external answers',async()=>{
 const f=fixture(LEETCODE_BANK_UNIT);const {db,teacher,cls,source,run,dispatcher}=f;
 try{
  const before=db.prepare("SELECT * FROM question_bank ORDER BY id").all();
  const priorAssignments=db.prepare("SELECT * FROM assignments ORDER BY id").all();
  assert.equal(importLeetCodeQuestionBank(db).added,24);
  assert.equal(importLeetCodeQuestionBank(db).added,0);
  assert.deepEqual(db.prepare("SELECT * FROM question_bank WHERE source<>? ORDER BY id").all(LEETCODE_BANK_SOURCE),before);
  assert.deepEqual(db.prepare("SELECT * FROM assignments ORDER BY id").all(),priorAssignments);
  const visible=listQuestionBank(db,{unit:LEETCODE_BANK_UNIT},teacher.id);
  assert.equal(visible.length,24);assert.ok(visible.every(q=>q.referenceAnswer&&q.source===LEETCODE_BANK_SOURCE&&!q.editable));
  assert.equal(new Set(LEETCODE_SEED.map(q=>q.prompt)).size,24);
  assert.ok(visible.every(q=>['中等','困难'].includes(q.difficulty)&&q.prompt.length<=2000&&q.referenceAnswer.length<=8000&&q.hint.length<=500&&q.prompt.includes('leetcode.com/problems/')));
  let bank=dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId},{classId:cls.id});
  assert.equal(bank.questions.length,24);
  assert.doesNotMatch(JSON.stringify(bank),/PRIVATE-|private-user|"referenceAnswer":|"hint":/);
  assert.ok(bank.availableConcepts.length>=7);
  const concept=bank.availableConcepts[0];
  assert.ok(dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId,concepts:[concept]},{classId:cls.id}).questions.every(q=>q.concept===concept));
  assert.throws(()=>dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.foreign},{classId:cls.id}));
  const tampered=bank.questions[0].bankId;
  db.prepare('UPDATE question_bank SET reference_answer=? WHERE id=?').run('PRIVATE-FAKE',tampered);
  assert.ok(!dispatcher.dispatch(teacher,'homework_build','search_bank',{assignmentId:f.assignmentId},{classId:cls.id}).questions.some(q=>q.bankId===tampered));
  db.prepare('UPDATE question_bank SET reference_answer=? WHERE id=?').run(visible.find(q=>q.id===tampered).referenceAnswer,tampered);
  const review=run([],'homework_check','review_summary',{assignmentId:f.assignmentId}),steps=[step('review','homework_check','review_summary',review)];
  bank=run(steps,'homework_build','search_bank',{reviewId:'review'});
  steps.push(step('bank','homework_build','search_bank',bank));
  const medium=bank.questions.filter(q=>q.difficulty==='中等'),hard=bank.questions.filter(q=>q.difficulty==='困难');
  assert.equal(medium.length,16);assert.equal(hard.length,8);
  const papers=[['foundation',medium.slice(0,8)],['consolidation',[...medium.slice(8,14),...hard.slice(0,2)]],['challenge',[...medium.slice(14),...hard.slice(2)]]];
  const selected=papers.flatMap(([variantKey,qs])=>qs.map(q=>({...q,variantKey})));
  const items=selected.map(q=>({bankId:q.bankId,sourceItemId:source,variantKey:q.variantKey}));
  const saved=run(steps,'homework_build','save_draft',{reviewId:'review',title:'Algorithm practice',items});
  assert.equal(saved.published,false);assert.equal(saved.itemCount,24);
  const savedRows=db.prepare('SELECT prompt,reference_answer FROM draft_items WHERE draft_id=? ORDER BY ordinal').all(saved.draftId);
  assert.ok(savedRows.every((q,i)=>q.prompt===selected[i].prompt&&q.reference_answer===visible.find(v=>v.id===items[i].bankId).referenceAnswer));
  const suggested=recommendRecipients(db,teacher.id,saved.draftId);
  assert.equal(suggested.rankable,true);
  assert.deepEqual(suggested.papers.map(p=>p.points),[1,1.25,1.75]);
  assert.equal(suggested.source.id,f.assignmentId);
  const byStudent=new Map(suggested.recommendations.map(r=>[r.studentId,r.variantKey]));
  assert.equal(byStudent.get(f.student.id),'foundation');
  assert.equal(byStudent.get(f.mid.id),'consolidation');
  assert.equal(byStudent.get(f.high.id),'challenge');
  assert.equal(byStudent.get(f.unknown.id),null);
  const newClass=A.createClass(db,teacher.id,'New course with no historical evidence');
  A.importStudents(db,teacher.id,newClass.id,[{username:'new-student',displayName:'New Student',password:'pw'}]);
  setQuotas(db,newClass.id,{total:8,minItems:8,maxItems:8});
  const manual=dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'First exercise',unit:LEETCODE_BANK_UNIT,items:selected.map(q=>({prompt:q.prompt,itemType:q.itemType,difficulty:q.difficulty,examMethod:q.examMethod,variantKey:q.variantKey}))},{classId:newClass.id});
  const noEvidence=recommendRecipients(db,teacher.id,manual.draftId);
  assert.equal(noEvidence.rankable,true);assert.equal(noEvidence.source,null);
  assert.equal(noEvidence.recommendations.length,1);
  assert.equal(noEvidence.recommendations[0].variantKey,null);
  assert.match(noEvidence.recommendations[0].reason,/尚无历史作业/);
  assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(saved.draftId).n,0);
  // Only an isolated in-memory fixture is published by the teacher for this HTTP regression.
  const pub=dispatcher.dispatch(teacher,'homework_assign','publish',{draftId:saved.draftId,recipients:[{studentId:f.student.id,variantKey:'foundation'}]},{classId:cls.id});
  const server=createAppServer({db,vika:null});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const base='http://127.0.0.1:'+server.address().port;
    const login=async username=>(await(await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password:'pw'})})).json()).token;
    const tt=await login('teacher'),st=await login('private-user');
    const path='/api/teacher/question-bank?unit='+encodeURIComponent(LEETCODE_BANK_UNIT);
    const tResponse=await fetch(base+path,{headers:{authorization:'Bearer '+tt}});
    assert.equal(tResponse.status,200);
    const tJson=await tResponse.json();
    assert.equal(tJson.questions.length,24);
    assert.ok(tJson.questions.every(q=>q.referenceAnswer));
    const blocked=await fetch(base+path,{headers:{authorization:'Bearer '+st}});
    assert.equal(blocked.status,403);
    const studentResponse=await fetch(base+'/api/student/assignments/'+pub.assignmentId,{headers:{authorization:'Bearer '+st}});
    assert.equal(studentResponse.status,200);
    const studentJson=await studentResponse.json();
    assert.equal(studentJson.items.length,8);
    assert.ok(studentJson.items.every(q=>!Object.hasOwn(q,'referenceAnswer')&&!Object.hasOwn(q,'reference_answer')));
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
 }finally{db.close();}
});

test('legacy inaccessible and cross-unit goal evidence remains usable for curated draft without binding or exposing either goal',()=>{
  const f=fixture();const {db,teacher,otherTeacher,assignmentId,run}=f;
  try {
    const foreignGoal=createGoal(db,{unit,name:'private legacy',kind:'observation',ownerTeacherId:otherTeacher.id});
    const crossUnit=createGoal(db,{unit:'unrelated unit',name:'cross-unit legacy',kind:'observation',ownerTeacherId:teacher.id});
    const oldCriterion=saveCriteria(db,{scopeKey:unit,content:{historic:'frozen'},createdBy:otherTeacher.id});
    const ownCriterion=saveCriteria(db,{scopeKey:unit,content:{new:'own'},createdBy:teacher.id});
    // Simulate valid historical submissions whose frozen bindings predate write isolation.
    const [first,second]=db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal LIMIT 2').all(assignmentId).map(x=>x.id);
    const setGoal=db.prepare('UPDATE assignment_items SET goal_id=? WHERE id=?');
    setGoal.run(foreignGoal.id,first);setGoal.run(crossUnit.id,second);
    db.prepare('UPDATE assignments SET criteria_version_id=? WHERE id=?').run(oldCriterion.id,assignmentId);
    const frozen=()=>db.prepare('SELECT id,goal_id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(assignmentId);
    const oldItems=frozen();
    const review=run([],'homework_check','review_summary',{assignmentId});
    assert.ok(review.items.find(i=>i.itemId===first).wrongCount>0);
    assert.ok(review.items.find(i=>i.itemId===second).wrongCount>0);
    for(const id of [first,second])assert.equal(review.items.find(i=>i.itemId===id).goalId,null);
    for(const g of [foreignGoal,crossUnit])assert.ok(!JSON.stringify(review).includes(g.id));
    const steps=[step('legacy-review','homework_check','review_summary',review)];
    const bank=run(steps,'homework_build','search_bank',{reviewId:'legacy-review'});
    for(const g of [foreignGoal,crossUnit])assert.ok(!JSON.stringify(bank).includes(g.id));
    steps.push(step('legacy-bank','homework_build','search_bank',bank));
    const items=bank.questions.filter(q=>['基础','中等'].includes(q.difficulty)).map((q,i)=>({bankId:q.bankId,sourceItemId:i%2?first:second,variantKey:q.difficulty==='基础'?'foundation':'challenge'}));
    const save=items=>run(steps,'homework_build','save_draft',{reviewId:'legacy-review',title:'legacy evidence practice',items});
    const before=db.prepare('SELECT COUNT(*) n FROM drafts').get().n;
    assert.throws(()=>save(items.map((it,i)=>i===0?{...it,goalId:foreignGoal.id}:it)),/三个字段/);
    assert.throws(()=>save(items.map((it,i)=>i===0?{...it,sourceItemId:'invented'}:it)),/错题证据/);
    db.prepare('UPDATE assignments SET unit=? WHERE id=?').run('other unit',assignmentId);
    assert.throws(()=>save(items),/原作业单元已变更/);
    db.prepare('UPDATE assignments SET unit=? WHERE id=?').run(unit,assignmentId);
    // A formerly unusable binding becoming usable makes the review stale,
    // rather than allowing the model to inject or silently rebind a target.
    setGoal.run(f.goal.id,first);
    assert.throws(()=>save(items),/错题证据/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM drafts').get().n,before);
    setGoal.run(foreignGoal.id,first);
    const result=save(items);
    const saved=db.prepare('SELECT goal_id,reference_answer FROM draft_items WHERE draft_id=?').all(result.draftId);
    assert.equal(saved.length,16);assert.ok(saved.every(x=>x.goal_id===null&&x.reference_answer));
    assert.equal(db.prepare('SELECT criteria_version_id FROM drafts WHERE id=?').get(result.draftId).criteria_version_id,ownCriterion.id);
    assert.equal(db.prepare('SELECT criteria_version_id FROM assignments WHERE id=?').get(assignmentId).criteria_version_id,oldCriterion.id);
    assert.deepEqual(frozen(),oldItems);
  }finally{db.close()}
});
test('legacy generated-question workflow projects unusable frozen goal to null and rejects explicit forged goal',()=>{
  const f=fixture();const {db,otherTeacher,assignmentId,source,run}=f;
  try{
    const foreign=createGoal(db,{unit,name:'private legacy non-bank',kind:'observation',ownerTeacherId:otherTeacher.id});
    db.prepare('UPDATE assignment_items SET goal_id=? WHERE id=?').run(foreign.id,source);
    const review=run([],'homework_check','review_summary',{assignmentId});
    assert.equal(review.items.find(i=>i.itemId===source).goalId,null);
    assert.ok(!JSON.stringify(review).includes(foreign.id));
    const steps=[step('generated-review','homework_check','review_summary',review)];
    const items=Array.from({length:16},(_,i)=>({prompt:'New synthetic exercise '+i,itemType:'解答',difficulty:'基础',variantKey:i<8?'foundation':'challenge',sourceItemId:source,goalId:null}));
    const save=items=>run(steps,'homework_build','save_draft',{reviewId:'generated-review',title:'legacy generated practice',items});
    assert.throws(()=>save(items.map((it,i)=>i===0?{...it,goalId:foreign.id}:it)),/观察目标/);
    const result=save(items);
    assert.equal(db.prepare('SELECT count(*) n FROM draft_items WHERE draft_id=? AND goal_id IS NULL').get(result.draftId).n,16);
    assert.equal(db.prepare('SELECT goal_id FROM assignment_items WHERE id=?').get(source).goal_id,foreign.id);
  }finally{db.close()}
});

test('authenticated job recovers from premature bank search and an empty review, with fixed bounded attempts',()=>{
  const f=fixture();const {db,teacher,cls,source,dispatcher}=f;
  try{
    const bridge=createBridge(db,{teacher:teacher.id,classroom:cls.id,token:'test-only-synthetic',autoDraft:true},{dispatcher});
    const now=new Date().toISOString();
    db.prepare('INSERT INTO conversations(id,teacher_id,class_id,title,created_at) VALUES(?,?,?,?,?)').run('recover-conv',teacher.id,cls.id,'fixture',now);
    const queue=id=>{
      db.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)').run(id,'recover-conv','user','Build personalized practice from these data',now);
      bridge.queue(id);
    };
    const next=()=>bridge.handle('poll',{})[1].event;
    const reply=(e,tool,action,params)=>{
      const input={id:e.id,key:'key-'+e.id,text:JSON.stringify(envelope(tool,action,params))};
      const r=bridge.handle('reply',input);assert.equal(r[0],200);
      assert.deepEqual(bridge.handle('reply',input),r,'identical delivery must not reserve again');
      return JSON.parse(next().text);
    };
    const noWork=dispatcher.dispatch(teacher,'homework_build','save_draft',{title:'Empty assignment',unit,items:Array.from({length:8},(_,i)=>({prompt:'Empty task '+i,itemType:'解答',difficulty:'基础'}))},{classId:cls.id});
    const empty=dispatcher.dispatch(teacher,'homework_assign','publish',{draftId:noWork.draftId},{classId:cls.id}).assignmentId;
    queue('recover-root');
    let e=next();
    const premature=reply(e,'homework_build','search_bank',{reviewId:'stale-id'});
    assert.equal(premature.error,'review_required');
    assert.match(premature.message,/homework_check.review_summary/);
    assert.match(premature.message,/resultId/);
    const emptyReview=reply({id:premature.resultId},'homework_check','review_summary',{assignmentId:empty});
    assert.equal(emptyReview.ok,true);
    assert.ok(emptyReview.result.items.every(i=>i.wrongCount+i.partialCount===0));
    const review=reply({id:emptyReview.resultId},'homework_check','review_summary',{assignmentId:f.assignmentId});
    assert.equal(review.ok,true);
    assert.equal(review.result.assignmentId,f.assignmentId);
    assert.doesNotMatch(JSON.stringify(review),/PRIVATE-/);
    const bank=reply({id:review.resultId},'homework_build','search_bank',{reviewId:review.resultId});
    assert.equal(bank.ok,true);assert.equal(bank.result.questions.length,24);
    const items=bank.result.questions.map(q=>({bankId:q.bankId,sourceItemId:source,variantKey:({'基础':'foundation','中等':'consolidation','困难':'challenge'})[q.difficulty]}));
    const saved=reply({id:bank.resultId},'homework_build','save_draft',{reviewId:review.resultId,title:'Recovered personalized draft',items});
    assert.equal(saved.ok,true);assert.equal(saved.result.published,false);
    assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE draft_id=?').get(saved.result.draftId).n,0);
    const repeat=reply({id:saved.resultId},'homework_build','save_draft',{reviewId:review.resultId,title:'Recovered personalized draft',items});
    assert.equal(repeat.ok,false);
    assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE title='Recovered personalized draft'").get().n,1);
    assert.equal(bridge.handle('reply',{id:repeat.resultId,key:'finish-'+repeat.resultId,text:'Draft saved, awaits review.'})[0],200);
    assert.equal(next(),null);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM vika_tool_steps WHERE job_id='recover-root'").get().n,6);
    queue('bound-root');e=next();
    for(let i=0;i<6;i++){
      const result=reply(e,'homework_build','search_bank',{});
      assert.equal(result.error,'review_required');e={id:result.resultId};
    }
    assert.equal(bridge.handle('reply',{id:e.id,key:'limit-'+e.id,text:JSON.stringify(envelope('homework_check','review_summary',{}))})[0],200);
    assert.equal(next(),null);
    assert.equal(db.prepare("SELECT count(*) n FROM vika_tool_steps WHERE job_id='bound-root'").get().n,6);
    assert.match(db.prepare("SELECT reply FROM vika_jobs WHERE id='bound-root'").get().reply,/轮次上限/);
    queue('foreign-root');e=next();
    const foreign=reply(e,'homework_check','review_summary',{assignmentId:f.foreign});
    assert.equal(foreign.ok,false);
    assert.notEqual(foreign.error,'review_required');
    const noEvidence=reply({id:foreign.resultId},'homework_build','search_bank',{reviewId:foreign.resultId});
    assert.equal(noEvidence.error,'review_required');
    const forged=reply({id:noEvidence.resultId},'homework_build','save_draft',{reviewId:noEvidence.resultId,title:'Forged',items});
    assert.equal(forged.ok,false);
    assert.equal(db.prepare("SELECT count(*) n FROM drafts WHERE title='Forged'").get().n,0);
  }finally{db.close();}
});