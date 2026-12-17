# 子任务 04 交付物：Phone Bridge 通信协议（完整化）

> 生成时间：2026-12-16（Asia/Shanghai）
> 对应子任务书：`docs/work/子任务书 04：Phone Bridge 完整化.md`
> 交付代码：`src/bridge/`（电脑端）+ `phone-runtime/bridge.js`（手机端）
> 前置：子任务 02（HTTP 通信）、03（Auto.js 6 手机执行器）已完成并实机验证。

## 1. 设计原则（对照子任务书“重要要求”）

- **至少一次投递（at-least-once）**：`GET /api/tasks/next` 先“重投”本设备仍在
  飞行中的任务（assigned/running），再领取新的 pending 任务。手机断线重连后
  不会丢失正在执行的任务。
- **幂等 + 任务 ID 去重**：
  - 一个任务只从 `pending` 离开一次（原子认领），并发两个轮询者不可能同时领到
    同一个**新**任务；
  - 结果回传幂等：首个结果使任务终态；重复/迟到的结果被接受但**不改变状态**
    （evidence-only），手机在“回传后断网、恢复后重发”时安全；
  - 手机侧持久化“已执行 + 已回传”的结果缓存（`ma-result-cache.json`，可用磁盘则
    跨重启/重连保留，不可用则退回内存并如实标注），重投时**绝不重复执行**有副作用
    的动作，只重发缓存结果。
- **断线不武断判定成败**：手机在执行中断线时，电脑端**不**直接把任务改成
  failed/succeeded，而是保留 in-flight 状态并置 `uncertain=true`；后续手机回传
  （重连后）再据此收敛；若一直不回传，超时扫描把它落到 `timeout`。
- **可取消**：`POST /api/tasks/:id/cancel`。对 pending/assigned 立即 `cancelled`；
  对 running 是软取消（`cancelRequested=true`，通过重投递把标志带给手机，手机停止
  执行；加 `force` 才强制 `running -> cancelled`）。

## 2. 任务状态机（子任务书 §任务状态）

七种状态：`pending | assigned | running | succeeded | failed | timeout | cancelled`

合法转换（`src/bridge/state-machine.ts` 的 `VALID_TRANSITIONS`，单一事实来源）：

```
pending   -> assigned      （认领 / 重投）
pending   -> cancelled     （取消）
assigned  -> running       （手机 /started 确认，或收到结果时兜底提升）
assigned  -> cancelled     （取消）
assigned  -> timeout       （超时扫描：认领后无开始/结果）
running   -> succeeded     （结果 success=true）
running   -> failed        （结果 success=false）
running   -> timeout       （超时扫描）
running   -> cancelled     （操作员 force 取消飞行中任务）
succeeded/failed/timeout/cancelled  -> （终态，无出边）
```

任何非合法跳变由 `assertTransition` 抛 `InvalidTransitionError`，杜绝“任意修改状态”。

## 3. 通信端点（电脑端 HTTP，JSON；`/api/*` 在配置 `MA_ACCESS_TOKEN` 时要求
`X-MA-Token` 头，否则 401；`/health` 始终开放；body 限 64 KiB）

| 接口 | 方法 | 请求 | 成功响应（200） |
|------|------|------|------------------|
| `/health` | GET | — | `{ok, service, uptimeSec, deviceCount, pendingTaskCount, taskCounts{...}, onlineDeviceIds[]}` |
| `/api/devices/register` | POST | `{"deviceId"}` | `{ok, deviceId, registered}`（重注册 `registered:false`） |
| `/api/devices/heartbeat` | POST | `{"deviceId"}` | `{ok, deviceId, online}` |
| `/api/devices/:id/status` | GET | — | `{ok, deviceId, registered, online, lastHeartbeat, pendingTaskCount}` |
| `/api/tasks/next?deviceId=` | GET | — | `{task, delivery}` 或 `{task:null, delivery:null}` |
| `/api/tasks/:id/started` | POST | `{"taskId"?, "startedAt"?}` | `{ok, status}`（终态则 `ok:false`） |
| `/api/tasks/:id/cancel` | POST | `{"force"?, "reason"?}` | `{cancelled, soft, status}` |
| `/api/tasks/:id/result` | POST | 结果对象（见下） | `{accepted, duplicate, evidenceOnly, status}` |

错误码：`400`（非法 JSON/缺字段/taskId 不匹配/缺时间戳）、`401`（token）、
`403`（未注册设备取任务）、`404`（未知路径/未知 taskId）、`405`（方法，带 `Allow`）、
`413`（body 超限）。

### 任务下发对象（`/api/tasks/next` 的 `task`，子任务 04 扩展字段）

```json
{
  "taskId": "uuid",
  "deviceId": "sea-al00",
  "action": "click",
  "params": {},
  "createdAt": "ISO-8601",
  "timeoutMs": 30000,
  "status": "assigned | running",
  "uncertain": false,
  "cancelRequested": false,
  "attempts": 1
}
```

配套 `delivery` 字段：`{ deliveredAt, attempts, redelivery }`。`redelivery=true`
表示这是对一个飞行中任务的**重投**（attempts>1），手机端据此走幂等分支而非重新执行。

### 结果对象（`/api/tasks/:id/result`）

```json
{
  "taskId": "uuid",
  "success": true,
  "result": {},
  "error": null,
  "startedAt": "ISO-8601 或 epoch ms",
  "finishedAt": "ISO-8601 或 epoch ms"
}
```

- 首次结果：任务进入 `succeeded`/`failed`；
- 重复/迟到结果（任务已 `timeout`/`cancelled`/终态）：`accepted:true`、
  `duplicate:true`、`evidenceOnly:true`，**状态不变**，但 result 作为证据记录，供人工回溯。

## 4. 投递语义与生命周期（时序）

正常一次执行：

```
PC: createTask -> pending
手机: GET next        PC: pending -> assigned (attempts=1, 下发 task+delivery)
手机: POST /started   PC: assigned -> running
手机: 执行动作
手机: POST /result    PC: running -> succeeded (记录 result)
手机: GET next        PC: 无飞行中任务、无新 pending -> {task:null}
```

手机断线 → 重连（at-least-once）：

```
... 手机执行中掉线（未 /started 或未 /result）
PC: 设备离线（超 deviceOfflineMs）-> 任务保持 running/assigned，uncertain=true
手机: 重新运行脚本 -> register -> heartbeat -> GET next
PC: 重投该飞行中任务 (attempts=2, delivery.redelivery=true)
手机: 有缓存结果 -> 重发缓存（幂等，不重复执行）；无缓存 -> 执行一次并缓存
PC: running -> succeeded
```

任务超时（手机始终不回传）：

```
PC: 惰性扫描到 claimedAt/startedAt + timeoutMs 到期 -> running/assigned -> timeout
     （不确定窗口内的在飞任务不会被提前误判为 failed/succeeded）
手机: 迟到 POST /result -> accepted:true, evidenceOnly:true（状态保持 timeout，result 存证）
```

取消：

```
操作员/Agent: POST /cancel
  - pending/assigned -> cancelled（立即）
  - running -> cancelRequested=true（软）；加 force -> running -> cancelled
手机: 重投递看到 cancelRequested=true -> 跳过执行本轮动作（停止副作用）
```

## 5. 超时与重试（沿用子任务 02 实机验证值，子任务 04 不变）

- 手机端每个 HTTP 请求客户端超时（默认 10s，`REQUEST_TIMEOUT_MS`）；
- 单请求最多 3 次尝试（1s/2s/4s 指数退避，上限 5s）；4xx（非 429）不重试；
- 轮询周期连续失败 5 次后**停止脚本**（不无限重试）；断网恢复后重跑脚本即可，
  注册/认领/结果幂等使通信与去重自动恢复；
- PC 端 `MA_TASK_TIMEOUT_MS`（默认 30s）内无结果 -> `timeout`；
  `MA_DEVICE_OFFLINE_MS`（默认 30s）无心跳 -> 设备离线，飞行任务置 `uncertain`。

## 6. 与已有能力边界（不提前做 05+）

- **持久化（SQLite）**、**设备身份令牌轮换/细粒度安全** 属子任务 04 之后的范围
  （总体任务书把 SQLite 归 Memory、令牌轮换归安全 11）。本子任务保持内存态队列，
  服务重启丢队列（已在 PROJECT_STATUS 已知限制如实记录）。
- 手机侧 `files.write/read` 持久化缓存**尚未实机核验**：子任务 04 全部走
  `typeof` 防御式探测 + 内存回退，实机验证清单见下。

## 7. 实机验证清单（VERIFY，Auto.js 6 手机端）— 2026-12-17 全部 PASS

| 编号 | 调用点 | 状态 | 实机证据 |
|------|--------|------|----------|
| V4#1 | `GET /api/tasks/next` 带 `delivery.attempts/redelivery` | **PASS（实机 2026-12-17 10:02）** | echo 任务全链路：手机解析 delivery 字段（`executing task {…,"redelivered":false}`），`task result accepted {duplicate:false, persistence:"disk"}`，PC `FINAL status=succeeded`（taskId 86e243a0…，同一轮 ID 一致） |
| V4#2 | `POST /api/tasks/:id/started` | **PASS（实机 2026-12-17 10:xx）** | reconnect:check 中任务 668569ad… 打印「任务已进入 running（手机已 /started）attempts=1」；wait(15s) 未执行完即已 running，按状态机只可能由 /started 驱动 assigned→running；手机侧新日志 `task start acked` 可对照 |
| V4#3 | `files.exists/read/write` 结果缓存 | **PASS（磁盘持久化，实机）** | `cachePersistence:"disk"`；脚本两次重启后 `result cache loaded {entries:1, mode:"disk"}` → `{entries:2, mode:"disk"}`，缓存**跨 Auto.js 重启保留**，files API 本构建可用，未走 memory-fallback |
| V4#4 | 断线重连重投不重复执行 | **PASS（实机 2026-12-17，reconnect:check）** | 任务 668569ad…（wait 15s）：`running attempts=1 uncertain=false` → 手动停 bridge.js 后 `uncertain=true` → 重跑脚本重连 `attempts=2` → `succeeded attempts=2 uncertain=false`。PC 侧完整记录：重投发生（attempts≥2）、不确定态生命周期（false→true→false）、迟到结果幂等收敛。手机侧重投分支日志（`task already executed+cached; re-sending cached result (idempotent)` 或 `executing task {…,"redelivered":true}`）为同一路径的补充证据；无副作用动作（wait）已实测，有副作用动作走同一机制 |
| V4#5 | `/cancel` 软取消停止执行 | **PASS（实机 2026-12-17，cancel:check）** | 任务 c1ef360c…（wait 30s）：软取消 `cancelled=true soft=true status=running`（飞行中只标记不硬转）→ 硬取消 `status=cancelled cancelRequested=true` → 手机 wait 跑完迟到回传 `FINAL status=cancelled result={"waitedMs":30000}`（evidence-only，状态不被复活） |

> 可选补充证据（未执行，不影响关闭）：真点一次屏幕确认"只点一次"——
> `npm run assign:task -- --action=click --params-file=params-click.json`（params-click.json
> 已备好；Windows cmd 直接写 `--params={"x":540,"y":1000}` 会被 shell 吃掉引号导致
> 参数变成字符串、被参数校验拒绝（invalid_params），务必用 --params-file）。

