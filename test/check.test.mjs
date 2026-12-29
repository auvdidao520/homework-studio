import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/accounts.mjs';
import * as C from '../src/criteria.mjs';
import { createDispatcher } from '../src/tools/dispatch.mjs';
import { buildHandlers } from '../src/build.mjs';
import { assignHandlers } from '../src/assign.mjs';
import { gradingHandlers } from '../src/grading.mjs';
import { checkHandlers } from '../src/check.mjs';
import { submitAnswers, setRevisionOpen } from '../src/submissions.mjs';
import { learningForStudent } from '../src/learning.mjs';

function fixture() {
  const db = openDb(':memory:');
  const t = A.createUser(db, { role: 'teacher', username: 't', displayName: '师', password: 'pw' });
  const cls = A.createClass(db, t.id, '一班');
  const students = A.importStudents(db, t.id, cls.id, [
    { username: 's1', displayName: '学生甲', password: 'pw' },
    { username: 's2', displayName: '学生乙', password: 'pw' },
  ]);
  C.saveCriteria(db, { scopeKey: '一元一次方程', content: { rules: ['列式完整'] }, createdBy: t.id });
  const goal = C.createGoal(db, { unit: '一元一次方程', name: '列式', kind: 'observation' });
  const d = createDispatcher({
    db,
    handlers: [buildHandlers(), assignHandlers(), gradingHandlers(), checkHandlers()],
  });
  const ctx = { classId: cls.id };
  const publish = (title) => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      prompt: `${title}题 ${i + 1}`, itemType: '解答', difficulty: '基础', goalId: goal.id,
    }));
    const draft = d.dispatch(t, 'homework_build', 'save_draft', { title, unit: '一元一次方程', items }, ctx);
    return d.dispatch(t, 'homework_assign', 'publish', { draftId: draft.draftId }, ctx);
  };
  return { db, t, cls, students, d, ctx, goal, publish };
}

// 学生交一份：第一题按给定文本作答，其余留空；再走管线按给定结论批改第一题
function submitAndGrade(fx, pub, student, text, verdict, cause = '') {
  const { db, t, d, ctx } = fx;
  const paper = db.prepare('SELECT * FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub.assignmentId);
  submitAnswers(db, student.id, pub.assignmentId, { [paper[0].id]: text });
  const { tasks } = d.dispatch(t, 'homework_check', 'fetch_pending', {}, ctx);
  const task = tasks.find((x) => x.assignmentId === pub.assignmentId);
  if (task && verdict) {
    d.dispatch(t, 'homework_check', 'record_judgment', {
      answerId: task.answerId, verdict,
      evidenceQuote: text.slice(0, 4), cause,
    }, ctx);
  }
  return paper;
}

test('K1 讲评：同错因成组给代表原答，暂无法判断进优先核对', () => {
  const fx = fixture();
  const pub = fx.publish('首练');
  submitAndGrade(fx, pub, fx.students[0], '把备用金算进预算了，列式 3x+5=50', 'wrong', '把备用金算进采购预算');
  submitAndGrade(fx, pub, fx.students[1], '备用金也算进去了，3x+5=50', 'wrong', '把备用金算进采购预算');
  const r = fx.d.dispatch(fx.t, 'homework_check', 'review_summary', { assignmentId: pub.assignmentId }, fx.ctx);
  assert.equal(r.submittedCount, 2);
  const item0 = r.items[0];
  assert.equal(item0.groups.length, 1);
  assert.equal(item0.groups[0].count, 2);
  assert.equal(item0.groups[0].representatives.length, 2);
  // 再来一份伪造引文 → unjudgeable → 优先核对
  const fx2 = fixture();
  const pub2 = fx2.publish('复练');
  const paper2 = fx2.db.prepare('SELECT * FROM assignment_items WHERE assignment_id = ? ORDER BY ordinal').all(pub2.assignmentId);
  submitAnswers(fx2.db, fx2.students[0].id, pub2.assignmentId, { [paper2[0].id]: '乱写一气' });
  const { tasks } = fx2.d.dispatch(fx2.t, 'homework_check', 'fetch_pending', {}, fx2.ctx);
  fx2.d.dispatch(fx2.t, 'homework_check', 'record_judgment',
    { answerId: tasks[0].answerId, verdict: 'wrong', evidenceQuote: '不存在的引文', cause: 'x' }, fx2.ctx);
  const r2 = fx2.d.dispatch(fx2.t, 'homework_check', 'review_summary', { assignmentId: pub2.assignmentId }, fx2.ctx);
  assert.equal(r2.priorityReview.length, 1);
});

test('K2 correct 改判进入更正链，student_detail 可见', () => {
  const fx = fixture();
  const pub = fx.publish('首练');
  const paper = submitAndGrade(fx, pub, fx.students[0], '列式 3x+5=50 解得 x=15', 'wrong', '列式错误');
  const detail = fx.d.dispatch(fx.t, 'homework_check', 'student_detail',
    { studentId: fx.students[0].id, assignmentId: pub.assignmentId }, fx.ctx);
  const round = detail.items[0].rounds[0];
  assert.equal(round.judgment.verdict, 'wrong');
  fx.d.dispatch(fx.t, 'homework_check', 'correct',
    { answerId: round.answerId, verdict: 'correct', reason: '复核：列式正确' }, fx.ctx);
  const detail2 = fx.d.dispatch(fx.t, 'homework_check', 'student_detail',
    { studentId: fx.students[0].id, assignmentId: pub.assignmentId }, fx.ctx);
  assert.equal(detail2.items[0].rounds[0].judgment.verdict, 'correct');
  assert.equal(detail2.items[0].rounds[0].judgment.source, 'teacher');
  assert.equal(detail2.items[0].rounds[0].corrections.length, 1);
  assert.ok(paper.length === 8);
});

test('K3 学情只认首次正式作答：订正不改参考分；无可计分题时为空', () => {
  const fx = fixture();
  const { db, students, goal } = fx;
  // 无作答 → 没有该目标条目（等价于空）
  assert.equal(learningForStudent(db, students[0].id).length, 0);
  const pub = fx.publish('首练');
  const paper = submitAndGrade(fx, pub, students[0], '列式 3x+5=50', 'wrong', '列式错误');
  const before = learningForStudent(db, students[0].id, { goalId: goal.id });
  assert.equal(before.length, 1);
  assert.equal(typeof before[0].score, 'number');
  // 开放订正并交一份全对的订正 → 参考分不应变化
  setRevisionOpen(db, fx.t.id, pub.assignmentId, true);
  submitAnswers(db, students[0].id, pub.assignmentId, { [paper[0].id]: '列式 3x+5=50' }, { kind: 'revision' });
  const after = learningForStudent(db, students[0].id, { goalId: goal.id });
  assert.equal(after[0].score, before[0].score);
  // 讲评口径则看最近提交（含订正）
  const review = fx.d.dispatch(fx.t, 'homework_check', 'review_summary', { assignmentId: pub.assignmentId }, fx.ctx);
  assert.equal(review.items[0].answeredCount, 1);
});

test('批改名单记录待判并且学生详情仅有自己的层级卷面',()=>{
  const fx=fixture();
  const items=Array.from({length:8},(_,i)=>({prompt:'分层题 '+i,itemType:'解答',difficulty:'基础',variantKey:i<6?'base':'A'}))
  items.push({prompt:'B层专属1',itemType:'解答',difficulty:'基础',variantKey:'B'},{prompt:'B层专属2',itemType:'解答',difficulty:'基础',variantKey:'B'});
  const draft=fx.d.dispatch(fx.t,'homework_build','save_draft',{title:'分层',unit:'一元一次方程',items},fx.ctx);
  const pub=fx.d.dispatch(fx.t,'homework_assign','publish',{draftId:draft.draftId,recipients:[{studentId:fx.students[0].id,variantKey:'A'},{studentId:fx.students[1].id,variantKey:'B'}]},fx.ctx);
  const a=fx.db.prepare("SELECT id FROM assignment_items WHERE assignment_id=? AND variant_key='A' LIMIT 1").get(pub.assignmentId);
  submitAnswers(fx.db,fx.students[0].id,pub.assignmentId,{[a.id]:'待判'});
  const rec=fx.d.dispatch(fx.t,'homework_check','submissions',{assignmentId:pub.assignmentId},fx.ctx).students;
  assert.equal(rec.find(s=>s.studentId===fx.students[0].id).pendingCount,1);
  assert.equal(rec.find(s=>s.studentId===fx.students[1].id).status,'not_submitted');
  for(const [index,key] of ['A','B'].entries()){
    const detail=fx.d.dispatch(fx.t,'homework_check','student_detail',{assignmentId:pub.assignmentId,studentId:fx.students[index].id},fx.ctx);
    assert.equal(detail.items.length,8);
    assert.ok(detail.items.every(i=>i.variantKey==='base'||i.variantKey===key));
  }
});
test('同一教师不能在另一班级上下文查询本班作业',()=>{
  const fx=fixture();const pub=fx.publish('首练');
  const other=A.createClass(fx.db,fx.t.id,'另一班');
  for(const [action,params] of [['review_summary',{}],['submissions',{}],['student_detail',{studentId:fx.students[0].id}]]){
    assert.throws(()=>fx.d.dispatch(fx.t,'homework_check',action,{...params,assignmentId:pub.assignmentId},{classId:other.id}),/无权查看该班级作业/);
  }
});
test('稀疏订正不能让上一轮遗漏答案伪装成当前作答',()=>{
  const fx=fixture();const pub=fx.publish('订正');
  const paper=fx.db.prepare('SELECT id FROM assignment_items WHERE assignment_id=? ORDER BY ordinal').all(pub.assignmentId);
  const student=fx.students[0];
  submitAnswers(fx.db,student.id,pub.assignmentId,{[paper[0].id]:'首次作答一'});
  setRevisionOpen(fx.db,fx.t.id,pub.assignmentId,true);
  submitAnswers(fx.db,student.id,pub.assignmentId,{[paper[1].id]:'第二次只交二'},{kind:'revision'});
  const detail=fx.d.dispatch(fx.t,'homework_check','student_detail',{assignmentId:pub.assignmentId,studentId:student.id},fx.ctx);
  assert.equal(detail.items[0].currentRound,null);
  assert.equal(detail.items[0].rounds[0].text,'首次作答一');
  assert.equal(detail.items[1].currentRound.text,'第二次只交二');
  const review=fx.d.dispatch(fx.t,'homework_check','review_summary',{assignmentId:pub.assignmentId},fx.ctx);
  assert.equal(review.items[0].answeredCount,0);
  assert.equal(review.items[1].answeredCount,1);
});
test('review and roster batch queries retain latest sparse revision and effective judgments without per-answer prepares',()=>{
  const fx=fixture(),pub=fx.publish('批量讲评');
  const paper=submitAndGrade(fx,pub,fx.students[0],'首次判错','wrong','错误');
  const answer=fx.db.prepare('SELECT id FROM answers WHERE assignment_item_id=?').get(paper[0].id);
  fx.d.dispatch(fx.t,'homework_check','correct',{answerId:answer.id,verdict:'correct',reason:'复核'},fx.ctx);
  submitAndGrade(fx,pub,fx.students[1],'另一个同学错答','wrong','错误');
  setRevisionOpen(fx.db,fx.t.id,pub.assignmentId,true);
  submitAnswers(fx.db,fx.students[0].id,pub.assignmentId,{[paper[1].id]:'订正未判'},{kind:'revision'});
  let count=0;
  const db={prepare(sql){count++;return fx.db.prepare(sql)}};
  const ctx={db,actor:fx.t,classId:fx.cls.id};
  const review=checkHandlers().homework_check.review_summary(ctx,{assignmentId:pub.assignmentId});
  assert.equal(count,6);
  assert.equal(review.submittedCount,2);
  assert.equal(review.items[0].answeredCount,1);
  assert.equal(review.items[0].wrongCount,1);
  assert.equal(review.items[1].pending,1);
  count=0;
  const roster=checkHandlers().homework_check.submissions(ctx,{assignmentId:pub.assignmentId});
  assert.equal(count,5);
  assert.equal(roster.students.find(x=>x.studentId===fx.students[0].id).pendingCount,1);
  assert.equal(roster.students.find(x=>x.studentId===fx.students[0].id).rounds,2);
  assert.equal(roster.students.find(x=>x.studentId===fx.students[1].id).judgedCount,1);
  fx.db.close();
});
