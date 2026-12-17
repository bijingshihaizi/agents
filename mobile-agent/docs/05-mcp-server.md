# 子任务 05 交付物：手机 MCP Server

> 生成时间：2026-12-17（Asia/Shanghai）
> 对应子任务书：`docs/work/子任务书 05：手机 MCP Server.md`
> 交付代码：`src/mcp/`（MCP 工具 + 执行器 + 服务装配）+ `scripts/run-mcp-stdio.ts`（stdio 服务）+ `scripts/dev-mcp.ts`（实机验收工具）
> 前置：子任务 02/04（Phone Bridge）+ 03（Auto.js 6 手机执行器）已完成并实机验证。

## 1. 设计原则（对照子任务书 §要求 1-10）

- **要求 1（当前稳定 MCP SDK）**：使用官方 `@modelcontextprotocol/sdk@^1.32.2`（Node ≥22；已装入 `dependencies`）。
- **要求 2/3（每个 Tool 有输入 Schema；校验失败返回明确错误）**：10 个工具全部带 zod 输入 Schema（`src/mcp/tools.ts`）。
  越界坐标 / 缺参等由 MCP SDK 的 schema 校验拦截，返回 `isError=true` + `MCP error -32602`；
  工具级业务校验（如 `launch_app` 无 package 又无 name）在 handler 内返回 `invalid_params` 明确错误。
- **要求 4（转发给 Phone Bridge）**：MCP 不直接操作 Auto.js，统一经 `BridgeTaskExecutor`
  （`src/mcp/executor.ts`）提交任务到 `BridgeStore`（Phone Bridge 的任务队列），手机轮询领取并执行。
- **要求 5（等待实际执行结果）**：executor 轮询任务直到**终态**（succeeded/failed/timeout/cancelled）才返回，
  不把「已提交」当成功。
- **要求 6（工具调用超时）**：executor 有 `toolTimeoutMs`（默认 `taskTimeoutMs + 5000`，可覆盖）。
  到点强制 `force-cancel` 在途任务并返回 `mcp_tool_timeout`，不让调用无限挂起。
- **要求 7（保留工具调用日志）**：每次工具调用经结构化 logger 记录
  `mcp task created`（taskId/action/params/deviceOnline）与 `mcp task terminal`（status/ok/error），
  脱敏规则沿用 `src/logger`（access token 不落明文）。
- **要求 8（设备离线返回明确错误）**：设备未注册 → 返回 `device_offline`（含重启指引），不虚报成功。
- **要求 9（不允许 MCP 直接操作 Auto.js）**：MCP 层只有「MCP 工具 → Bridge 任务 → 手机执行」这一条通道；
  本阶段 `src/phone/` 仍是占位（子任务 03 的真实执行在 `phone-runtime/`，Auto.js 侧）。
- **要求 10（不允许假造执行成功）**：返回结构里的 `ok` 只来自 bridge 终态 `status==="succeeded"`；
  超时/离线/失败一律 `ok=false` + 明确 error 文本。

### 数据流

```
MCP Client（Pi Core / 任意 MCP 客户端）
   │  JSON-RPC over stdio 或 in-memory
   ▼
McpServer（src/mcp/server.ts，10 个 phone_* 工具）
   │  参数校验（zod schema）
   ▼
PhoneExecutor（src/mcp/executor.ts：createTask → 轮询到终态 → 超时/离线兜底）
   │  BridgeStore.createTask(device, action, params)
   ▼
Phone Bridge（src/bridge/，既有 HTTP 服务）
   │  GET /api/tasks/next → 手机领取并执行（Auto.js 6, phone-runtime）
   │  POST /api/tasks/:id/started … /result 回传
   ▼
真实手机（Auto.js 6）执行动作并回传真实结果
```

> MCP 与 Bridge 共享同一个 `BridgeStore`（`bridge.store`），因此「MCP 工具创建的任务」
> 与「手机实际领取执行的任务」是同一个——真实执行，非模拟。

## 2. MCP 工具清单（10 个）

| MCP 工具 | 映射手机动作 | 输入参数（zod） | 只读? | 副作用 | 说明 |
|---|---|---|---|---|---|
| `phone_get_screen` | `get_screenshot` | `saveDir?`, `fileName?`（string） | 只读 | 无（落盘 PNG 并读回验证） | 手机保存截图并 `files.size/read` 读回验证，返回 path/size |
| `phone_get_ui_tree` | `get_ui_tree` | `maxNodes?`（int 1..3000，默认 800） | 只读 | 无 | 无障碍控件树，超限 `truncated=true` |
| `phone_click` | `click` | `x`,`y`（int 0..20000，必填） | — | 有 | 点击屏幕坐标 |
| `phone_long_press` | `long_press` | `x`,`y`, `durationMs?`（int 100..5000，默认 800） | — | 有 | 长按 |
| `phone_swipe` | `swipe` | `fromX,fromY,toX,toY`（int），`durationMs?`(50..30000)，`steps?`(1..100) | — | 有 | 滑动 |
| `phone_input` | `input_text` | `text`（string，必填），`clear?`(bool)，`focus?`({x,y}) | — | 有 | 输入文字，可选先点 focus 聚焦 |
| `phone_launch_app` | `launch_app` | `package?`(string)，`name?`(string)，二者至少其一 | — | 有 | 启动应用；缺二者返回 `invalid_params` |
| `phone_back` | `back` | （无） | — | 有 | 返回上一页 |
| `phone_wait` | `wait` | `ms`（int 0..60000，必填） | — | 有（等待） | 设备侧等待 UI 稳定 |
| `phone_get_app_state` | `get_app_state` | （无） | 只读 | 无 | 当前前台应用（本构建走无障碍根节点包名） |

> 坐标上限 0..20000 与手机执行器 `phone-runtime/actions.js` 的 `COORD_MAX` 一致；
> 各动作在手机上仍会按其原生链路做真实校验（越界/未命中/不可用都会返回明确错误）。

### 返回结构（`CallToolResult`）

每个工具返回：
- `content[0].text`：`JSON.stringify({ ok, status, taskId, data, error, ... })`（人类/LLM 可读）；
- `structuredContent`：同结构对象（严格消费）；
- `isError`：`!ok`。

`status ∈ { succeeded, failed, timeout, cancelled, offline }`。成功时 `data` 为手机回传的动作数据；
失败时 `error` 为手机/executor 的明确错误文本。

## 3. 参数文档示例

**phone_click**
```json
{ "name": "phone_click", "arguments": { "x": 540, "y": 1000 } }
```
成功：`{ "ok": true, "status": "succeeded", "data": { "x":540,"y":1000,"method":"...","coordinatesVerified":true }, "isError": false }`
越界：`isError=true`，`content[0].text` 含 `MCP error -32602 ... x`。

**phone_swipe**
```json
{ "name": "phone_swipe", "arguments": { "fromX":540,"fromY":1900,"toX":540,"toY":600,"durationMs":800 } }
```

**phone_launch_app**（缺参数校验）
```json
{ "name": "phone_launch_app", "arguments": {} }
-> { "ok": false, "status": "failed", "error": "invalid_params: launch_app requires at least one of 'package' or 'name'." }
```

**设备离线**
```json
{ "name": "phone_back", "arguments": {} }
-> { "ok": false, "status": "offline", "error": "device_offline: device \"sea-al00\" is not registered ... start the phone runtime ... then retry." }
```

## 4. 调用方式

### A. 独立 stdio 服务（真实 MCP 客户端可 spawn）
```bash
# 一个进程同时提供 MCP(stdio) 与 Phone Bridge(HTTP)，工具即转给手机
npm run mcp:stdio
```
MCP 客户端（如 Claude Desktop / Pi Core）配置：
```json
{ "mcpServers": { "phone": { "command": "npx", "args": ["tsx","scripts/run-mcp-stdio.ts"] } } }
```
（本工具已验证 `initialize` + `tools/list` 走真实 JSON-RPC 返回 10 个工具，见 §5.4。）

> 超时预算提示：bridge 每任务超时默认 `MA_TASK_TIMEOUT_MS=30000`（ms），MCP 执行器预算 =
> 其 + 5000ms。慢动作（尤其 `get_ui_tree` 大控件树）可能超过该预算而被 bridge 判 `timeout`；
> 手机侧轮询器单线程，期间无法领取后续任务，后续调用会被 MCP 执行器强制取消（如实报
> `mcp_tool_timeout`）。实机验收时可用 `npm run test:mcp -- --timeout=90000 --uitree=150`
> 放宽任务超时并降低 ui_tree 节点上限（`dev-mcp.ts` 自 2026-12-17 实机首轮后新增）。

### B. 进程内调用（Pi Core 集成，子任务 06 用）
```ts
import { BridgeServer } from "src/bridge/server.js";
import { mcpServerForBridge } from "src/mcp/index.js";
const bridge = new BridgeServer({ /* ... */ }); await bridge.start();
const mcp = mcpServerForBridge(bridge, { deviceId, taskTimeoutMs, logger });
// mcp 是标准 McpServer：connect(transport) 后由 MCP 客户端调用 10 个工具
```

## 5. 测试报告

> 明确区分：代码测试（本机，已实际执行）与真实手机测试。**真实手机测试已于 2026-12-17 round-4
> 完成：10/10 工具实机 PASS（V5#1~#9），V5#10 日志机制 PASS。**

### 5.1 单元测试（本机，2026-12-17 实际执行）
| 命令 | 结果 | 退出码 |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm test`（全量，9 文件） | **89/89 passed** | 0 |
| `npx vitest run tests/mcp-executor.test.ts tests/mcp-server.test.ts` | 11/11 passed | 0 |

子任务 05 新增用例（在 04 的 78 基础上 +11）：
- `tests/mcp-executor.test.ts`（5）：succeeded 携带真实 data；failed 携带手机 error；
  未注册 → `device_offline`；任务永不定态 → MCP 层超时 + 强制取消（`mcp_tool_timeout`）；
  `isDeviceAvailable()` 语义。
- `tests/mcp-server.test.ts`（6，**真实 MCP Client 经 in-memory 传输驱动全部 10 工具**）：
  `tools/list` 恰好 10 个；每工具转发到正确手机动作+参数；`phone_get_screen` 透传 saveDir/fileName；
  `launch_app` 缺参返回明确错误且**不触发执行器**；越界坐标被 schema 校验拦截（`isError`）且**不触发执行器**；
  手机报失败以 `isError` + 设备错误文本返回。

### 5.2 集成验证（MCP 协议链路，本机，无手机）
`npm run test:mcp:readonly`（`MA_DEVICE_ID=mcp-test-dev`，无人手机注册，`--waitMs=1500`）：
- 真实 MCP `Client` 连到真实 `McpServer`，`tools/list` 返回 10 工具；
- 4 个只读工具调用均返回 `status=offline` + `device_offline ...` 明确错误（**不虚报成功**）；
- 退出码 2（设备未注册，符合 dev-mcp 约定）。
- 证明「MCP Client → MCP Server → 执行器 → Bridge」链路真实可用；只差手机把任务执行掉。

### 5.3 新增/修改文件
- 新增：`src/mcp/{types,executor,tools,server,index}.ts`、
  `scripts/run-mcp-stdio.ts`、`scripts/dev-mcp.ts`、
  `tests/mcp-executor.test.ts`、`tests/mcp-server.test.ts`、本文件。
- 修改：`src/index.ts`（导出 mcp + 保持旧导出）、`package.json`（0.4.0→0.5.0；
  新增 `@modelcontextprotocol/sdk`、`mcp:stdio`/`test:mcp`/`test:mcp:readonly` 脚本）。

### 5.4 stdio JSON-RPC 实探（本机）
spawn `tsx scripts/run-mcp-stdio.ts`，驱动：
- `initialize` → `serverInfo = mobile-agent-phone v0.5.0`，`capabilities.tools` 在，`protocolVersion=2025-06-18`；
- `tools/list` → 10 工具全名正确；`phone_click` 有 `inputSchema.properties={x,y}` 且 `required=[x,y]`；
  `phone_get_screen.annotations={title,readOnlyHint:true,openWorldHint:true}`；`phone_back` 无必填项。

### 5.5 实机验证（V5#1~#10，**2026-12-17 round-4 已闭环 10/10 PASS**）
在真实手机（Auto.js 6）运行 `phone-runtime/bridge.js` 指向本服务后，从 **home 屏**起执行
`npm run test:mcp -- --timeout=120000 --uitree=100`（逐个调 10 工具；慢机可调大 `--timeout`、调小
`--uitree`）。可用参数：`--timeout`（bridge 任务超时，默认 60s）、`--uitree`（ui_tree 节点上限，默认 200）、
`--offline`（设备离线窗口，默认 180s，防长动作期间手机不发心跳被误判离线）、`--only=`、`--readonly`、`--waitMs`。
（手机无需重新上传 bridge.js：子任务 05 未改动任何手机侧文件。）

**实机结果（round-4/5，手机 HUAWEI SEA-AL00 @ 192.168.5.17 ↔ 电脑 192.168.5.3:8130）**：
`[dev-mcp] summary: 10/10 tools ok`，退出码 0。V5#1~#9 全部 `succeeded`（手机真实执行）：
get_screen 落盘+读回、get_ui_tree（--uitree=100）、click(540,1000)、long_press、swipe、
input（"mobile-agent-mcp"）、launch_app（com.android.settings 前台切换验证）、back、wait(1500ms)、
get_app_state。
**V5#10 PASS（round-5）**：`logs/dev-mcp.log` 全量核验 10 条 `mcp task created` + 10 条 `mcp task terminal`
按 taskId 一一对应、全部 `succeeded`，动作顺序 get_screenshot→get_ui_tree→click→long_press→swipe→
input_text→launch_app→back→wait→get_app_state，与 10 个工具一一吻合（约束 7「保留工具调用日志」闭环）。
对应 `docs/PROJECT_STATUS.md` 的 V5 清单：

| 编号 | 调用点 | 状态（round-4 2026-12-17） |
|---|---|---|
| V5#1 | `phone_get_screen` | **PASS**（succeeded，落盘+读回） |
| V5#2 | `phone_get_ui_tree` | **PASS**（succeeded，--uitree=100） |
| V5#3 | `phone_click` `{540,1000}` | **PASS**（succeeded） |
| V5#4 | `phone_long_press` / `phone_swipe` | **PASS**（succeeded ×2） |
| V5#5 | `phone_input` | **PASS**（succeeded） |
| V5#6 | `phone_launch_app` `com.android.settings` | **PASS**（succeeded，前台切换） |
| V5#7 | `phone_back` | **PASS**（succeeded） |
| V5#8 | `phone_wait` `{1500}` | **PASS**（succeeded） |
| V5#9 | `phone_get_app_state` | **PASS**（succeeded） |
| V5#10 | 全程工具调用日志 | **PASS**（round-5：`logs/dev-mcp.log` 10+10 审计行一一对应、全 succeeded） |

> 手机离线时 `npm run test:mcp` 会逐工具如实报 `device_offline`（退出码 2）。round-4 前
> 历经三轮工具层调优（bridge 任务超时 / MCP 客户端 60s 默认请求超时 / 设备离线窗口，详见
> `docs/PROJECT_STATUS.md`「子任务 05 实机验证记录」），round-4 从 home 屏起 10/10 全过。
> 若后续再遇个别工具超时，按该记录加大 `--timeout` / 调小 `--uitree` / 确认手机 UI 未卡死。

## 6. 已知限制（如实记录，不扩范围）
- 设备/任务仍是**内存态**（`BridgeStore`）：`mcp:stdio` 进程重启会丢任务队列（持久化属后续 Memory/子任务 08+）。
- `get_app_state` 在本 Auto.js 6 构建走无障碍根节点包名（`getCurrentApp` 不可用，子任务 03 VERIFY#18 结论），
  工具如实返回该来源，不虚报「getCurrentApp」。
- 各动作 API 的实机可用性以子任务 03 VERIFY 表为准；MCP 层只负责转发与等待，不改动手机执行逻辑。
