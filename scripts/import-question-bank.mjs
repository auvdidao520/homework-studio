// 题库导入（I-25）：把内置题目集导入指定数据库，幂等（按题面去重）。
// 用法：node scripts/import-question-bank.mjs [数据库路径]（默认 data/homework.sqlite）
import { openDb } from '../src/db.mjs';
import { importQuestionBank, importPythonQuestionBank, importLeetCodeQuestionBank } from '../src/question-bank.mjs';

const args = process.argv.slice(2);
const python = args.includes('--python');
const leetcode = args.includes('--leetcode');
const paths = args.filter(a=>a!=='--python'&&a!=='--leetcode');
if ((python&&leetcode)||paths.length>1 || paths.some(a=>a.startsWith('--'))) throw new Error('用法：node scripts/import-question-bank.mjs [数据库路径] [--python | --leetcode]');
const path = paths[0] ?? 'data/homework.sqlite';
const db = openDb(path);
const { added, total, backfilled } = python ? importPythonQuestionBank(db) : leetcode ? importLeetCodeQuestionBank(db) : importQuestionBank(db);
console.log(`导入完成：新增 ${added} 道，题库共 ${total} 道（数据库 ${path}）${backfilled ? `，补填提示 ${backfilled} 道` : ''}`);

db.close();
