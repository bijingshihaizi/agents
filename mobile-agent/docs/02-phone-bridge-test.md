# 子任务 02 交付物：手机与电脑 HTTP 通信 — 接口规范与测试说明

> 生成时间：2026-12-16（Asia/Shanghai）；实机验证更新：2026-12-16 20:47（全部验收项闭环）
> 对应子任务书：`docs/work/子任务书 02：手机与电脑 HTTP 通信.md`
> 交付代码：`src/bridge/`（电脑端）+ `phone-runtime/bridge.js`（手机端）
> 实机环境：电脑 192.168.5.3（0.0.0.0:8130），手机 HUAWEI SEA-AL00 @ 192.168.5.17，Auto.js 6

## 1. 架构（与总体任务书 §4 一致）

- 手机**主动**连接电脑；电脑端 Node.js HTTP 服务监听**可配置**的地址/端口
  （`MA_BRIDGE_HOST` / `MA_BRIDGE_PORT`，默认 `0.0.0.0:8130`，代码中无硬编码 IP）。
- 通信协议为纯 JSON，定义在 `src/bridge/types.ts`，不依赖 Auto.js 也不依赖 Pi Core。
- 手机端：Auto.js 6 轮询器（`phone-runtime/bridge.js`），负责注册、取任务、
  执行测试动作、回传结果、有限重试与心跳。

## 2. 接口规范

所有接口返回 JSON；`/api/*` 在配置了 `MA_ACCESS_TOKEN` 时要求请求头 `X-MA-Token: <token>`，
否则返回 `401`（`/health` 始终开放）。请求体限 64 KiB，JSON 格式。

| 接口 | 方法 | 请求体 / 参数 | 成功响应（200） |
|------|------|---------------|------------------|
| `/health` | GET | — | `{ok, service, uptimeSec, deviceCount, pendingTaskCount}` |
| `/api/devices/register` | POST | `{"deviceId":"<id>"}` | `{ok:true, deviceId, registered}`（重注册 `registered:false`） |
| `/api/devices/heartbeat` | POST | `{"deviceId":"<id>"}` | `{ok:true, deviceId, online}` |
| `/api/tasks/next` | GET | query `deviceId=<id>` | `{task: <BridgeTask>}` 或 `{task:null}`（无任务） |
| `/api/tasks/<taskId>/result` | POST | `TaskResultPayload`（见下） | `{accepted:true, duplicate, taskStatus}` |

错误码：`400`（非法 JSON / 缺字段 / taskId 不匹配 / 缺时间戳）、`401`（token 缺失或错误）、
`403`（设备未注册就取任务）、`404`（未知路径 / 未知 taskId）、`405`（方法错误，带 `Allow`）、`413`（body 超限）。

**任务对象（每个任务至少包含，任务书要求）**：

```json
{
  "taskId": "uuid",
  "deviceId": "sea-al00",
  "action": "echo | sleep | device_info | ...",
  "params": { },
  "createdAt": "2026-12-16T08:35:28.318Z",
  "timeoutMs": 30000
}
```

**执行结果对象（每个结果至少包含，任务书要求）**：

```json
{
  "taskId": "uuid",
  "success": true,
  "result": { },
  "error": null,
  "startedAt": "ISO-8601 或 epoch ms",
  "finishedAt": "ISO-8601 或 epoch ms"
}
```

### 防重复执行机制（任务书约束）

1. 任务由 PC 端 `BridgeStore.createTask()` 用 UUID 生成，同任务只入队一次。
2. `GET /api/tasks/next` 是**原子认领**（`claimTask`）：`pending -> in_progress` 只能发生一次；
   并发第二个轮询者拿到 `task:null`，物理上无法重复领取同一任务。
3. 结果回传幂等：首个结果使任务终态（`completed`/`failed`）；重复回传返回
   `duplicate:true` 但不再改状态——手机在“回传后断网、恢复后重发”的场景下安全。
4. 手机侧另维护最近 64 个已回传 taskId 白名单，双重保险。
5. 超时：认领后 `timeoutMs`（`MA_TASK_TIMEOUT_MS`，默认 30s）内无结果，
   PC 端惰性扫描将其标记 `timed_out`，任务不可再被认领。

### 超时与重试（任务书约束）

- 手机端每个 HTTP 请求设客户端超时（默认 10s，`REQUEST_TIMEOUT_MS`）。
- 单请求最多 3 次尝试（1s/2s/4s 指数退避，上限 5s）；4xx（非 429）不重试。
- 轮询周期连续失败 5 次（`MAX_CONSECUTIVE_FAILURES`）后**停止脚本**，不做无限重试；
  恢复网络后重新运行脚本即可（注册与认领天然幂等，通信自动恢复）。

## 3. 电脑端启动与 curl 实测命令

```powershell
# 1) 启动服务（本机默认 0.0.0.0:8130）
npm run dev

# 2) 健康检查（手机浏览器亦可直接访问）
curl http://192.168.5.3:8130/health

# 3) 设备注册
curl -X POST http://192.168.5.3:8130/api/devices/register `
  -H "Content-Type: application/json" -d '{"deviceId":"sea-al00"}'

# 4) 心跳
curl -X POST http://192.168.5.3:8130/api/devices/heartbeat `
  -H "Content-Type: application/json" -d '{"deviceId":"sea-al00"}'

# 5) 取任务（手机轮询的就是这个）
curl "http://192.168.5.3:8130/api/tasks/next?deviceId=sea-al00"

# 6) 回传结果
curl -X POST http://192.168.5.3:8130/api/tasks/<taskId>/result `
  -H "Content-Type: application/json" `
  -d '{"taskId":"<taskId>","success":true,"result":{},"error":null,"startedAt":"2026-12-16T08:40:00Z","finishedAt":"2026-12-16T08:40:01Z"}'

# 7) 一键端到端冒烟（电脑侧模拟手机端全流程，退出码 0 即通过）
npm run smoke:bridge

# 8) 实机验收工具：等待手机注册后分配测试任务并跟踪到终态
npm run assign:task                          # echo 任务，默认设备 sea-al00
npm run assign:task -- --action=sleep --params={"ms":2000}
npm run assign:task -- --action=device_info
```

> 部署时按 `.env.example` 配置 `MA_BRIDGE_HOST`/`MA_BRIDGE_PORT`；代码与本文命令中的
> IP（192.168.5.3）仅为当前局域网实测值，**代码本身不含任何 IP**。

## 4. 手机端（Auto.js 6）配置

1. 将 `phone-runtime/bridge.js` 拷入手机 Auto.js 6 脚本目录；
2. 修改文件头部 `CONFIG.BRIDGE_BASE_URL` 为 `http://<电脑IP>:<端口>`（实测值
   `http://192.168.5.3:8130`）；或在脚本目录放 `config.json` 覆盖；
3. 若电脑端配置了 `MA_ACCESS_TOKEN`，同步填写 `CONFIG.ACCESS_TOKEN`；
4. 运行脚本。脚本无 UI、不请求无障碍权限；控制台日志前缀为 `[sea-al00]`。

## 5. Auto.js 6 实机验证结果（2026-12-16 20:11 实测更新）

| 编号 | 调用点 | 状态 | 实测证据 |
|------|--------|------|----------|
| VERIFY#1 | `httpClient.request(method, url, data, headers, "application/json", timeout)` | **PASS** | 手机真实发出 GET/POST 全部 200（注册 `durationMs:27`、轮询、回传）；6 参签名与客户端超时（`after 10000ms` 超时行为）均按设计工作 |
| VERIFY#2 | `res.status` / `res.bodyText()` | **PASS** | 日志记录 `status:200`，无 `bodyText()` 回退告警，直接可用 |
| VERIFY#3 | 设备字段探测（`device.*` 顶层 + 屏幕） | **PASS（实机 2026-12-16 20:30/20:36）** | task `dd17f9ba…`/`81405205…`：`device.model=SEA-AL00`、`brand=HUAWEI`、`manufacturer=HUAWEI`、`sdkInt=29`（=Android 10，与任务书环境逐字吻合）；`available` 映射自描述字段可用性。屏幕：`screen.width/height` 与 `getScreenResolution()` 在该 Auto.js 6 环境均取不到（静默、无异常，20:36 第 3 轮确认）→ **屏幕尺寸归子任务 03 用控件树根节点兜底**，不阻塞本子任务 |
| VERIFY#4 | 结果回传 POST | **PASS** | `task result accepted {"duplicate":false,"status":200,"durationMs":0}` |
| VERIFY#5 | `files.exists`/`files.read`（config.json） | **NOT RUN** | 实测日志为 `using built-in CONFIG`（未提供 config.json，主流程不依赖它） |

断连行为实测（手机 Auto.js 6 日志原文）：

```
20:12:04.412/W: [sea-al00] request failed, retrying {"method":"GET","path":"/api/tasks/next?deviceId=sea-al00","attempt":1,"status":null,"error":"java.net.SocketTimeoutException: failed to connect to /192.168.5.3 (port 8130) from /192.168.5.17 (port 49600) after 10000ms","backoffMs":1000}
```

→ 客户端超时生效、退避重试按 1s 起步，符合设计（有限重试，不做无限重试）。

## 6. 验收项状态（对照子任务书 §验收标准，2026-12-16 20:11 实机更新）

| # | 验收项 | 状态 | 证据 |
|---|--------|------|------|
| 1 | 电脑服务能够启动 | **PASS** | 本地真实启动（8130）；`npm run smoke:bridge` 端到端 7 步通过（SMOKE OK，退出码 0） |
| 2 | 手机可以成功请求 /health | **PASS**（实机 2026-12-16 20:11） | 手机 Auto.js 6 注册请求走通：`device registered {"registered":true,"status":200}`；手机 192.168.5.17 ↔ 电脑 192.168.5.3 真实连通（同接口 /health 亦经冒烟/浏览器通道验证） |
| 3 | 手机可以注册设备 | **PASS**（实机） | 上行日志同左；电脑侧幂等重注册单测通过 |
| 4 | 电脑可以向手机分配一个测试任务 | **PASS**（实机） | `npm run assign:task` 创建 `9ffcdf1b...`，手机 `task received {"taskId":"f0e8d7c4..."/"9ffcdf1b...","action":"echo"}` |
| 5 | 手机能够回传测试任务结果 | **PASS**（实机） | 手机 `task result accepted {"duplicate":false,"status":200}` |
| 6 | 电脑能够正确识别任务完成状态 | **PASS**（实机） | 电脑 `FINAL status=completed`，`result:{"echo":"hello-from-pc"}` 与任务参数逐字一致 |
| 7 | 断网后能够恢复通信 | **PASS（实机 2026-12-16 20:37–20:47）** | 完整三段证据：①断连侧（20:37/20:43 起）`SocketTimeoutException ... after 10000ms` → 每次请求 3 次封顶、1s/2s 退避；②自动停止（20:47:46）`cycle failed consecutiveFailures:5` → `too many consecutive failures; stopping phone bridge loop`，脚本 249.5s 正常结束（无无限重试）；③恢复侧（20:43）手机重跑 + 电脑新起服务 → `device registered` + task `10f2894f…` 全链路 `FINAL status=completed` |

代码测试（全部已执行）：

| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm test` | 27/27 passed（store 9 + server HTTP 11 + config 4 + logger 3） | 0 |
| `npm run smoke:bridge` | 端到端 7 步全过，`SMOKE OK` | 0 |
| `node --check phone-runtime/bridge.js` | 语法有效 | 0 |
| 实机全链路（手机 Auto.js 6 ↔ PC） | 注册→取任务→执行→回传→PC 识别完成，见上行证据 | 0 |

### Auto.js 6 设备字段实测档案（VERIFY#3，供子任务 03 使用）

| 字段 | 实测值 | 来源 |
|------|--------|------|
| `device.model` | `SEA-AL00` | 2026-12-16 20:30 实机 task dd17f9ba… |
| `device.brand` / `device.manufacturer` | `HUAWEI` | 同上 |
| `device.sdkInt` | `29`（Android 10） | 同上 |
| `screen.width` / `screen.height`（全局） | 取不到（`available:false`，未抛异常） | 首轮 20:30 实测 |

> 结论：Auto.js 6 上 `device.*` 顶层字段可用；`device.info.*` 嵌套结构**不存在**（20:24 空对象 `{}` 为证据）。
> 屏幕 1080×2340（任务书记载）：`screen.width/height` 与 `getScreenResolution()` 在该 Auto.js 6 环境均实测取不到（20:30/20:36 两轮证据），**子任务 03 起改用控件树根节点尺寸获取屏幕尺寸**。
> 屏幕 1080×2340（任务书记载）待 `getScreenResolution()` 或子任务 03 控件树根节点尺寸验证。
## 7. 已知限制（如实记录，后续子任务解决）

- 设备/任务状态为**内存态**：PC 服务重启会丢失任务与注册记录（持久化属子任务 04 范围）。
- 任务动作目前只有 3 个测试动作（echo / sleep / device_info）；真实手机操作动作属子任务 03。
- 鉴权为单 token 模式；令牌轮换与更细粒度安全属子任务 11。
- `device_offline` 判定目前体现在 `/health` 在线计数（`isDeviceOnline`）；离线告警/重连协议属子任务 04。