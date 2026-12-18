# 子任务 06 交付物：Pi Core 集成（模型配置 + 集成报告 + 工具调用测试）

> 生成时间：2026-12-17（Asia/Shanghai）
> 依赖：`@earendil-works/pi-agent-core@1.10.0` + `@earendil-works/pi-ai@1.10.0`（Node >=22.19.0，本机 22.23.5）
> 所有 Pi Core / pi-ai API 均依据**实际安装的 .d.ts / .js 与真实运行探针**核验，未凭空编写。

## 1. 集成范围（对应子任务书 10 项工作内容）

| # | 子任务书要求 | 实现位置 | 说明 |
|---|-------------|----------|------|
| 1 | 初始化 Pi Core | `src/agent/model.ts` `createModelRuntime()` | 建 `Models` 运行时（内置 catalog 或自定义 provider） |
| 2 | 配置模型 Provider | 同上 + `MA_MODEL_PROVIDER` | 内置 provider（openai/anthropic/google/…43 个）走 pi-ai 内置 catalog；其它 id 作为自定义 OpenAI 兼容 provider |
| 3 | 配置 API Key | `MA_MODEL_API_KEY`（自定义，回落 `AGNES_API_KEY`）/ 内置 provider 走其标准 env | 通过 pi-ai `envApiKeyAuth` + `models.getAuth()` 解析；密钥脱敏（logger secrets） |
| 4 | 配置模型名称 | `MA_MODEL_ID` | 内置：catalog 查表（查不到即报错，不虚报）；自定义：单模型 provider |
| 5 | 建立 Agent System Prompt | `src/agent/system-prompt.ts` `buildAgentSystemPrompt()` | 角色 + 工作方法 + 工具族 + 安全护栏；**不写死手机操作步骤**（任务书 §6） |
| 6 | 接入 MCP Server | `src/agent/mcp-tools.ts` `connectMcpPhoneTools()` | 真 MCP `Client`（in-memory 传输）`listTools`/`callTool`；工具经子任务 05 `createPhoneMcpServer` |
| 7 | 实现基本对话循环 | `src/agent/index.ts` `MobileAgent.send()` | Pi Core `Agent`（`streamFn=Models.streamSimple`）一次用户轮 |
| 8 | 读取模型返回内容 | 同上（`AgentEvent` + 最后一条 assistant 文本） | 文本 + 工具调用 + stopReason + 模型错误 |
| 9 | 支持工具调用 | Agent 的 `AgentTool.execute` → MCP `callTool` → PhoneExecutor → Phone Bridge | 10 个 phone_* 工具全部可被模型调用 |
| 10 | 支持连续对话 | 同一 `Agent` 实例保留 transcript；`send()` 可多次调用 | `agent.messageCount` 观察增长 |

## 2. 架构（复用、不重复造轮子）

```
用户自然语言
   │
   ▼
MobileAgent.send(text)                (src/agent/index.ts)
   │  1) model.configured()? 否 → blocked:true（不造模型回复）
   │  2) Agent.prompt(text)          ← Pi Core Agent 循环
   ▼
Models.streamSimple (pi-ai)          (模型层，内置 catalog / 自定义 provider)
   │
   ▼  模型发起 phone_* 工具调用
AgentTool.execute (src/agent/mcp-tools.ts)
   │  真 MCP 协议：Client.callTool
   ▼
createPhoneMcpServer (src/mcp/server.ts, 子任务 05)
   │
   ▼
BridgeTaskExecutor.submit            (src/mcp/executor.ts, 子任务 05)
   │  手机在线 → 真实 Phone Bridge 任务；离线 → device_offline 明确错误
   ▼
Phone Bridge (src/bridge) → 手机 Auto.js 6
```

- **模型层**完全复用 pi-ai（`builtinModels()`/`createProvider()`/`openAICompletionsApi()`），未新写协议适配器。
- **工具层**完全复用子任务 05 的 MCP 服务与执行器，MCP 是唯一手机操作通道（约束：不得绕过 MCP 直接操作 Auto.js）。
- 关键核验事实（真实探针 `scripts/probe-pi.ts` 已验证后删除，结果并入本报告）：
  - `builtinModels().getProviders()` = 43 个 provider；`openai/gpt-4o-mini` 在 catalog（api=`openai-responses`）。
  - 自定义 provider `createProvider({api: openAICompletionsApi()})` + `envApiKeyAuth` + `models.getAuth()` 可解析 env 密钥（实测 `source=MA_MODEL_API_KEY`）。
  - Pi Core `Agent` + faux 脚本模型：能发起工具调用、工具真实执行、结果回流、第二轮连续对话（transcript 5→7 条消息）。

## 3. 模型配置文档（.env 项）

| 变量 | 含义 | 取值来源 |
|------|------|----------|
| `MA_MODEL_PROVIDER` | 模型 provider | 内置 catalog 的 43 个 id（如 `openai`）或自定义 OpenAI 兼容 id（如 `agnes`） |
| `MA_MODEL_ID` | 模型 id | 内置：该 provider catalog 内的 id；自定义：自定义单模型 id |
| `MA_MODEL_BASE_URL` | 自定义 provider 的 OpenAI 兼容 base URL | 必填（自定义）；内置 provider 留空 |
| `MA_MODEL_API_KEY` | 自定义 provider 密钥 | 回落 `AGNES_API_KEY`；内置 provider 用其标准 env（`OPENAI_API_KEY` 等） |
| `AGNES_API_KEY` | 已存在的环境密钥（本机，长度 51） | 作为自定义 provider 的回落 key |

配置示例（自定义 Agnes 网关，需用户补 base URL）：
```
MA_MODEL_PROVIDER=agnes
MA_MODEL_ID=agnes-3.0-flash
MA_MODEL_BASE_URL=<Agnes 的 OpenAI 兼容 /v1 地址>   # 本机未定义，需人工提供
MA_MODEL_API_KEY=<key 或留空走 AGNES_API_KEY>
```

## 4. 测试（工具调用测试 + 模型调用测试）

| 命令 | 覆盖 | 结果 |
|------|------|------|
| `npx vitest run tests/agent-model.test.ts` | 内置/自定义 provider 解析、catalog 查表、密钥就绪诚实判定 | 6 PASS |
| `npx vitest run tests/agent-mcp-tools.test.ts` | 10 工具识别 + 真 MCP callTool 成功/失败路径 | 4 PASS |
| `npx vitest run tests/agent-loop.test.ts` | Agent 循环：工具调用→真实结果回流→多轮连续对话；未配置不造回复 | 2 PASS |
| `npx vitest run tests/agent-mobile.test.ts` | `MobileAgent` 门面：工具识别 / 未配置 BLOCKED / 工具调用轮 | 3 PASS |
| `npm test`（全量） | 子任务 01–05 旧用例 + 06 新增，无回归 | 见汇总 |

## 5. 验收标准判定（子任务书 §验收标准）

| 验收项 | 状态 | 证据 |
|--------|------|------|
| 1. Agent 能正常接入模型 | **PASS（实机端点 2026-12-17）** | 用户配置端点 `http://127.0.0.1:8317/v1`（agnes-3.0-flash，AGNES_API_KEY），`dev-agent` 真实调用成功；`tests/agent-real-model.test.ts`（opt-in `MA_REAL_MODEL_TEST=1`）2/2 PASS |
| 2. 用户可以发送自然语言 | **PASS（代码）** | `MobileAgent.send(自然语言)` 真实入 Agent 循环（agent-mobile/agent-loop 用例） |
| 3. Agent 能正常回复 | **PASS（实机端点）** | `dev-agent` 单轮/多轮（`--turns`）真实回复成功；opt-in 测试断言 `PONG-real` 回复 |
| 4. Agent 能识别可用手机工具 | **PASS（代码）** | `agent.toolNames()` 返回 10 个 phone_*（agent-mcp-tools 用例逐一断言 = TOOL_NAMES） |
| 5. Agent 能调用一个手机 MCP Tool | **PASS（真实模型 + 真 MCP 协议）** | 真实模型发起 `phone_get_app_state` 调用，经真 MCP callTool 到执行器（opt-in 测试断言 `exec.calls[0].action === "get_app_state"`；`--bridge` 可达真实手机） |
|

> 说明：1/3 受「模型端点缺失」阻塞（本机 AGNES_API_KEY 无对应 base URL，非 LAN 域名无法解析）。
>

## 6. 模型端点实测记录（2026-12-17）

- 用户提供的端点：`base_url=http://127.0.0.1:8317/v1`，`env_key=AGNES_API_KEY`，`wire_api=responses`，`model=agnes-3.0-flash`。
- **实测 wire 修正**：服务端 `GET /v1/models` 报告 `supported_endpoint_types:["openai"]`；`POST /v1/chat/completions` **200 成功**（agnes-3.0-flash 返回 `PONG`）；`POST /v1/responses` **500**（未实现）。
  故本项目按 pi-ai `openai-completions` API 接入（`openAICompletionsApi()`），与实测可用端点一致；`wire_api=responses` 未采用（端点不支持）。
- 真实链路全通：`dev-agent`（单轮、多轮 `--turns`、工具调用轮）+ `tests/agent-real-model.test.ts`（opt-in，2/2 PASS）。
- `.env`（gitignored）已写入：`MA_MODEL_PROVIDER=agnes`、`MA_MODEL_ID=agnes-3.0-flash`、`MA_MODEL_BASE_URL=http://127.0.0.1:8317/v1`（key 走 ambient `AGNES_API_KEY`）。

## 7. 实机工具调用测试入口

```
npm run dev:agent -- --message="查询当前前台应用并告诉我包名"
# 真实手机（需手机 bridge.js 在线 + bridge 已启动）：
npm run dev:agent:bridge -- --message="打开设置应用并确认在前台"
# 多轮 / 交互：
npx tsx scripts/dev-agent.ts --turns="查前台|它是什么应用"
npx tsx scripts/dev-agent.ts --interactive
```
退出码：0=正常；1=模型错误/致命；2=工具调用出现 device_offline；3=模型未配置（不调用模型）。
