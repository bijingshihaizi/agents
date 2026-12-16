# Mobile Agent 项目状态（PROJECT_STATUS）

> 维护规则：仅依据实际代码与测试证据更新，不虚报、不删除历史。
> 最近更新：2026-12-16 20:15（Asia/Shanghai），**子任务 02 完成实机验证（大部分）**。

## 当前项目版本
- `mobile-agent@0.2.0`（package.json；子任务 01 交付时为 0.1.0）

## 任务完成度
- **已完成：子任务 01（项目骨架与依赖验证）**
- **已完成：子任务 02（手机与电脑 HTTP 通信）**（实机验证大部分通过，验收项 7 恢复侧与 VERIFY#3/#5 待补）
- 部分完成：无
- 未完成：子任务 03 ~ 12

## 验收项（子任务 02，对照子任务书 §验收标准；实机环境：电脑 192.168.5.3 ↔ 手机 HUAWEI SEA-AL00 @ 192.168.5.17）
| 验收项 | 状态 | 证据 |
|--------|------|------|
| 1. 电脑服务能够启动 | PASS | 本地真实启动（0.0.0.0:8130）；`npm run smoke:bridge` 端到端 7 步通过（SMOKE OK，退出码 0） |
| 2. 手机可以成功请求 /health | **PASS（实机 2026-12-16 20:11）** | 手机 Auto.js 6 注册请求走通：`device registered {"registered":true,"status":200,"durationMs":27}`；手机 192.168.5.17 ↔ 电脑 192.168.5.3 真实连通 |
| 3. 手机可以注册设备 | **PASS（实机）** | 上行日志同左；电脑侧幂等重注册单测通过 |
| 4. 电脑可以向手机分配一个测试任务 | **PASS（实机）** | `npm run assign:task` 创建 echo 任务并打印 FINAL；同一轮 3c9f7c62-4246-4505-a0e8-859338af8867 电脑 `created task` 与手机 `task received` ID 一致 |
| 5. 手机能够回传测试任务结果 | **PASS（实机）** | 手机 `task result accepted {"duplicate":false,"status":200}` |
| 6. 电脑能够正确识别任务完成状态 | **PASS（实机）** | 电脑 `FINAL status=completed`，`result:{"echo":"hello-from-pc"}` 与任务参数逐字一致 |
| 7. 断网后能够恢复通信 | **PENDING DEVICE TEST（半程）** | 断连侧已实测：手机日志 `java.net.SocketTimeoutException ... after 10000ms` → `request failed, retrying {"attempt":1,"backoffMs":1000}`（客户端超时+有限重试按设计触发）；**恢复侧（服务重启/网络恢复后重新运行脚本恢复通信、连续失败 5 周期自动停止）尚未完成最后确认** |

> 说明：首轮回贴中 PC 端 ID（9ffcdf1b…）与手机日志 ID（f0e8d7c4…）分属两轮（PC 每次重启后内存任务表重置，ID 不同属正常）。2026-12-16 20:20 已用**同一轮 3c9f7c62** 补齐铁证：电脑 `created task` / 手机 `task received` / 手机 `task result accepted` / 电脑 `FINAL status=completed`（result 含 echo）四处 taskId 完全一致。据此验收项 4/5/6 定案 PASS。

### 子任务 02 代码测试（全部实际执行）
| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm test` | 27/27 passed（bridge-store 9 / bridge-server 11 / config 4 / logger 3） | 0 |
| `npm run smoke:bridge` | `SMOKE OK` | 0 |
| `node --check phone-runtime/bridge.js` | 语法有效 | 0 |
| `npm run assign:task`（无设备 3s 自测） | 按预期退出码 2 | 0 |

### Auto.js 6 实机验证点（VERIFY，详见 docs/02-phone-bridge-test.md §5）
| 编号 | 调用点 | 状态 |
|------|--------|------|
| VERIFY#1 | `httpClient.request(method,url,data,headers,"application/json",timeout)` | **PASS**（实机：GET/POST 全 200；客户端 10s 超时行为实测生效） |
| VERIFY#2 | `res.status` / `res.bodyText()` | **PASS**（实机：status=200，无 bodyText 回退告警） |
| VERIFY#3 | 设备字段探测 | **PASS（核心，实机 20:30）**：`device.model/brand/manufacturer/sdkInt` 实测 = SEA-AL00/HUAWEI/HUAWEI/29；`device.info.*` 嵌套结构在 Auto.js 6 不存在（首轮 20:24 空对象证据），已改逐项防御式探测并追加 `getScreenResolution()`（屏幕尺寸待下轮确认，不阻塞关闭） |
| VERIFY#4 | 结果回传 POST | **PASS**（实机：accepted 200） |
| VERIFY#5 | `files.exists`/`files.read` config.json | **NOT RUN**（实机日志为 `using built-in CONFIG`，主流程不依赖） |

## 验收项（子任务 01，历史记录保留）
| 验收项 | 状态 | 证据 |
|--------|------|------|
| 1. npm install 成功 | PASS | `added 137 packages`，退出码 0 |
| 2. TypeScript 编译成功 | PASS | `npx tsc --noEmit` 退出码 0 |
| 3. npm run dev 能启动 | PASS | `tsx src/index.ts` 现实际启动 HTTP 服务并打印配置基线，退出码 0 |
| 4. npm test 能执行 | PASS | 子任务 01 时 7 passed；子任务 02 后共 27 passed |
| 5. 基础日志输出正常 | PASS | 控制台 + `logs/*.log` JSONL；令牌脱敏单测通过 |
| 6. Pi Core 依赖及最小调用验证报告 | PASS | `docs/01-environment-validation.md` + `npm run verify:pi-core` |
| 7. README 含环境安装与启动说明 | PASS | `README.md` 已含安装/配置/启动/测试 |

## 待实机验证项目
1. **验收项 7 恢复侧**：手机保持 bridge.js 运行 → 停止电脑服务，观察连续失败 5 周期后脚本自动停止；重启电脑服务/恢复网络 → 重新运行 bridge.js，确认 `device registered` 与轮询恢复。
2. **VERIFY#3**：`npm run assign:task -- --action=device_info`，看手机 `device_info` 结果或 `device_info_unavailable` 日志。
3. **VERIFY#5（可选）**：手机脚本目录放 `config.json` 重跑，确认 `config overridden from file`。

## 已知问题与风险
- 设备/任务状态为**内存态**（`BridgeStore`）：PC 服务重启会丢失注册与任务记录；
  持久化（SQLite）属子任务 04 范围。已用实测确认该行为（重启后 ID 重置）。
- 鉴权为单 token 模式；令牌轮换与细粒度安全属子任务 11。
- 任务动作仅 3 个测试动作（echo / sleep / device_info）；真实手机操作动作属子任务 03。
- 模型 API key 未配置（仅有 `AGNES_API_KEY`），真实模型调用仍未执行（NOT RUN / BLOCKED），
  将在子任务 06 具备 key 与网络时完成。
- 本机使用 npmmirror 镜像；部署到 Ubuntu NUC 时需确认 registry 可达。

## 当前技术架构 & 变更记录
- Agent Core：Pi Core = `@earendil-works/pi-agent-core` + `pi-ai` v1.10.0（Node >=22.19.0）
- 通信：**电脑端 Phone Bridge HTTP 服务已实现并实机验证**（`src/bridge/`，`node:http` 零新依赖）；
  手机端 Auto.js 6 轮询器已实现并实机验证（`phone-runtime/bridge.js`；VERIFY#1/#2/#4 实机 PASS）
- 通信协议 JSON 契约独立于 Auto.js 与 Pi Core（`src/bridge/types.ts`）
- 防重复执行：原子认领（claimTask）+ 结果幂等 + 手机侧已回传白名单，三层保护（实机验证 duplicate:false）
- 超时/重试：PC 端惰性 timed_out 扫描（`MA_TASK_TIMEOUT_MS`）；手机端客户端超时 +
  3 次指数退避 + 连续失败 5 次停止（实机验证 10s 超时 + 1s 退避）
- 变更：2026-12-16 子任务 02 交付（0.1.0→0.2.0）；2026-12-16 20:11 实机验证
  （+`scripts/dev-assign-task.ts` 与 `npm run assign:task` 测试工具）

## 本次（子任务 02）修改文件
- 新增：`src/bridge/{types,store,server,index}.ts`、`phone-runtime/bridge.js`、
  `tests/{bridge-store,bridge-server}.test.ts`、`scripts/smoke-bridge.ts`、
  `scripts/dev-assign-task.ts`、`docs/02-phone-bridge-test.md`
- 修改：`src/config/index.ts`、`src/index.ts`、`tests/config.test.ts`、
  `.env.example`、`package.json`（0.2.0，+smoke:bridge/+assign:task 脚本）、`docs/PROJECT_STATUS.md`

## 测试结果汇总
- 代码测试：`tsc` 0 错误；`npm test` 27/27；`npm run smoke:bridge` SMOKE OK；
  `node --check phone-runtime/bridge.js` 通过（全部退出码 0）。
- 实机测试（2026-12-16 20:11，手机 Auto.js 6 ↔ 电脑 192.168.5.3:8130）：
  注册→分配→执行→回传→PC 识别完成 全链路通过；断连重试按设计触发；
  恢复侧与 device_info 待补（见待实机验证项目）。

## 下一项允许执行的任务
- **子任务 03：Auto.js 6 手机执行器**（需用户明确下达指令后开始；本阶段已停止）
