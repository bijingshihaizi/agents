# 子任务 10：任务追踪与错误恢复 — 追踪文档

> 交付物之一。记录一次 Agent 任务如何被完整追踪、按 taskId 还原、并定位失败到模块/步骤。
> 最近更新：2026-12-18。对应代码版本 `mobile-agent@0.10.0`。

## 1. 追踪单元：taskId 与 stepId

- **taskId（任务级，唯一）**：一次 Agent 任务 = 一个追踪（`TaskTrace`）。`TaskTrace` 缺省用
  `randomUUID()` 生成 v4 taskId，也可由操作员显式指定（`new TaskTrace({ taskId })`）。
  每次任务都拥有独立、唯一的 taskId，绝不与其他任务混用。
- **stepId（步骤级，唯一）**：每次工具调用（执行步骤）拥有唯一 stepId
  （`<taskFrag>-<seq>` 形式，seq 在该任务内自增）。同一任务内两步 stepId 不同。
- **bridgeTaskId（手机执行）**：MCP 工具落到 Phone Bridge 时会带一个 bridge 侧任务 UUID；
  追踪把该 id 也记在对应步骤上，于是**手机执行记录 ↔ 追踪步骤**可以互相跳转。

三者关系：`taskId ⊃ { stepId* }`，每个 stepId 上可挂 0..n 个 bridgeTaskId（重试）。

## 2. 记录的事件（子任务书「记录」清单 → 事件类型）

| 子任务书要求 | 事件 kind | 说明 |
|---|---|---|
| 用户任务 | `task.started` | 自然语言任务文本 + 执行选项（maxSteps/maxTimeMs/highRisk） |
| Agent 任务计划 | `task.plan` | 模型产出的目标 + 有序步骤（advisory，非配方） |
| 每个执行步骤 | `step.start` / `step.end` | 每步一个 stepId；end 带 ok/error/分类 |
| 每次模型工具调用 | `tool.call` | 模型发出的工具名 + 参数（MCP 参数原样） |
| MCP 工具参数 | `tool.call` (params) | 与 tool.call 同事件；参数整体持久化 |
| 手机执行结果 | `tool.result` | ok/bridgeTaskId/结果文本/错误 + 分类 |
| 关键截图 | `screenshot` | 与 task/step/bridgeTask 关联（path/size/verified） |
| 错误信息 | `error.record` | 统一分类后的 code + module + step + detail |
| 重试过程 | `retry.record` | repeat / loop_detected / failure_circuit / replan |
| 最终结果 | `task.finished` | stopReason + verdict + success + summary + 计数 |

## 3. 统一错误分类（12 个 code）

`src/trace/errors.ts` 的 `classifyError()` 把**本项目实际产生的**错误文本映射到固定
code + 责任模块。规则按「先匹配先命中」排序；未知文本落 `unknown_error`（保留 moduleHint，
绝不武断改码）。

| code | 中文 | 责任模块（默认） |
|---|---|---|
| `network_error` | 网络错误 | phone-bridge |
| `device_offline` | 设备离线 | phone-bridge |
| `accessibility_error` | 无障碍服务异常 | phone-action |
| `control_not_found` | 控件未找到 | phone-action |
| `operation_timeout` | 操作超时 | phone-bridge / mcp / phone-action（按来源细分） |
| `invalid_params` | 参数错误 | phone-action / phone-bridge（按层） |
| `model_error` | 模型调用失败 | model |
| `mcp_call_error` | MCP 调用失败 | mcp |
| `screenshot_error` | 截图失败 | phone-action |
| `action_unavailable` | 设备能力缺失 | phone-action |
| `task_cancelled` | 任务取消 | phone-bridge |
| `unknown_error` | 未知错误 | 调用方 moduleHint |

## 4. 按 taskId 还原一次完整任务

持久化：`new TaskTrace({ traceDir })` 把每个事件追加写到
`<traceDir>/<taskId>.jsonl`（一行一事件，首行是 header 带 taskId）。

还原（离线，不重跑）：

```ts
import { TaskTrace } from "./src/trace/index.js";

const trace = TaskTrace.load("logs/traces/<taskId>.jsonl");
const view = trace.replay();      // 结构化：started/plan/steps/errors/retries/finished
const failure = trace.failure();  // { code, module, stepId, tool, detail } | null
```

`replay()` 重建每一步（含每次 attempt 的 params/ok/bridgeTaskId/结果文本）、截图、错误、重试与
最终结果；`failure()` 直接回答「失败在哪个模块、哪个步骤」，优先级：
1. 某步骤内工具调用失败（最具体，带分类）；
2. 任务级 stopReason 映射（控制流停止：step_limit/time_limit/loop_detected/model_error/...）；
3. 任务级 error.record（排除通用 unknown 兜底）。

## 5. 与执行引擎的集成（加法，不改变原行为）

`TaskEngine`（子任务 07）新增可选注入：
- `trace?: TaskTrace` — 提供即用（外部自建）；
- `traceDir?: string` — 未提供 trace 时按任务自建一份并持久化；
- `traceSecrets?: string[]` — 持久化自由文本中脱敏（token/API key）。

未配置时（不传 trace 也不传 traceDir），引擎结果对象**不**含 `taskId/traceFile/failure`
字段，行为与子任务 07 字节级一致（由 `tests/trace-engine.test.ts` 的「byte-compatible」用例保证）。

`scripts/dev-task.ts`（实机验收入口）默认开启追踪，输出：
- `[dev-task] trace : logs/traces/<taskId>.jsonl (taskId=...)`
- 失败时：`[dev-task] failed in module <m> at step <s> (code=<c>): ...`

## 6. 故障模拟（代码层，非实机）

`scripts/dev-trace-faults.ts` 用**真实 `TaskEngine` + pi-ai faux 模型 + 脚本化执行器**驱动 7 个
场景（成功基线 / 控件未找到 / 设备离线 / MCP 超时 / 无障碍异常 / 参数错误 / 步数上限），
每个场景写一份 JSONL 追踪再离线回放定位。输出报告到 `logs/traces/fault-report.{json,md}`。

> 诚实边界：这是**代码层故障模拟**（无网络、无手机）。实机故障回归仍归
> **PENDING DEVICE TEST**，与本报告分离。

## 7. 测试证据（子任务 10 实际执行）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm run test:trace`（errors 16 + task-trace 11 + engine 4 = 31） | **31/31 PASS** | 0 |
| `npm test`（全量回归） | **216/216 PASS**（3 项 opt-in 实机测试跳过） | 0 |
| `npm run trace:faults`（代码层故障模拟 7 场景） | 7/7 定位 PASS，allPass=true | 0 |

## 8. 文件清单（子任务 10 新增/修改）

- 新增 `src/trace/{errors.ts, types.ts, task-trace.ts, index.ts}`
- 新增 `tests/{trace-errors, trace-task-trace, trace-engine}.test.ts`
- 新增 `scripts/dev-trace-faults.ts`
- 修改 `src/agent/executor.ts`（加法注入 trace / 记录事件 / failure 字段）
- 修改 `src/config/index.ts`（`traceDir` + `MA_TRACE_DIR`）
- 修改 `src/index.ts`（导出 trace 公共 API）
- 修改 `scripts/dev-task.ts`（默认追踪 + 失败定位输出）
- 修改 `package.json`（0.9.0 → 0.10.0；+`test:trace`/`trace:faults`）
- 修改 `.env.example`（+`MA_TRACE_DIR`）