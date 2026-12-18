# 子任务 11：安全与授权机制 — 安全测试报告

> 交付物之一。记录安全测试的命令、结果与验收对照。
> 执行日期：2026-12-18（Asia/Shanghai）。对应代码版本 `mobile-agent@0.11.0`。
> **全部为代码层测试（本机 Node，无手机、无网络）；真机高风险授权演示标记 PENDING DEVICE TEST（§5）。**

## 1. 测试总览

| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm run test:security`（9 个测试文件，新增 68 项） | **68/68 passed** | 0 |
| `npm test`（全量回归，34 文件） | **284 passed / 3 skipped**（3 项为 opt-in 实机测试，环境限制跳过，非失败） | 0 |
| `npm run security:demo`（代码层验收脚本，24 项断言） | **ALL OK** | 0 |
| `npx tsx scripts/dev-security.ts` | 同 `security:demo`，24/24 PASS | 0 |

新增测试文件（68 项，全部实际执行）：

| 文件 | 用例数 | 覆盖工作项 |
|---|---|---|
| `tests/security-tokens.test.ts` | 9 | 工作项 2（HTTP Token 验证） |
| `tests/security-device-identity.test.ts` | 7 | 工作项 1（设备身份验证） |
| `tests/security-param-validation.test.ts` | 15 | 工作项 3（请求参数校验） |
| `tests/security-high-risk.test.ts` | 12 | 工作项 7（高风险动作识别） |
| `tests/security-authorization.test.ts` | 12 | 工作项 8（人工确认机制） |
| `tests/security-cancel.test.ts` | 4 | 工作项 4（任务取消） |
| `tests/security-engine.test.ts` | 4 | 工作项 7/8/9 引擎集成（暂停/批准/拒绝/审计） |
| `tests/security-bridge.test.ts` | 5 | 工作项 2/4/9 桥接 HTTP 集成（真实 401/400/403/404 + 审计） |
| `tests/config.test.ts`（增量） | +1 | 安全配置键默认值（步骤/时间上限、审计目录、授权 TTL） |

## 2. 验收标准逐条对照

| 子任务书 §验收标准 | 状态 | 证据（已实际执行） |
|---|---|---|
| 未授权高风险动作无法执行 | **PASS（代码）** | `security-engine.test.ts`：内容检测命中 `phone_launch_app com.example.paybank` → 授权门暂停 → 拒绝 → `stopReason=authorization_denied`、`success=false`、`exec.calls` 为空（调用未下发手机）；`security-authorization.test.ts`「pending request alone never authorizes」 |
| 用户可以批准或拒绝 | **PASS（代码）** | `security-engine.test.ts`：批准用例恰好放行该操作（`exec.calls=["launch_app","get_app_state"]`，只读后续调用未被误门控）；拒绝用例任务终止；`security-authorization.test.ts`：批准/拒绝/迟到批准不翻转拒绝 |
| 用户可以取消任务 | **PASS（代码）** | `security-cancel.test.ts`（CancellationToken 幂等/原因/迟订户即发）+ `security-bridge.test.ts`（HTTP 取消审计 `task.cancel_requested`）；`dev-task --security` 的 Ctrl+C 操作员取消（代码路径已实现，实机演示 PENDING） |
| 令牌错误请求被拒绝 | **PASS（代码 + 真实 HTTP）** | `security-bridge.test.ts`：真实 `BridgeServer`（临时端口）上错令牌 401、缺令牌 401、审计 `token.rejected` 计数 = 2；`security-tokens.test.ts`：constant-time 比对语义 + 结果不回显令牌值 |
| 敏感信息不出现在普通日志中 | **PASS（代码）** | `security-audit.test.ts`：审计文件 JSON 全文不含令牌原文（替换为 `***`，`redacted=true`）；`security-bridge.test.ts`：审计文件不含 `s3cret-token`；Logger 既有脱敏（`tests/logger.test.ts`，回归通过） |

工作项 5/6（最大步骤数 / 最大执行时间）：子任务 07 已交付并经 `tests/task-executor.test.ts`
（step cap / loop / breaker 用例，全量回归通过）与 `dev-task --max-steps/--max-time` 覆盖；
本子任务将其纳入统一安全配置（`MA_TASK_MAX_STEPS` / `MA_TASK_MAX_TIME_MS`，默认 12 / 600000）
并在 `tests/config.test.ts` 增量断言默认值（PASS）。

## 3. 回归证据（不破坏已有功能）

- 全量 `npm test`：**284 passed / 3 skipped**（0.10.0 的 216 项全部仍通过，3 项 opt-in
  实机测试因本机无手机/未设 `MA_TASK_REAL_TEST` 跳过，与 0.10.0 状态一致）；
- 新增 68 项 = 284 − 216；
- 未配置 `security` 上下文时 `TaskEngine` 行为与 0.10.0 字节兼容（`security-engine.test.ts`
  「without a security context, subtask-07 behavior is unchanged」用例直接断言：
  无安全上下文时审计文件为空、执行路径不受影响）。

## 4. 修改文件清单（子任务 11）

新增：
- `src/security/{tokens,device-identity,param-validation,high-risk,authorization,audit,cancel,index}.ts`
- `tests/security-{tokens,device-identity,param-validation,high-risk,authorization,cancel,engine,bridge}.test.ts`
- `scripts/dev-security.ts`（代码层验收脚本，`security:demo`）
- `docs/11-security-policy.md`、`docs/11-security-test-report.md`

修改（全部加法，不改既有协议/行为）：
- `src/agent/executor.ts`（`TaskExecutionOptions.security?` + 内容检测授权门 + 审计）
- `src/bridge/server.ts`（可选 `audit`；token 比对改用 constant-time `verifyToken`；401/400/注册/派发/取消审计事件）
- `src/config/index.ts`（`taskMaxSteps` / `taskMaxTimeMs` / `auditDir` / `authTtlMs` 四个配置键）
- `src/index.ts`（导出 security 公共 API；文档头更新）
- `tests/config.test.ts`（新增安全键默认值断言 + env 保存/恢复清单）
- `scripts/dev-task.ts`（`--security` 可选标志 + Ctrl+C 操作员取消）
- `.env.example`（+4 个安全配置键说明）
- `package.json`（0.10.0 → 0.11.0；+`security:demo` / `test:security`）

## 5. 待实机验证（PENDING DEVICE TEST）

| 编号 | 项目 | 状态 |
|---|---|---|
| V11#1 | 手机在线 + 设置 `MA_ACCESS_TOKEN`：错/缺令牌在真实手机端（`phone-runtime/bridge.js` 带 token）上被 401 拒绝，正确令牌正常工作 | **PENDING DEVICE TEST**（代码/HTTP 层已 PASS；手机侧 token 头需在 bridge.js 配置后实机回归） |
| V11#2 | `dev-task --security` 真机高风险闭环：拒绝→手机不执行；批准→手机真实执行 | **PASS（实机 2026-12-18 16:40，手机 sea-al00 在线）**：`--security --high-risk=always`（拒绝）→ `authorization_denied`、调用未下发、手机未开设置；`--security`（auto 放行）→ `launch_app com.android.settings` `foregroundVerified:true` + `get_app_state` 二次确认，手机真实打开设置。审计 4 事件（2×request/decision，`security_settings`，无密钥原文）已核验 |
| V11#3 | `dev-task --security` 运行中 Ctrl+C 操作员取消：在途任务停止、审计记录取消 | **PENDING DEVICE TEST**（CancellationToken + 桥接取消已代码 PASS） |

> 诚实边界：本报告全部证据为代码层（无手机、无网络）。手机侧 `bridge.js` 的令牌头
> 传递（V11#1）与真机授权闭环（V11#2/V11#3）未在本子任务内执行，如实标记
> PENDING DEVICE TEST，不虚报完成。

## 5.1 实机回填（V11#2，2026-12-18 16:40 +08 / 08:40 UTC，手机 sea-al00 在线）

| 命令 | 高风险策略 | stopReason | 手机肉眼 | 审计 |
|---|---|---|---|---|
| `dev:task -- --security --high-risk=always` | always（拒绝，无 --approve） | authorization_denied | **未打开**设置（调用未下发手机） | auth.request + auth.decision(approved=False)，taskId 173b4440 |
| `dev:task -- --security` | auto（操作者在场放行） | completed | **打开**设置（foregroundVerified:true，get_app_state 二次确认 com.android.settings） | auth.request + auth.decision(approved=True)，taskId e4ddd427 |

> 定案：**V11#2 实机 PASS**——未授权高风险动作无法执行（拒绝路调用不到手机）、用户可批准可拒绝、高风险类别 security_settings 识别准确、审计敏感信息无泄漏。
> 诚实瑕疵（非安全缺陷，归子任务 10 追踪层）：拒绝任务的 trace `failure` 字段定位成 `module=unknown / code=unknown_error`（`authorization_denied` 未进追踪错误码表）；审计里类别是准的。如需精修属子任务 12 范围，不擅自扩大。

## 6. 已知风险

- 高风险检测为启发式候选（见 `docs/11-security-policy.md` §5/§9）：未声明的新参数形状
  可能漏检；以副作用工具基线 + 计划器 highRisk 标记 + 操作员 `--high-risk` 策略兜底。
- 审计为本地 JSONL 追加文件（操作员可信前提）；防篡改审计链不在本子任务范围。
