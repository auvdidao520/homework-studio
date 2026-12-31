// 工具分发（I-07）：Vika 调用三个工具的统一入口。
// 职责：按定义校验参数 → 校验调用者身份与班级范围（服务端为准）→
// 按当前班从 OpenViking 召回相关记忆 → 交给动作 handler。
import { TOOL_DEFINITIONS } from './definitions.mjs';
import { getRecallProvider } from './recall.mjs';
import { isClassTeacher } from '../accounts.mjs';

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
};

export function validateParams(actionDef, params) {
  const p = params ?? {};
  for (const name of actionDef.required ?? []) {
    if (p[name] === undefined || p[name] === null || p[name] === '') {
      throw new ToolError('invalid_params', `缺少必填参数 ${name}`);
    }
  }
  for (const [name, spec] of Object.entries(actionDef.params ?? {})) {
    if (p[name] === undefined || (p[name]===null&&spec.nullable===true)) continue;
    const check = TYPE_CHECKS[spec.type];
    if (check && !check(p[name])) {
      throw new ToolError('invalid_params', `参数 ${name} 类型应为 ${spec.type}`);
    }
  }
  return p;
}

export function createDispatcher({ db, handlers = {}, recallProvider = null }) {
  const tools = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
  const registry = new Map();
  const register = (tool, action, fn) => {
    if (!registry.has(tool)) registry.set(tool, new Map());
    registry.get(tool).set(action, fn);
  };
  for (const t of TOOL_DEFINITIONS) {
    register(t.name, 'ping', () => ({
      ok: true, tool: t.name, actions: Object.keys(t.actions),
    }));
  }
  // handlers 可为单个映射或映射数组；按 工具→动作 逐项合并，
  // 不同来源对同一工具的动作互补而不是互相覆盖。
  const handlerSets = Array.isArray(handlers) ? handlers : [handlers];
  for (const set of handlerSets) {
    for (const [tool, actions] of Object.entries(set)) {
      for (const [action, fn] of Object.entries(actions)) register(tool, action, fn);
    }
  }
  const recall = recallProvider ?? getRecallProvider(db);

  function dispatch(actor, toolName, action, params = {}, context = {}) {
    if (!actor || !actor.id) throw new ToolError('unauthenticated', '调用者未登录');
    if (actor.role !== 'teacher') throw new ToolError('forbidden', '三个工具只对教师开放');
    const tool = tools.get(toolName);
    if (!tool) throw new ToolError('unknown_tool', `未知工具 ${toolName}`);
    const actionDef = tool.actions[action];
    if (!actionDef) throw new ToolError('unknown_action', `工具 ${toolName} 没有动作 ${action}`);
    const p = validateParams(actionDef, params);
    const classId = context.classId ?? p.classId ?? null;
    if (classId && !isClassTeacher(db, classId, actor.id)) {
      throw new ToolError('forbidden', '无权访问该班级范围');
    }
    const recalled = actionDef.localOnly ? { scope: { classId }, memories: [] } : recall.recall({ teacherId: actor.id, classId, query: context.query ?? '' });
    const fn = registry.get(toolName)?.get(action);
    if (!fn) throw new ToolError('not_implemented', `${toolName}.${action} 尚未落地`);
    return fn({ db, actor, recall: recalled, classId }, p);
  }

  return { dispatch, register };
}
