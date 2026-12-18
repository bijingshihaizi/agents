# 子任务 11：安全与授权机制 — 权限策略文档

> 交付物之一。定义手机 Agent 的权限控制策略：谁可以驱动手机、哪些操作必须暂停等人、
> 授权如何绑定、哪些行为留审计记录。对应代码版本 `mobile-agent@0.11.0`，模块 `src/security/`。

## 1. 信任模型（设备身份验证）

架构事实（如实声明）：本系统为「手机单向访问电脑」的可信局域网模型——Auto.js 6
手机侧主动向电脑 HTTP 桥（`MA_BRIDGE_HOST`/`MA_BRIDGE_PORT`）注册并拉取任务；
Auto.js 6 不具备设备证书互认（mTLS）能力，故身份验证由**三层可核验事实**叠加，
而非单一不可证伪的主张：

| 层 | 机制 | 位置 |
|---|---|---|
| 1 | 注册的 deviceId（`/api/devices/register` + 心跳；未注册设备领任务返回 403 `device_not_registered`） | `src/bridge/server.ts` + `src/security/device-identity.ts` |
| 2 | 共享访问令牌（`MA_ACCESS_TOKEN`；设置后每个 `/api/*` 请求必须携带 `X-MA-Token`，constant-time 比对，失败 401 并记审计） | `src/security/tokens.ts` |
| 3 | 受信任设备白名单（Agent 只向配置的目标设备 `MA_DEVICE_ID` 派发任务；其他已注册设备**可观察但不可领取 Agent 工作**） | `src/security/device-identity.ts` `checkDeviceAuth` |

约束（总体任务书 §9）：
- 第一版仅允许可信局域网连接；**不允许**将无认证的手机控制接口暴露到公网。
  因此：设置了令牌时，任何缺失/错误令牌请求被 401 拒绝（验收：令牌错误请求被拒绝）。
- 设备身份校验失败（`invalid_device_id` / `device_not_registered` /
  `device_not_trusted`）都会拒绝任务派发，错误码见 `device-identity.ts`。

## 2. 请求参数校验

桥接层每个端点的载荷规则集中在 `src/security/param-validation.ts`（单一事实源，
与 `src/bridge/server.ts` 内联校验语义一致，供新表面复用）：

- `deviceId`：非空字符串 ≤128 字符、不含 NUL（`isValidDeviceId`）；
- `taskId`：非空 ≤128（`isValidTaskId`）；
- 任务结果载荷：`taskId` 必须等于路径、`success` 必须为 boolean、双时间戳必填
  （`validateTaskResultPayload` → 4 种明确错误码：`invalid_payload` /
  `task_id_mismatch` / `invalid_success` / `missing_timestamps`）；
- 取消载荷：`force` 必须 boolean、`reason` ≤512 字符（`validateTaskCancelPayload`）。

MCP 工具参数校验由 zod Schema 承担（子任务 05，已交付）；桥接请求体上限 64 KiB、
JSON-only（`src/bridge/server.ts`）。所有参数 400 响应都会写入审计（`param.rejected`）。

## 3. 任务取消

三层协同（验收：用户可以取消任务）：

| 层 | 机制 | 行为 |
|---|---|---|
| 桥接 | `BridgeStore.cancelTask` | pending/assigned 立即 `cancelled`；running 软取消（`cancelRequested` 随下次投递下发，手机停止本轮）；`force` 强制终态 |
| 引擎 | `TaskEngine` 步数/超时/循环/熔断护栏 + Pi `agent.abort()` | 控制流干净终止在途长调用 |
| 操作员 | `CancellationToken`（`src/security/cancel.ts`） | 运行中任务可从外部干净停止；幂等、保留首个原因、带时间戳；`dev-task` 的 Ctrl+C 即接此机制 |

桥接取消/软取消均记审计（`task.cancel_requested` / `task.cancelled`）。

## 4. 最大步骤数与最大执行时间

- `TaskEngine.execute()`：`maxSteps`（默认 12，`MA_TASK_MAX_STEPS` 可配）— 总工具调用次数上限，
  到点 `step_limit` 终止；`maxTimeMs`（默认 600000，`MA_TASK_MAX_TIME_MS` 可配）— 墙钟截止，
  到点 `time_limit` 干净终止在途调用。
- 同参重复调用熔断（`loop_detected`，默认 3 连发）+ 连续失败熔断（`failure_circuit`，默认 3 次）。
  不允许 Agent 无限循环（总体任务书 §9）。
- 桥接侧每个任务另有 `taskTimeoutMs` 超时（超时终态 + 不确定态语义，子任务 04）。

## 5. 高风险动作识别

`src/security/high-risk.ts` 产出**候选**（「这个调用看起来高风险，停下问人」），
确定性、可单测、无网络：

| 风险类别（子任务书示例） | 检测规则（基于工具真实参数形态） |
|---|---|
| 支付 / 法律经济后果 | `phone_launch_app` 的 package/name 含 bank/pay/wallet；`phone_input` 文本含 支付/付款/转账/余额/扣款/提现/合同/签约/贷款 等 |
| 删除数据 | `phone_input` 文本含 删除/清空聊天记录/照片/一键清理 等 |
| 发布内容 | 文本含 发布/公开发布/投稿 等 |
| 发送消息 | 文本含 发送/发给/群发/留言 |
| 修改账号安全设置 | 文本含 修改密码/更改安全/账号保护 等；`launch_app` 目标为 settings/devicepolicy |
| （任务上下文） | 任务原文命中任一类别 → 该任务内的调用均按候选处理 |

两条诚实规则（固化在实现中）：
1. **命中只是嫌疑**：必须走授权门由人决定；模型认为任务合理**不能**跳过授权。
2. **未命中不等于安全**：规则只声明它覆盖的形状；未知参数形态不做安全断言。
只读工具（截图/UI 树/前台查询/wait）自身不产生这些危害，但任务上下文规则仍适用
（保证高风险任务在开始操作前至少被问一次）。

## 6. 人工确认机制（授权）

`AuthorizationService`（`src/security/authorization.ts`）落实子任务书 §要求：

- **暂停**：高风险调用在引擎 `beforeToolCall` 门暂停，打开一个绑定
  `taskId + tool + canonicalArgs(args)` 的授权请求；
- **批准/拒绝**：由用户决定（`dev-task --security` 下由 `authorize` 回调提供；
  拒绝 → `authorization_denied` 终止，调用**绝不**下发手机）；
- **绑定具体任务和操作**：批准只对同一任务、同一工具、同一参数签名有效；
  单次有效；可叠加 TTL（`MA_AUTH_TTL_MS`，默认 600000ms；到期自动 `expired`）。
  批准不跨任务、不跨参数、不覆盖未来操作——**不存在无限期授权**；
- 迟到的「批准」不能翻转已做出的「拒绝」（决定一经做出即固定）。

引擎默认（不配 `security` 上下文时）保持子任务 07 行为（按工具名集合 + 单次运行缓存）；
配置 `security` 上下文后，内容检测门**取代**旧的名字级缓存，按操作精确门控
（这正是防「无限期授权」的关键差异）。

## 7. 操作审计日志

`AuditRecorder`（`src/security/audit.ts`）：append-only JSONL，默认
`<logDir>/audit/audit.jsonl`（`MA_AUDIT_DIR` 可配），在**普通应用日志之外**，
且每条记录做递归秘密脱敏（配置的秘密值 ≥4 字符出现即替换为 `***`）：

| 事件 | 触发点 |
|---|---|
| `auth.request` / `auth.decision` | 引擎高风险门（含 taskId、tool、脱敏参数摘要、批准与否） |
| `token.rejected` | 桥接 401（只记路径与缺失标志，**不回显令牌**） |
| `param.rejected` | 桥接 400（记录错误码，不含请求体原文） |
| `device.registered` | 设备注册（deviceId + 是否重注册） |
| `task.dispatched` / `task.cancel_requested` / `task.cancelled` | 任务投递与取消（含原因） |

普通日志（`logs/mobile-agent.log`）保持既有秘密脱敏（访问令牌已列入 Logger secrets）；
模型 API key 由 trace 深脱敏覆盖（子任务 10）。验收：**敏感信息不出现在普通日志中**
（代码测试证据：`tests/security-audit.test.ts` 断言审计文件与日志均不含令牌原文）。

## 8. 验收标准对照（子任务书 §验收标准）

| 验收项 | 策略机制 | 证据 |
|---|---|---|
| 未授权高风险动作无法执行 | 门控暂停 + `authorization_denied` 终止，调用不下发 | `tests/security-engine.test.ts`（拒绝时 `exec.calls` 为空） |
| 用户可以批准或拒绝 | `authorize` 回调 + `AuthorizationService.decide` | 同上（批准一次即放行、拒绝即终止两用例） |
| 用户可以取消任务 | `CancellationToken` + 桥接 cancel 端点 | `tests/security-cancel.test.ts` + `tests/security-bridge.test.ts` |
| 令牌错误请求被拒绝 | constant-time `verifyToken` + 401 + 审计 | `tests/security-tokens.test.ts` + `tests/security-bridge.test.ts`（真实 HTTP 401） |
| 敏感信息不出现在普通日志中 | 递归脱敏 + 审计文件位于普通日志之外 | `tests/security-audit.test.ts` + `security-bridge`（审计文件不含令牌原文） |

## 9. 已知边界（如实声明）

- 设备身份不是证书互认（§1 架构事实）；第二版若离开可信局域网，需要升级
  传输层认证（TLS + 设备证书），超出本子任务范围。
- 高风险检测是**启发式候选**：覆盖已声明的关键词/包名形状；未声明的新形状
  可能漏检——策略上以「工具副作用基线（SIDE_EFFECT_TOOLS）+ 操作员
  `--high-risk` 策略 + 计划器 highRisk 标记」作为兜底，而非声称检测完备。
- 审计为 JSONL 追加文件：本机可追加篡改（操作员可信前提）；如需防篡改审计链
  属后续增强，不在本子任务范围。
- 真机高风险授权演示（手机在线时 `dev-task --security` 完整闭环）标记
  **PENDING DEVICE TEST**（见 docs/11-security-test-report.md §5）。
