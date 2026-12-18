# 子任务 07 交付物：Agent 任务规划与执行引擎（任务规划 + 执行控制 + 实机测试报告）

> 生成时间：2026-12-18（Asia/Shanghai）
> 依赖：`@earendil-works/pi-agent-core@1.10.0` + `@earendil-works/pi-ai@1.10.0`（Node >=22.19.0，本机 22.23.5）
> 所有 Pi Core / pi-ai API 均依据**实际安装的 .d.ts / .js 与真实运行探针**核验，未凭空编写。
> 范围约束：只交付「任务规划 + 执行控制 + 结果总结 + 实机测试」，不提前做 Memory(08)/Skills(09)/日志追踪(10)/安全授权(11) 的核心内容；子任务 06 的对话循环保留不动。

## 1. 实现范围（对应子任务书 9 项工作内容）

| # | 子任务书要求 | 实现位置 | 说明 |
|---|-------------|----------|------|
| 1 | 任务理解 task_understand | `src/agent/planner.ts` `TaskPlanner.understand()` | **真实模型** `completeSimple` 调用 → 结构化理解（goal / acceptance / approach / completionCriteria / highRiskExpected），非 canned 答案 |
| 2 | 任务拆解 task_decompose | `src/agent/planner.ts` `TaskPlanner.plan()` | 有序、**有上限**（maxSteps）、可核验的**步骤计划**；未知工具/越界步骤被丢弃；计划是**咨询性产物**（不写死进 prompt 当配方） |
| 3 | 操作步骤生成 | `TaskPlanner.planForModel()` | 渲染成 system-prompt 片段，明确"根据真实结果重新规划、不盲目照做" |
| 4 | 逐步调用 MCP | `src/agent/executor.ts` `TaskEngine.execute()` | 复用 Pi Core Agent 工具循环（逐步 `AgentTool.execute` → 真 MCP 协议 → PhoneExecutor → Phone Bridge），**未改子任务 05/06 契约** |
| 5 | 读取执行结果 | `TaskEngine` 订阅 `tool_execution_end` | 每个真实执行记录进 `steps[]`（工具/参数/成败/结果文本） |
| 6 | 根据结果调整后续步骤 | Pi Core Agent 循环本身 | 工具真实结果回流模型上下文，模型据此决定下一步（非硬编码流程） |
| 7 | 失败重试 + 熔断 | `beforeToolCall` 失败断路器 | 连续 `failureBreakerLimit`（默认 3）次失败即停；配合"不盲目重复同一失败调用"的 system-prompt 约束 |
| 8 | 任务终止（最大步数/最大时间/不无限循环） | `beforeToolCall` + `finishTurn` + `agent.abort()` 三重护栏 | 步数上限 `step_limit`、**同参重复**循环守卫 `loop_detected`（不能无限循环/失败后不盲目重复）、墙钟时限 `time_limit`（deadline 到点 `abort()` 干净终止在途长调用） |
| 9 | 任务结果总结 | `TaskEngine.summarize()` + `parseVerdict()` | **真实模型**总结 + 保守判定 `ACHIEVED/NOT_ACHIEVED/UNKNOWN`（绝不伪造成功）；模型不可用时退回**确定性诚实摘要** |
| 附加 | 高风险操作暂停并请求授权 | `beforeToolCall` 授权门 + `authorize` 回调 | 高风险工具（计划标记 ∪ `highRiskTools`）首次调用**暂停**，调用 `authorize(tool,args)`；拒绝 → `authorization_denied` 并终止（不盲目重试） |

### 高风险工具静态基线
`READ_ONLY_TOOLS`（只读）：`phone_get_screen` / `phone_get_ui_tree` / `phone_get_app_state` / `phone_wait`；
`SIDE_EFFECT_TOOLS`（有副作用）：`phone_click` / `phone_long_press` / `phone_swipe` / `phone_input` / `phone_launch_app` / `phone_back`。
（子任务 11 会把"暂停并请求授权"升级为真正的用户确认 UX；本子任务先提供可注入的授权门，默认在实机验收脚本中由"操作者在场"自动放行。）

## 2. 架构（复用、不重复造轮子）

```
用户自然语言任务
   │
   ▼
TaskEngine.execute(task, {plan, maxSteps, maxTimeMs, authorize, ...})   (src/agent/executor.ts)
   │  1) plan? → TaskPlanner.plan()  ← 真实模型: understand + decompose
   │  2) model.configured()? 否 → blocked_unconfigured（不造结果）
   │  3) 构建 Agent(streamFn=Models.streamSimple, tools=MCP phone tools,
   │        beforeToolCall=护栏, finishTurn=守卫回退, toolExecution="sequential")
   ▼
Pi Core Agent 工具循环（逐步调用）
   │  护栏: 步数上限 / 同参重复守卫 / 失败熔断 / 高风险授权 → {block, terminate}
   ▼
AgentTool.execute (src/agent/mcp-tools.ts, 子任务 06)
   │  真 MCP 协议: Client.callTool
   ▼
createPhoneMcpServer (src/mcp/server.ts, 子任务 05)
   ▼
BridgeTaskExecutor.submit (src/mcp/executor.ts, 子任务 05)
   │  手机在线 → 真实 Phone Bridge 任务；离线 → device_offline 明确错误（不造假成功）
   ▼
Phone Bridge (src/bridge) → 手机 Auto.js 6
   │
   ▼  读回真实结果 → 模型决定下一步 / 汇总
TaskEngine.summarize()  ← 真实模型总结 + VERDICT（保守判定）
```

- **规划层**新增（planner.ts）：两个真实模型调用（理解 + 拆解）+ 咨询性计划片段。
- **执行控制层**新增（executor.ts）：三重护栏（proactive `beforeToolCall` / reactive `finishTurn` / deadline `abort()`）+ 保守模型判定 + 诚实摘要。**不改** 05/06 的 MCP / 模型 / Agent 契约，纯扩展。
- 工具执行 `sequential`（单手机单线程）：使步数上限对"总调用尝试数"确定性地生效。

### 关键核验事实（真实 .d.ts / .js 探针）
- Pi Core `AgentOptions` 支持 `beforeToolCall(ctx) -> BeforeToolCallResult{block?, reason?, terminate?}` 与 `finishTurn(ctx) -> {action:"end"|undefined}`；`Agent.abort()` 干净终止在途 run（`runWithLifecycle`/`handleRunFailure`，`stopReason="aborted"`）。
- agent-loop：`beforeResult.block` → 立即生成 error 工具结果（`terminate` 时整批终止）；`shouldTerminateToolBatch` 需**整批**结果都 `terminate=true` 才停；`finishTurn` 返回 `{action:"end"}` 在 turn 间结束 run；`stopReason` 为 `error/aborted` 时循环硬退出。→ 据此把护栏做成"能终止整批 + 在 turn 间收尾"的组合。
- pi-ai `Models.completeSimple(model, {systemPrompt, messages}, opts)` 已验证存在（`dist/models.js` L484）：用于规划/总结/判定的**非流式**单次调用（fidelity：真模型，非虚构）。

## 3. 配置 / 运行入口

无新增 `.env` 项（复用子任务 06 的 `MA_MODEL_*` + 桥接 `MA_*`）。实机验收脚本 `scripts/dev-task.ts`（新增）参数：

| 参数 | 含义 | 默认 |
|------|------|------|
| `--task="..."` | 自然语言任务 | 内置"打开设置并确认在前台" |
| `--plan` | 先跑 task_understand + task_decompose（真实模型） | 关 |
| `--max-steps=N` | 最大工具调用尝试数 | 12 |
| `--max-time=MS` | 最大墙钟时间 | 600000 |
| `--high-risk auto\|always` | 高风险放行策略 | auto（操作者在场自动放行） |
| `--approve` | high-risk=always 时自动批准 | 关 |
| `--tool-timeout=MS` | 单工具（桥接任务）超时 | `MA_TASK_TIMEOUT_MS` |

`package.json` 脚本：`dev:task`（=`tsx scripts/dev-task.ts`）、`test:task`（=`dev-task.ts --plan --approve`）；版本 0.6.0 → **0.7.0**。

退出码：0=verdict ACHIEVED 且 completed；1=未达成（如实，见 stopReason/summary）；3=模型未配置（不调用模型）。

## 4. 代码测试（全部实际执行 2026-12-18）

| 命令 | 覆盖 | 结果 |
|------|------|------|
| `npx tsc -p tsconfig.json --noEmit` | 全仓类型 | 0 错误 |
| `npx vitest run tests/task-planner.test.ts` | 结构化理解 + 有上限步骤计划 + 未知工具丢弃 + 容错 JSON 解析 | 4 PASS |
| `npx vitest run tests/task-executor.test.ts` | 多步完成(ACHIEVED) / 步数上限 / 同参循环守卫 / 失败熔断 / 高风险拒绝/放行 / 未配置 BLOCKED / planner+executor 集成 | 9 PASS |
| `npm test`（全量） | 子任务 01–06 旧用例 + 07 新增，无回归 | **117 passed（+13 新）** |
| `npx vitest run tests/task-real-model.test.ts`（opt-in `MA_TASK_REAL_TEST=1`） | 真实模型规划 + 真 MCP 调用 + 真实结果回流 + 模型判定 | **1 PASS（结构）**：真实模型出 1 步计划；`get_app_state` 经真 MCP 落到桥接；设备离线时**如实** `device_offline`，模型判定 `NOT_ACHIEVED`（**非伪造成功**） |

> 判定：`success` 只在 `stopReason==="completed"` 且模型判定 `ACHIEVED` 时为 true；任何护栏/上限/错误/拒绝都**不**计为成功。工具级 `ok`（设备层成功）与业务判定（`VERDICT`）分离（对应总体任务书 §5"工具执行成功不代表业务动作成功"）。

## 5. 验收标准判定（子任务书 §验收标准）

子任务书要求："至少完成 3 个真实多步骤手机操作任务。"

| 验收项 | 状态 | 证据 |
|--------|------|------|
| 引擎代码 + 执行控制 | **PASS（代码 + 单测）** | 上表 13 项单测 + 全量 117/117，三重护栏/授权/判定/摘要全部覆盖 |
| 真实模型规划 + 执行链路 | **PASS（真实模型，实机）** | 实机 V7#1~#3（2026-12-18 03:12–03:15，手机在线）：真实模型三次出计划 + 真 MCP 调用 + 真实手机执行 + 真实结果回流；设备离线时的结构层证据见 `tests/task-real-model.test.ts`（如实 `device_offline`/`NOT_ACHIEVED`，不造假） |
| 实机 3 个多步骤任务（真实手机） | **2 PASS + 1 部分 PASS（V7#2 达成度判定待 429 恢复重跑）** | V7#1 **PASS（实机）**：launch_app 设置 + get_app_state 均 succeeded，用户目视确认；V7#3 **PASS（实机）**：6 步全 succeeded，模型判定 ACHIEVED，退出码 0；V7#2 **多步骤执行 PASS**（8 步真实执行，浏览器 + 搜索页真实打开），末轮模型遇 Agnes 429 速率限制 → model_error/UNKNOWN，达成度判定 **PENDING DEVICE TEST**（429 恢复后 `npm run dev:task -- --task="打开浏览器，搜索关键词 X，把结果告诉我" --plan` 重跑即闭环） |

> 诚实边界：本子任务**代码与测试全部 PASS，且 3 个实机多步骤任务已于 2026-12-18 在手机在线时执行**（记录见 §6「实机验证记录」）：V7#1/V7#3 全链路达成（模型判定 ACHIEVED / 用户目视确认）；V7#2 多步骤真实执行达成（搜索页打开），但末轮模型请求遇 Agnes 免费层 429 速率限制，引擎如实 model_error/UNKNOWN、未伪造成功——该任务的**达成度判定**保留 PENDING DEVICE TEST，待 429 恢复后重跑闭环。

## 6. 实机测试报告 / 待验证清单（V7）

### 实机验证记录（2026-12-18 03:12–03:15，手机 HUAWEI SEA-AL00 @ sea-al00 在线，桥接 8130 同进程）
| 编号 | 命令 | 关键事实 | 定案 |
|------|------|---------|------|
| V7#1 | `dev:task --task="打开设置应用并确认在前台" --plan --approve` | 真实模型 3 步计划；高风险授权门在 `phone_launch_app` 处**暂停**后自动放行（policy=auto）；`launch_app(com.android.settings)` taskId 06c63462 **succeeded**；`get_app_state` taskId c3d1816c **succeeded**；用户目视确认设置页打开 | **PASS（实机）** |
| V7#2 | `dev:task --task="打开浏览器，搜索关键词 X，把结果告诉我" --plan` | 真实模型 6 步计划；执行 8 步：`launch_app(com.android.chrome)` 失败（`launch_unavailable: VERIFY#17`，本机无 Chrome 包/启动 API 限制）→ 模型改 `name:"Chrome"` 再失败 → 改 `name:"浏览器"` **成功**（华为浏览器 com.huawei.browser）；`get_ui_tree`×2（92/78 节点）+ `click(540,2200)` + `click(540,170)` 全 **succeeded**；搜索/地址栏页已打开（模型结论"点击搜索框并输入 X"）；随后模型请求遇 **Agnes 429 免费层速率限制** → `stopReason: model_error`，判定 `UNKNOWN`，`success=false`，**引擎如实未伪造成功** | **多步骤执行 PASS；达成度判定 PENDING（429 恢复后重跑）** |
| V7#3 | `dev:task --task="连续多步：点 A、等 B、返回、再确认" --plan` | 真实模型 6 步计划；`click(100,100)` / `wait 2000` / `get_screenshot`（434,265 字节 verified）/ `back` / `wait 1000` / `get_screenshot`（145,756 字节 verified）**6 步全 succeeded**；`stopReason: completed`；模型总结 `VERDICT: ACHIEVED`（原文逐条核对 6 步）；退出码 0 | **PASS（实机）** |

> 实机关键结论：① 任务规划模块在真实模型 + 真实手机上三次全部产出可用计划；② 执行控制模块的护栏（步数/循环/熔断）在本轮**未被误触发**（真实任务自然收敛），高风险授权门在 V7#1 真实暂停过一次；③ 失败重试：V7#2 中模型对 `launch_unavailable` 自主换参重试 2 次后改道成功（非盲目重复同一调用）；④ 诚实性：429 外部故障如实落 `model_error` + `UNKNOWN`，未转为伪造成功。

实机入口（手机 `bridge.js` 在线 + `npm run dev:task` 起的同进程桥接）：

| 编号 | 任务（自然语言） | 预期 | 状态 |
|------|------------------|------|------|
| V7#1 | `--task="打开设置应用并确认在前台"` `--plan --approve` | 计划含 `phone_launch_app` + `phone_get_app_state`；真机执行→判 `ACHIEVED` | **PASS（实机 2026-12-18 03:12，taskId 06c63462/c3d1816c；用户目视确认设置页打开）** |
| V7#2 | `--task="打开浏览器，搜索关键词 X，把结果告诉我"` `--plan` | 多步：launch→input/点击搜索→读取→总结；业务判定 | **多步骤执行 PASS（实机 2026-12-18 03:13，8 步真实执行：2 次 launch 失败如实上报→换名成功→ui_tree×2+click×2 全 succeeded，搜索页已打开）；任务达成度判定 PENDING DEVICE TEST（末轮模型请求遇 Agnes 429 速率限制，`model_error`/UNKNOWN，如实未伪造成功；429 恢复后重跑闭环）** |
| V7#3 | `--task="连续多步：点 A、等 B、返回、再确认"` `--plan` | 步数/循环/失败护栏不被触发时正常收敛；重复失败则 `failure_circuit`/`loop_detected` 如实终止 | **PASS（实机 2026-12-18 03:14，6 步全 succeeded，`completed` + 模型判定 `ACHIEVED`，退出码 0）** |

实机已发生的**结构证据**（手机离线，2026-12-18）：
- `dev-task --plan --task="查询前台应用" --max-steps=4`：真实模型 1 步计划；`get_app_state` 经真 MCP 落到桥接 → `device_offline`；模型总结 `VERDICT: NOT_ACHIEVED`（原文指出设备离线）；退出码 1（**未伪造成功**）。
- `tests/task-real-model.test.ts`（opt-in）：`task planned {steps:1, goal:"Determine the name of the app currently in the foreground..."}`；两次 `get_app_state` 均 `device not registered`（模型诚实重试后放弃）；1/1 PASS（17.3s）。

## 7. 已知问题与风险
- **Agnes 免费层 429 速率限制（V7#2 末轮，2026-12-18 03:14）**：模型端点 http://127.0.0.1:8317/v1 在 V7#2 最后一轮模型请求返回 429（API rate limit for free users），引擎如实 model_error + 判定 UNKNOWN（诚实未伪造成功）。属外部配额限制，非引擎缺陷；配额恢复后重跑 V7#2 即闭环（命令见 §6）。高频连跑（03:12–03:14 三次 dev-task）更易触发。
- **launch_app 按包名启动受限（V7#2 实机，VERIFY#17 已知项复现）**：com.android.chrome 与 name Chrome 均 launch_unavailable（本 Auto.js 6 构建 + 该机器无对应启动路径）；name 浏览器 可启动华为浏览器（com.huawei.browser）。模型自主换参改道成功——属引擎「按结果调整」的正面证据；浏览器类任务建议文案直接指定可启动名（如「浏览器」）。
- **手机未连（历史状态，已于 2026-12-18 03:12 起解除）**：V7 实机验证时手机 sea-al00 在线，三轮记录见 §6。
- **规划是咨询性的**：`planForModel` 只是 system-prompt 片段；真正下一步仍由模型据真实结果决定（符合任务书"不得写死手机操作逻辑"）。若模型偏离计划而仍成功，属正常；计划命中率高则更稳。
- **判定依赖模型**：`VERDICT` 由真实模型判；离线/失败会判 `NOT_ACHIEVED/UNKNOWN`（保守），不会误判 `ACHIEVED`。模型不可用时退回确定性摘要（`summarySource:"fallback"`，判定固定 `UNKNOWN`，不虚报）。
- **`deviceStatus().port` 打印为 undefined**（`probe` 观察）：`BridgeServer` 未把绑定端口回填该字段；不影响功能（桥接确在 8130 监听），记录在案，留待子任务 10（可观察性）统一处理。
- 高风险"暂停并请求授权"当前为**可注入授权门**（`authorize` 回调，实机脚本按"操作者在场"自动放行）；真正的用户确认 UX / 令牌级安全属子任务 11。

## 8. 本次（子任务 07）修改文件

新增：
- `src/agent/planner.ts`（`TaskPlanner` / `TaskPlan` / `TaskPlanStep` / `TaskUnderstanding` / `parseJsonObject` / `assistantText` / `READ_ONLY_TOOLS` / `SIDE_EFFECT_TOOLS`）
- `src/agent/executor.ts`（`TaskEngine` / `TaskExecutionResult` / `TaskStopReason` / `TaskVerdict` / `ExecutedStep` / `parseVerdict`；三重护栏 + 保守判定 + 诚实摘要）
- `scripts/dev-task.ts`（实机验收入口，退出码 0/1/3）
- `tests/task-planner.test.ts`（4）、`tests/task-executor.test.ts`（9）、`tests/task-real-model.test.ts`（1，opt-in `MA_TASK_REAL_TEST=1`）
- `docs/07-task-planning-engine.md`（本文件）

修改：
- `src/index.ts`（导出 planner + executor 公共 API；保留 bridge/mcp/agent 旧导出）
- `package.json`（0.6.0 → 0.7.0；脚本 +`dev:task` / `test:task`）
- `docs/PROJECT_STATUS.md`（本子任务状态）

> 说明：子任务 06 的 `src/agent/index.ts`（`MobileAgent` 对话循环）未改动；07 为**并行扩展**（planner/executor），二者共用 `ModelRuntime`/`McpPhoneTools`/MCP 服务契约。

