# 子任务 01 交付物：环境与依赖验证报告

> 生成时间：2026-12-16（Asia/Shanghai）
> 执行主机：Windows 开发机
> 本报告全部结论均来自实际命令输出，不含假设。

## 1. 本机运行环境

| 项目 | 实测值 | 状态 |
|------|--------|------|
| Node.js | v22.23.5 | ✅ 满足 Pi Core 要求 `>=22.19.0` |
| npm | 10.9.9 | ✅ |
| npm registry | https://registry.npmmirror.com（已配置镜像） | ✅ 可访问 |
| TypeScript | 本地安装 5.x（devDependency） | ✅ |
| 严格类型检查 | `tsc --noEmit` 通过（退出码 0） | ✅ |

## 2. 目录结构（已建立）

按任务书建议建立：

```
mobile-agent/
├── src/
│   ├── agent/        # 占位（子任务 06 实现 Pi Core 集成）
│   ├── bridge/       # 占位（子任务 02/04 实现 Phone Bridge）
│   ├── phone/        # 占位（子任务 03 实现 Auto.js 执行器）
│   ├── mcp/          # 占位（子任务 05 实现 MCP Server）
│   ├── memory/       # 占位（子任务 08 实现 Memory）
│   ├── skills/       # 占位（子任务 09 实现 Skills）
│   ├── security/     # 占位（子任务 11 实现 Security）
│   ├── logger/       # 已实现：基础日志模块（本任务）
│   ├── config/       # 已实现：统一配置 + 环境变量/.env 读取（本任务）
│   └── index.ts      # 已实现：入口，启动时打印配置基线
├── phone-runtime/    # 预留（手机端 Auto.js 6，子任务 03）
├── skills/           # 预留（子任务 09）
├── data/             # 预留（SQLite 等运行时数据，子任务 08）
├── logs/             # 日志输出目录（logger 写入）
├── tests/            # 已实现：config + logger 单元测试
├── scripts/          # 已实现：Pi Core 验证脚本
├── docs/
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── vitest.config.ts
└── README.md
```

## 3. Pi Core 依赖调研结论（重要）

通过 npm registry 检索与实测确认：

- **“Pi Core” = `pi-mono` agent 框架**（仓库 `github.com/badlogic/pi-mono`）。
- npm 上存在多份同描述的分叉/占位包（`@earendil-works/*`、`@oh-my-pi/*`、`@f5-sales-demo/*` 等）。
- **`@mariozechner/pi-agent-core` 等旧线已被官方标记 deprecated**，官方注明
  “please use @earendil-works/pi-agent-core instead going forward”。
- 因此本骨架选用**当前活跃主线 `@earendil-works/*` v1.10.0**：

| 包 | 版本 | 说明 |
|----|------|------|
| `@earendil-works/pi-agent-core` | 1.10.0 | Agent 循环/状态/工具（Agent Core 核心） |
| `@earendil-works/pi-ai` | 1.10.0 | 统一 LLM 层（自动发现 openai/anthropic/google/bedrock 等 provider） |
| `@earendil-works/pi-schema` | 1.10.0 | 依赖的 schema 基础 |

- `pi-ai` 已内置 provider SDK（`openai`、`@anthropic-ai/sdk`、`@google/genai`、AWS Bedrock），
  因此**无需重复引入这些依赖**。

## 4. Pi Core 最小调用验证（实际导出，非假设）

`node --input-type=module -e "import ... from '@earendil-works/pi-agent-core'"` 实测：

- 顶层导出 9 个符号：`Agent`、`DEFAULT_AGENT_IDENTITY`、`agentLoop`、
  `agentLoopContinue`、`runAgentLoop`、`runAgentLoopContinue`、`runToolCall`、
  `setDefaultStreamFn`、`streamProxy`。
- `Agent`（读自 `dist/agent.d.ts`）关键构造：
  - 必须提供 `streamFn: StreamFn`（模型调用函数，来自 pi-ai）。
  - 提供 `beforeToolCall` / `afterToolCall` 钩子（用于授权/日志，契合子任务 11 安全需求）。
  - 提供 `steer` / `followUp` / `abort` / `waitForIdle` 等控制 API。
- 这些类型均经真实 `.d.ts` 核验，后续子任务 06 集成时**不凭空假设 API 名称**。

验证脚本：`npm run verify:pi-core`（脚本 `scripts/verify-pi-core.ts`）。

## 5. 模型调用基础依赖状态

- 已安装：`pi-ai` 携带各 provider SDK，**依赖本身可用**。
- 实际完成一次真实模型调用需要：① provider API key；② 出网访问。
- 当前环境仅有 `AGNES_API_KEY`，**没有** `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` /
  `GOOGLE_API_KEY` / `AWS_BEARER_TOKEN`。
- 因此：**真实模型调用本阶段未执行（NOT RUN / BLOCKED），未用模拟结果冒充**。
  真实调用将在子任务 06（Pi Core 集成）中，在具备 key 与网络时完成。

## 6. 已执行的测试

| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npm install` | 成功，added 137 packages | 0 |
| `npx tsc -p tsconfig.json --noEmit` | 成功（0 错误） | 0 |
| `npm test`（vitest） | 7 passed (2 files: config 4, logger 3) | 0 |
| `npm run dev`（tsx src/index.ts） | 正常启动并打印配置基线 | 0 |
| `npm run verify:pi-core` | 正常输出 Pi Core 验证报告 | 0 |

## 7. 风险 / 待人工事项

- 模型 key 未配置 → 真实模型调用待子任务 06 完成。
- Auto.js 6 的 API 兼容性尚未在本阶段验证（属子任务 03 范围，遵循“先实际核验”原则）。
- 本机使用 npmmirror 镜像；若切换 Ubuntu NUC 部署，需确认 registry 可达性。
