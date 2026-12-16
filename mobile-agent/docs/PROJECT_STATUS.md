# Mobile Agent 项目状态（PROJECT_STATUS）

> 维护规则：仅依据实际代码与测试证据更新，不虚报、不删除历史。
> 最近更新：2026-12-16 23:45（Asia/Shanghai），**子任务 03 实机验收 12/12 ALL COMPLETED，整体关闭**

## 当前项目版本
- `mobile-agent@0.3.0`（package.json；子任务 01 交付时为 0.1.0，02 交付时 0.2.0）

## 任务完成度
- **已完成：子任务 01（项目骨架与依赖验证）**
- **已完成：子任务 02（手机与电脑 HTTP 通信）**（2026-12-16 20:47 实机全部 7 项验收 PASS；VERIFY#1/#2/#3/#4 实机 PASS，VERIFY#5 可选未做）
- 部分完成：无
- **已完成：子任务 03（Auto.js 6 手机执行器）**（2026-12-16 代码交付 + 23:31 实机一键驱动 12/12 ALL COMPLETED；8 项实机验收全部 PASS，证据 data/phone-actions-evidence/01…12，VERIFY 表见 docs/03-phone-actions-test.md §4/§5b）

- 未完成：子任务 04 ~ 12

## 验收项（子任务 02，对照子任务书 §验收标准；实机环境：电脑 192.168.5.3 ↔ 手机 HUAWEI SEA-AL00 @ 192.168.5.17）
| 验收项 | 状态 | 证据 |
|--------|------|------|
| 1. 电脑服务能够启动 | PASS | 本地真实启动（0.0.0.0:8130）；`npm run smoke:bridge` 端到端 7 步通过（SMOKE OK，退出码 0） |
| 2. 手机可以成功请求 /health | **PASS（实机 2026-12-16 20:11）** | 手机 Auto.js 6 注册请求走通：`device registered {"registered":true,"status":200,"durationMs":27}`；手机 192.168.5.17 ↔ 电脑 192.168.5.3 真实连通 |
| 3. 手机可以注册设备 | **PASS（实机）** | 上行日志同左；电脑侧幂等重注册单测通过 |
| 4. 电脑可以向手机分配一个测试任务 | **PASS（实机）** | `npm run assign:task` 创建 echo 任务并打印 FINAL；同一轮 3c9f7c62-4246-4505-a0e8-859338af8867 电脑 `created task` 与手机 `task received` ID 一致 |
| 5. 手机能够回传测试任务结果 | **PASS（实机）** | 手机 `task result accepted {"duplicate":false,"status":200}` |
| 6. 电脑能够正确识别任务完成状态 | **PASS（实机）** | 电脑 `FINAL status=completed`，`result:{"echo":"hello-from-pc"}` 与任务参数逐字一致 |
| 7. 断网后能够恢复通信 | **PASS（实机 20:37–20:47）** | ①断连：taskkill 后手机 `SocketTimeoutException`，每请求 3 次封顶 + 1s/2s 退避；②自动停止：20:47:46 `consecutiveFailures:5` → `too many consecutive failures; stopping`，脚本 249.5s 正常结束；③恢复：20:43 手机重跑 + 电脑新服务 → `device registered` + task 10f2894f… `FINAL status=completed` |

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
| VERIFY#3 | 设备字段探测 | **PASS（核心，实机 20:30）**：`device.model/brand/manufacturer/sdkInt` 实测 = SEA-AL00/HUAWEI/HUAWEI/29；`device.info.*` 嵌套结构在 Auto.js 6 不存在（首轮 20:24 空对象证据），已改逐项防御式探测并追加 `getScreenResolution()` 亦实测取不到（20:36 task 81405205…：静默无值、无异常）；屏幕尺寸改由子任务 03 控件树根节点兜底，**不阻塞子任务 02 关闭** |
| VERIFY#4 | 结果回传 POST | **PASS**（实机：accepted 200） |
| VERIFY#5 | `files.exists`/`files.read` config.json 可选覆盖 | **NOT RUN（可选，不影响关闭；子任务 03/04 前顺带验证）** |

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

## 待实机验证项目（全部闭环，2026-12-16）
- ~~验收项 7 恢复侧~~ **已完成（2026-12-16 20:47）**：自动停止 + 重跑恢复全链路实机通过。
- ~~VERIFY#3~~ **已完成（20:30/20:36）**：`device.*` 顶层字段实锤；屏幕字段该 Auto.js 6 环境不可用，归子任务 03 控件树根节点兜底。
- ~~VERIFY#5~~ **已完成（子任务 03 实机 23:31）**：files.size() 读回 verified=true（152929 字节），随截图验收一并定案 PASS。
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
- 变更：2026-12-16 子任务 02 交付（0.1.0→0.2.0）；2026-12-16 20:11–20:47 实机验证并全项关闭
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
- 实机测试（2026-12-16 20:11–20:47，手机 Auto.js 6 ↔ 电脑 192.168.5.3:8130，HUAWEI SEA-AL00 @ 192.168.5.17）：
  注册→分配（echo/device_info）→执行→回传→PC 识别完成 多轮通过（含同一轮 ID 铁证 3c9f7c62 / 10f2894f）；
  断连（taskkill）→ 每请求 3 次封顶 + 1s/2s 退避 → 5 周期自动停止（20:47:46，249.5s 正常结束，无无限重试）
  → 重跑脚本 + 新服务恢复通信（task 10f2894f… FINAL status=completed）；
  device_info 实测 model=SEA-AL00 / brand=HUAWEI / manufacturer=HUAWEI / sdkInt=29；
  屏幕字段该 Auto.js 6 环境不可用（screen.width/height 与 getScreenResolution() 均静默取不到），
  屏幕尺寸改由子任务 03 控件树根节点兜底获取。

## 验收项（子任务 03，对照子任务书 §验收标准；代码测试已执行，实机验收 2026-12-16 23:31 全部 PASS）

### 代码测试（本机 Node，全部实际执行；终版 2026-12-16 23:40）
| 命令 | 结果 | 退出码 |
|------|------|--------|
| `node --check phone-runtime/actions.js` | 语法有效 | 0 |
| `node --check phone-runtime/dispatcher.js` | 语法有效 | 0 |
| `node --check phone-runtime/bridge.js` | 语法有效 | 0 |
| `npx vitest run tests/phone-actions.test.ts` | 31/31 passed（终版，含 3 条实机驱动新增用例） | 0 |
| `npm test`（全量） | 58/58 passed（bridge-store 9 / bridge-server 11 / config 4 / logger 3 / phone-actions 31；终版 2026-12-16 23:40） | 0 |
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm run assign:task -- --action=get_ui_tree --waitMs=4000`（无设备） | 按设计退出码 2（设备 4s 内未注册） | 2（预期） |
| `npm run assign:task -- --action=fly_to_moon` | 按设计拒绝未知动作，退出码 2 | 2（预期） |

### 实机验收项（子任务书 §验收标准 8 项；需实机执行后补证据）
| 验收项 | 状态 |
|--------|------|
| 获取截图 | PASS（2026-12-16 23:31 实机：verified=true / 152929 字节 / 1080×2340，VERIFY#5/#6/#7） |
| 获取控件树 | PASS（实机 manual walk 103 节点 + 根 bounds 1080×2340；VERIFY#8 本构建不可用，#9 兜底命中） |
| 点击指定坐标 | PASS（global click()，coordinatesVerified=true） |
| 滑动 | PASS（global swipe()） |
| 输入文字 | PASS（setText() applied；focusedTextMatches 如实为 null） |
| 返回 | PASS（global back()） |
| 启动指定应用 | PASS（launch() + 无障碍根包名前台验证 matched=true） |
| 获取当前应用信息 | PASS（无障碍根 getPackageName 兜底；getCurrentApp 本构建不可用） |

> 代码侧 26 项单测用假 Auto.js 全局桩验证参数校验/坐标边界/候选降级/错误收口，
> **不证明任何 API 实机可用**；Auto.js 6 API 以实机命中记录（结果 JSON 的 method 字段）为准。

### 子任务 03 已知限制（如实记录）
- `input_text.clear`：候选链无可靠清空输入框 API，结果如实标注
  `clearRequested:true / clearSupported:false`。
- `long_press` 仅在 auto.longClick/longClick 均缺失时用 swipe 原地近似，method 标注 approximate。
- 截图/控件树文件暂不回传电脑端（包体与协议范围）；整文件回传属子任务 04。
- 屏幕尺寸兜底：get_ui_tree 根节点 bounds → screenBounds 缓存，后续坐标动作做越界检查。

## 本次（子任务 03，终版 23:40）修改文件
- 新增：`phone-runtime/actions.js`（12 动作实现 + API 候选探测 + 统一返回；实机迭代 3 轮：
  selector find() 修复 / getChildCount+getChild 遍历 / 多方法名 UiObject 候选 / 截图目录
  回退与 files.size 读回 / 截图与 click_control 的 apiProbe 诊断 / launch_app 与 get_app_state
  无障碍根包名兜底）、`phone-runtime/dispatcher.js`（独立分发器 + 超时收口）、
  `tests/phone-actions.test.ts`（31 用例，Node 假全局桩）、`scripts/run-phone-actions.ts`
  （一键实机驱动，一次服务 + 自动证据落地）、`data/phone-actions-evidence/01…12-*.json`
  （实机证据，每动作 taskId 一致）、`docs/03-phone-actions-test.md`（接口规范 + VERIFY 清单
  §4 已回填 + 实机执行记录 §5b）
- 修改：`phone-runtime/bridge.js`（executeTask 接入 dispatcher，保留 echo/sleep/device_info）、
  `scripts/dev-assign-task.ts`（动作白名单 3→15、--params-file 引号安全参数）、
  `package.json`（0.2.0→0.3.0，+test:phone-actions 脚本）、`docs/PROJECT_STATUS.md`

### 子任务 03 最终测试结果（全部实际执行）
| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm test` | 58/58 passed（phone-actions 31） | 0 |
| `node --check` × 3（actions/dispatcher/bridge.js） | 语法有效 | 0 |
| `npm run test:phone-actions`（实机，2026-12-16 23:31） | 12/12 ALL COMPLETED，证据 01…12-*.json | 0 |
## 下一项允许执行的任务
- **子任务 04：Phone Bridge 完整化**（需用户明确下达指令后开始；本阶段已停止）
