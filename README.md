# homework-studio

分层作业设计平台：帮教师按学生实际作答证据设计、布置分层作业的工作台。
围着一次课堂作业闭环：**设计 → 发布 → 收答 → 批改 → 讲评/学情 → 再设计**。
分层的是任务和支持，不是给学生定级。

## 环境要求

- Node.js ≥ 22.5（见 package.json 的 engines；服务端用 node:sqlite）
- 零第三方依赖，无构建步骤：克隆下来即可运行

## 快速开始

```bash
# 1. 启动服务（新平台唯一服务端，默认 http://127.0.0.1:8095/）
node src/server.mjs

# 2. 创建第一个教师账号（系统无公开注册，首个账号经数据层创建；
#    之后可在「账号」页继续新建教师账号）
node -e "
import('./src/db.mjs').then(async ({ openDb }) => {
  const A = await import('./src/accounts.mjs');
  const db = openDb('data/homework-studio.sqlite');
  A.createUser(db, { role: 'teacher', username: 'demo', displayName: '演示老师', password: 'demo1234' });
  console.log('已创建教师账号 demo');
});"

# 3. 导入内置题库（33 道高等数学 A1 题目，幂等：按题面去重，重复导入不产生副本）
node scripts/import-question-bank.mjs data/homework-studio.sqlite
```

然后浏览器打开 http://127.0.0.1:8095/teacher.html ，用刚建的账号登录：
在「班级管理」建班并导入学生 → 在「出题」页从题库选题或手编题目、存草稿、发布 →
学生在 http://127.0.0.1:8095/student.html 登录作答 → 教师在「检查批改看板」看讲评与学情。

> 注意导入脚本的默认数据库路径是 `data/homework.sqlite`，与服务默认库
> `data/homework-studio.sqlite` 不同，导入时请显式传路径（见上面第 3 步）。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HS_PORT` | `8095` | 服务监听端口（仅监听 127.0.0.1） |
| `HS_DB_PATH` | `data/homework-studio.sqlite` | SQLite 数据库文件路径 |

会话附件上传存放在 `data/uploads/`（按会话分目录）。

教师会话页每位教师、每个班级仅使用一个稳定的发送会话；旧会话记录仅按真实消息序号统一呈现，不迁移、不删除，旧操作按原始会话授权。班级切换隔离工作台记录，不意味着 Vika Core 模型上下文隔离。旧会话 API 仍兼容；共享个人 Core 仅用于明确授权的合成演示，不适用于真实教学数据。

## 三个教师工具

平台的业务能力收敛为三个工具，会话页的斜杠命令是确定性入口，页面是同一批工具的图形界面：

| 工具 | 斜杠命令 | 做什么 | 对应页面 |
|---|---|---|---|
| 检查批改 | `/check` | 讲评汇总、逐生提交与判定、教师改判/手判、学情与掌握参考分 | 检查批改看板（dashboard.html） |
| 构建作业 | `/build` | 按目标/配额出题、草稿与题目分类、发布时快照冻结 | 出题（compose.html） |
| 分发作业 | `/assign` | 发布草稿为作业、查状态、关闭作业 | 作业（assignments.html） |

自然语言消息的设计意图是由 Vika（OpenViking SuperAgent）理解后调用同一批
工具执行；未联调 Vika 时，平台只落库记录、不假装执行。

## 页面清单（public/）

- 教师端：teacher.html（会话）、compose.html（出题）、dashboard.html（检查批改看板）、
  assignments.html（作业）、notifications.html（通知）、classes.html（班级管理）、criteria.html（判据管理）、
  quotas.html（旧链接兼容，班级默认配额位于出题页高级设置）、account.html（账号）
- 学生端：student.html（登录、作答、回执、结果与订正）；根路径 `/` 也指向学生端
- 旧平台页面（index.html、classroom.html、pilot.html）已于 I-15 移入 `archive/`

## 测试

```bash
npm test   # node --test，跑 test/ 下全部测试（含页面启动冒烟）
```

## 目录

- `src/` — 服务端：server.mjs 是唯一服务（`npm start` 即它）；accounts / criteria / build /
  assign / grading / check / learning / submissions / question-bank 等为其模块
- `public/` — 前端页面（原生 HTML/JS，无构建）
- `scripts/` — 运维脚本（题库导入）
- `test/` — 测试（node --test）
- `archive/` — 旧平台归档（只读）：旧入口、旧页面、旧测试、契约样例与旧库都在这里，见 archive/README.md
- `data/` — 运行时数据（SQLite 库、上传附件）

## 关于旧平台

旧平台（8080 证据工作台等四个旧入口、旧页面、旧数据库）已于 I-15 统一归档至
`archive/`（只读），主线不再引用；`npm start` 即新平台服务 `src/server.mjs`。
旧平台的完整说明在 archive/docs/legacy-platform-readme.md。

## 接入已有 OVSA / Vika 部署（可选）

通用的 [外部连接器 0.2](https://github.com/volcengine/OpenViking/blob/af644c391375898692b8bdd3c16be9e9e8f67561/superagent/docs/external-connector.md)，不是某个 Bot 的私有 API。**由连接器向工作台拉取消息**；不用公开 OVSA 端口，也不用在工作台启动模型 CLI。未配置时自然语言只保存，三个斜杠命令照常使用。

1. 为教学配一个**独立 Core/agent 身份**，独立工作目录、数据目录和最小权限 OV 用户。可复用同一安装、OV 服务和模型供应商；不要复用个人 Core 的数据、会话、工具或 IM 凭据。[同一个 Core 的所有连接器共享会话](https://github.com/volcengine/OpenViking/blob/af644c391375898692b8bdd3c16be9e9e8f67561/superagent/docs/connector-protocol.md)。选无 shell/个人文件/跨空间检索能力的受限教学运行环境；不具备隔离条件就不要启用。此版每个工作台绑定一位教师、一个班级，不是多租户网关。
2. 工作台进程设置 `HS_VIKA_TEACHER` 和 `HS_VIKA_CLASS` 为班级所属的真实教师和班级 ID，`HS_VIKA_TOKEN` 为专用随机口令（例如本地生成 32 随机字节的十六进制串）。只保存在受保护的服务配置中；不要放入前端、仓库或提交命令参数。重启工作台以生效。
3. 将 `scripts/vika-connector.mjs` 和 `docs/vika-prompt.md` 安装在教育 agent 可访问的位置，按以下片段给该 agent 的 `externalConnectors` **追加**一项，并把同一 id 加入其 `connectors`。保留教学环境现有的主通道。此适配器只支持对已投递消息做定向回复，不能作发主动通知的主通道，不接收个人 IM。请使用机器上的实际绝对路径：

   ```json
   {"id":"homework","command":"/usr/bin/node","args":["/srv/homework/scripts/vika-connector.mjs","/run/secrets/homework-connector.json"],"prompt":"/srv/homework/docs/vika-prompt.md"}
   ```

   第二个参数是仅连接器可读、权限 0600 的配置文件，内容形如 `{"url":"https://<工作台内网域名>","token":"<与工作台相同的专用令牌>"}`。地址必须是工作台根地址，不是 OV 数据库 URL；同机可用 `http://127.0.0.1:<工作台端口>`。工作台默认只监听回环；跨机用受控的 HTTPS 反代或私有隧道，不要把数据库、管理端口或接口直接暴露到公网。重启**教育 agent**加载连接器；不用重启个人服务。
4. 用绑定教师登录，选绑定班级，在教师聊天页发一句普通消息。“已排队”不代表执行完成；浏览器会显示回执。可让 AI 提出查看班级讲评、保存草稿或发布指定草稿的操作：参数先展示，发布操作额外显示真实草稿名、班级、收件人及人数；空名单不能发布，省略名单仅在单变体时解析为当前全班。确认时校验展示版本，范围变化须刷新重新确认。点击确认后才调用平台已有业务逻辑。未授权的动作仅为文本，绝不会执行。人工提议模式不自动回传成绩、附件、全班名册或工具结果；自动路径须显式开启。没有模型凭据、模型没答复或连接器离线时，不会伪造回复。

停用：移除工作台三个环境变量并重启，移除教学 agent 对应连接器。未完成的队列保留；请求创建后 5 分钟内允许相同事件 ID 重投，之后停止投递和页面轮询，显示结果未知，不创建新任务。迟到的合法回执仍保存，刷新会话即可看到。重新绑定同一身份只会继续有效期内的请求。令牌轮换需更新两端。这里验证的是平台、协议进程与回执的集成，不代表任一生产模型或 IM 已实测。

可选的真实 Core 授权回归（不调用模型、不发 IM）：检出上文固定的 OpenViking 提交，安装其 superagent 依赖后，设置 `HS_OVSA_TEST_ROOT=/absolute/path/to/OpenViking/superagent/packages/daemon` 运行 `node --test test/vika.test.mjs`；该用例使用真实事件解析、Store 和 ActionService，实际调用本项目连接器进程。


### 自动错题 → 分层草稿（显式开启）
在上述隔离教学 Core / 工作台配置基础上，工作台设置 `HS_VIKA_AUTO_DRAFT=1` 后重启服务，同时更新教学连接器脚本与 prompt。默认 0，保留人工提议模式。**这不是 OVSA 原生自定义 MCP 工具注册**：协议 0.2 通过现成的 `reply_message` 运送严格的 versioned JSON 调用信封，服务端按绑定教师/班级白名单实际执行，再由连接器发出同一会话的服务端工具结果事件（`actor.type=app`），禁止把模型文本当执行证明。适用于支持该版本通用 Connector 的运行时，不要求额外 CLI 或开放 RPC。
- 自动只允许 `homework_check.review_summary`（真实班级讲评，当前单元配额），以及基于同一请求真实讲评证据的 `homework_build.save_draft`；不能发布、删改草稿或成绩、访问其他班、用户路径、URL。草稿必须有两个独立非 base 变体；base 共有题，每个完整变体的实际卷面（共有题 + 专属题）满足当前配额上下限，草稿存储总题数独立上限 180；单一卷面的旧规则不变。发布只能选择满足草稿冻结配额的完整卷面：base 自身达标时可作为独立卷，只有共享题而不足配额时不能选择 base；有命名变体时不得省略收件人的 variantKey。固定每卷 8 或 60 题都可以分层。每题引用本次已判错/部分正确的题目，保存前复核当前证据，继续使用原业务校验。不提供逐学生分配，此步骤只创建草稿。证据 ID 与数量校验不能证明题目教学质量，教师仍须审阅后再发布。
- 流程只给教学 Agent 发送必要的题面、目标及汇总判断计数（**不发送学生身份、逐字答案、错因自由文本、个人学情或代表作答**）。题面截断清楚标示，归因是模型建议不是已证实事实。工具调用、证据引用与真实结果持久化存于 `vika_tool_steps`，教师会话展示平台工具结果；教学运行时可能在自己的会话/OV 空间留存这些聚合资料，应按相应数据授权管理。
- 单绑定范围一次一个流程，后续请求排队，避免 Core freshness fence 抢占；全程沿用根请求的 5 分钟期限、每个事件稳定 ID、最多四次自动调用。单次回执 UTF-8 不超过 64 KiB；长题量可在独立教学 Core 配置 `OV_SUPERAGENT_MAX_REPLY_CHARS=65536`，使用紧凑 JSON，若仍超出则停止并告知教师，勿盲目重试。重复回执仅返回原接受凭据，绝不重复执行；晚到自动调用不执行；中断后业务提交结果不明则停止重做，教师检查看板；合法迟到普通回复仍可保留。
- 示例：教师发送“看看上次哪些题错了，按错误出基础和挑战两套分层练习”。Core 调用讲评、接收真实聚合结果、带实际证据 ID 调保存草稿，工作台回真实草稿 ID；发布始终经教师手动确认。生产模型和个人 IM 未验证；先在独立受限教学环境用测试数据验收，确认模型确实遵循协议和权限后才能启用。


### 教师网页逐生分配与发布
教师在出题页打开草稿，即可看到本班名单及符合草稿冻结配额的完整卷面。收件人默认全不选；可显式全选，或逐人勾选、选择变体与提示支持。base 若只是不足配额的共有题不会成为可选卷面。关闭提示支持时，学生接口不发送该生的题目提示；历史未指定支持设置的作业保留原提示行为。教师预览实际班级、名单、每人变体、实际题量、支持和截止时间，再单击确认才发布。预览凭据一次性、5分钟有效；取消、改名单或草稿、班级 roster 变化、重新预览、服务重启均须重新确认。学生只取得 base+自己的完整变体，未选同班学生不收到该份作业或通知。学生名单仅用于本地教师页面和发布接口，不送入教学模型。单卷旧无名单 API 行为保留，但新网页不隐式全班发布。

### 合成教学演示：旧草稿 AI 修订提案（默认关闭）
仅在已确认当前绑定班级与所选题目全为合成演示数据时，由部署者显式配置 `HS_VIKA_REVISION_PROPOSALS=1` 与 `HS_VIKA_PROPOSAL_DATA_MODE=synthetic-demo`，并使用本版本的连接器和 `docs/vika-prompt.md`。不要在共享个人 Core 中开启真实学生或真实教学数据的提案；独立教学 Core 的真实数据授权尚未实现。没有这些配置，不展示入口，且服务器拒绝请求。需要更新 connector 和 prompt 以让模型可靠识别专用提案事件。
教师打开未发布草稿，选 1–20 道已保存题、输入意图、明确同意将这些题的题面/提示/教师参考答案、目标及冻结配额送入模型。本次请求绑定草稿 ID、revision、快照哈希。连接器返回的是专用 JSON 修订提案，不会直接保存。教师查看真实前后差异后确认，草稿修改、版本留痕、提案消费同一 SQLite 事务。原稿版本变化或已发布则拒绝；放弃后迟到回复不会改稿。第一版不能通过 AI 增删题、改变变体/观察目标或发布；手工编辑功能保持不变。单次模型输入最多 48 KiB UTF-8，较大草稿可只选部分题。合成测试验证了 UI、协议事件、权限和原子事务；不是实际生产模型质量或真实学生数据验收。