// 三个教师工具的定义（I-07）：描述即接口——Vika 靠 name/description/参数
// Schema 决定何时调用、怎么传参。每个工具一个 action 枚举 + 各动作参数。
// 动作实现按 Issue 逐步落地：I-07 只有 ping（空动作）；其余动作在
// I-08（build）、I-09（assign）、I-10/I-11（check）注册 handler。

const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const O = (description) => ({ type: 'object', description });
const A = (description) => ({ type: 'array', description });

export const TOOL_DEFINITIONS = [
  {
    name: 'homework_check',
    description: '检查批改：查看一份已发布作业的批改结果与全班讲评（错因分组、代表作答、优先核对）、单个学生的作答详情、教师改判与未判作答的教师手判、学情与掌握参考分；并承载批改管线（取待批作答、回写带逐字引文证据的自动判断）。教师问「批得怎么样 / 谁错在哪 / 某学生学得怎样」时调用。',
    actions: {
      ping: { description: '空动作：返回工具状态与可用动作列表，用于连通性检查。', params: {} },
      review_summary: {
        description: '全班讲评聚合：逐题错因分组（错因一致或原答相同才成组）、每组代表原答、空白/待判断/暂无法判断分开计数、优先核对列表。粒度为每人最近一次提交。',
        params: { assignmentId: S('作业 id；缺省取该班最近一份作业') },
      },
      submissions: {
        description: '逐学生提交状态（已交/未交/订正轮次）。',
        params: { assignmentId: S('作业 id') },
        required: ['assignmentId'],
      },
      student_detail: {
        description: '单个学生的作答详情：原题、逐题原答、判断与错因、改判历史。',
        params: { studentId: S('学生 id'), assignmentId: S('作业 id；缺省取最近一份') },
        required: ['studentId'],
      },
      correct: {
        description: '教师改判：对某条作答写更正（结论+理由），原判断保留在更正链中，迟到的自动判断不得覆盖。',
        params: {
          answerId: S('作答 id'), verdict: S('结论：correct / wrong / partial'),
          reason: S('改判理由'),expectedJudgmentId:{type:'string',nullable:true,description:'当前实际判定 ID；尚无则 null'},
        },
        required: ['answerId', 'verdict'],
      },
      manual_judge: {
        description: '教师手判：对尚无判断的作答给首次判断（结论+错因说明），不写更正链；已有判断的作答请用 correct 改判。',
        params: {
          answerId: S('作答 id'),
          verdict: S('结论：correct / wrong / partial / unjudgeable'),
          cause: S('错因说明（结论非 correct 时必填，长度受限）'),expectedJudgmentId:{type:'string',nullable:true,description:'当前实际判定 ID；尚无则 null'},
        },
        required: ['answerId', 'verdict'],
      },
      learning: {
        description: '学情与掌握参考分：按学生×观察目标返回做到什么、何处不稳、参考分与计分依据。只认首次正式作答；无可计分题时参考分为空。',
        params: { studentId: S('学生 id；缺省为全班汇总'), goalId: S('观察目标 id；缺省全部') },
      },
      fetch_pending: {
        description: '批改管线：取待批作答（含题目快照与冻结的判据版本），供批改执行方逐题判断。空白题不进管线。',
        params: { limit: N('最多取几条，默认 20'),assignmentId:S('可选：当前授权班级中实际作业ID'),studentId:S('可选：当前授权班级中实际学生ID') },
      },
      record_judgment: {
        description: '批改管线：回写一条自动判断。必须带与原答逐字匹配的引文证据；校验不过则该题进暂无法判断，不落伪造判断。',
        params: {
          answerId: S('作答 id'),taskId:S('fetch_pending 返回的实际批改任务 ID'),claimAttempt:N('fetch_pending 返回的领取轮次'),
          verdict: S('结论：correct / wrong / partial'),
          evidenceQuote: S('原答中的逐字引文'),
          cause: S('错因说明（结论非 correct 时必填，长度受限）'),
        },
        required: ['answerId', 'verdict', 'evidenceQuote'],
      },
    },
  },
  {
    name: 'homework_build',
    description: '构建分层作业：按观察目标、历史错因或单元范围出题，生成带分层变体（题集/难度配比/支持按收件人或分组不同）的作业草稿。教师说「出一份……练习 / 按上次错因再练 / 组一张综合卷」时调用。草稿不产生发布记录，发布走 homework_assign。',
    actions: {
      ping: { description: '空动作：返回工具状态与可用动作列表。', params: {} },
      context: {
        description: '取出题依据：当前判据版本、单元目标、观察目标、可复用的历史原题。综合试卷模式不返回个人学情。',
        params: { unit: S('单元'), mode: S('出题方式：by_goal / reinforcement / comprehensive') },
        required: ['unit'],
      },
      search_bank: {
        description: '仅在已授权班级的历史作业单元内检索经校验的合成教学题库；只返回题目与分类，不返回作答或答案。',
        params: { assignmentId: S('本人班级历史作业 id'), difficulties: A('可选难度枚举：基础 / 中等 / 困难'), concepts: A('可选：合成题库知识点枚举') },
        required: ['assignmentId'],
        localOnly: true,
      },
      plan: {
        description: '排题计划：按配额（配置数据）与分层方案计算每份变体的题量与难度/题型分布。配额是生成目标，不是最终分类。',
        params: {
          mode: S('出题方式：by_goal / reinforcement / comprehensive'),
          quotas: O('配额覆盖（可选）：total、difficultyMix、typeMix'),
          tierPlan: A('分层变体：[{key, support}]'),
        },
        required: ['mode'],
      },
      save_draft: {
        description: '保存草稿并校验：题型/难度分类齐全、难题须带考法类别、同卷去重、题量在配置上下限内。返回草稿与逐题校验结果。',
        params: {
          title: S('作业标题'), unit: S('单元'),
          items: A('题目：[{prompt, itemType, difficulty, examMethod, hint, goalId, variantKey}]，hint 为可选提示（分层支持层，学生可见）'),
          mode: S('出题方式'), quotas: O('本次配额（可选）'),
        },
        required: ['title', 'items'],
      },
      revise_classification: {
        description: '教师修改草稿中某题的分类；原分类与最终分类都保留，计分用最终分类。',
        params: {
          draftId: S('草稿 id'), itemId: S('题目 id'),
          classification: O('新分类：{itemType, difficulty, examMethod}'),
        },
        required: ['draftId', 'itemId', 'classification'],
      },
      delete_draft: {
        description: '教师删除自己的未发布草稿；已发布草稿不可删。',
        params: { draftId: S('草稿 id') },
        required: ['draftId'],
      },
    },
  },
  {
    name: 'homework_assign',
    description: '分发作业：把构建好的草稿发布给班级学生。发布即冻结（题目快照与判据版本定格，事后改题库/判据不影响已发布作业），收件人逐人绑定各自分层变体。教师说「发下去 / 发布给一班」时调用。',
    actions: {
      ping: { description: '空动作：返回工具状态与可用动作列表。', params: {} },
      publish: {
        description: '发布草稿：冻结快照与判据版本、按分层方案绑定收件人、事务写入。同一草稿不可重复发布。',
        params: {
          draftId: S('草稿 id'),
          recipients: A('收件人（可选）：[{studentId, variantKey}]；缺省全班按草稿变体'),
          dueAt: S('截止时间（可选）：ISO 时间，之后不再接受首次提交'),
        },
        required: ['draftId'],
      },
      status: {
        description: '分发与提交进度：应交/已交/未交名单。',
        params: { assignmentId: S('作业 id') },
        required: ['assignmentId'],
      },
      close: {
        description: '截止收答；订正轮是否开放由作业设置决定。',
        params: { assignmentId: S('作业 id') },
        required: ['assignmentId'],
      },
    },
  },
];

export function toolJsonSchema(tool) {
  const actionNames = Object.keys(tool.actions);
  return {
    name: tool.name,
    description: tool.description,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: actionNames, description: '要执行的动作' },
        params: { type: 'object', description: '动作参数，见各动作说明' },
      },
      required: ['action'],
    },
    actions: tool.actions,
  };
}

export function allToolSchemas() {
  return TOOL_DEFINITIONS.map(toolJsonSchema);
}
