# Mobile Agent

电脑端个人手机操作 Agent：用自然语言下达任务，Agent 通过大语言模型理解与规划，
调用 MCP 工具，再经 Android 手机上的 **Auto.js 6** 执行真实操作。
项目基于 **Pi Core**（`@earendil-works/pi-*`）+ Node.js + TypeScript。

> 本仓库当前完成**子任务 01（项目骨架与依赖验证）**。
> 各模块（Agent / Bridge / Phone / MCP / Memory / Skills / Security）目前为占位，
> 由后续子任务依次实现，请勿假设其已具备功能。

## 1. 环境要求

- Node.js **>= 22.19.0**（Pi Core 硬性要求；本机 v22.23.5 满足）
- npm
- 模型调用另需 provider API key（见 `.env.example`）与出网权限

## 2. 安装

```bash
npm install
```

## 3. 配置

```bash
cp .env.example .env
# 按需填写：桥接地址/端口、设备 ID、访问令牌、模型 provider 与 key
```

所有关键参数（局域网地址、端口、设备 ID、模型等）均来自环境变量/`.env`，
**代码中不硬编码**。环境变量优先于 `.env`。

| 变量 | 默认 | 说明 |
|------|------|------|
| `MA_BRIDGE_HOST` | `0.0.0.0` | Phone Bridge 绑定地址（手机可达的局域网地址） |
| `MA_BRIDGE_PORT` | `8130` | Phone Bridge 端口 |
| `MA_DEVICE_ID` | `sea-al00` | Auto.js 6 设备标识 |
| `MA_ACCESS_TOKEN` | （空） | 可信局域网访问令牌；设置后会在日志中脱敏 |
| `MA_MODEL_PROVIDER` | `openai` | 模型 provider（pi-ai 支持多 provider） |
| `MA_MODEL_ID` | `gpt-4o-mini` | 模型标识 |
| `OPENAI_API_KEY` 等 | （空） | provider 密钥（pi-ai 读取对应标准变量） |
| `MA_LOG_LEVEL` | `info` | 日志级别 debug/info/warn/error |

## 4. 启动

```bash
npm run dev          # tsx 直接运行 src/index.ts（开发）
npm start            # 先编译再运行 dist（生产）
```

`npm run dev` 会打印一份配置基线（bridge 地址/端口、设备 ID、模型等）并写入 `logs/`。

## 5. 编译与测试

```bash
npm run typecheck    # tsc --noEmit 严格类型检查
npm run build        # 编译到 dist/
npm test             # vitest 单元测试（config + logger）
npm run verify:pi-core  # Pi Core 依赖与最小调用验证
```

## 6. 目录说明

- `src/config/`  统一配置 + 环境变量/.env 读取（已实现）
- `src/logger/`  基础日志模块，支持文件输出与令牌脱敏（已实现）
- `src/index.ts` 入口（已实现）
- `src/{agent,bridge,phone,mcp,memory,skills,security}/` 占位（对应子任务 06/02-04/03/05/08/09/11）
- `tests/` 单元测试　`scripts/` 验证脚本　`docs/` 交付文档　`data/` `logs/` 运行时目录

## 7. 交付物

- 完整项目骨架、`package.json`、`.env.example`、`README.md`
- `docs/01-environment-validation.md`：环境与 Pi Core 依赖验证报告

## 8. 后续

下一阶段为**子任务 02：手机与电脑 HTTP 通信**。完成本阶段即停止，等待下一任务指令。
