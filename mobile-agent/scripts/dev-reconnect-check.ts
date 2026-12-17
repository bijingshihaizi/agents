/**
 * dev-reconnect-check.ts — 子任务 04 V4#4 实机驱动：断线重连 + 至少一次投递 + 幂等。
 *
 * 流程（PC 侧全自动，仅“让手机掉线再重连”这一步需要你手动做）：
 *   1. 用“长超时”起一个真实 BridgeServer（taskTimeoutMs=120000, deviceOfflineMs=8000），
 *      保证你在操作期间任务不会被超时掉。
 *   2. 等手机注册；创建指定动作任务（默认 wait --ms=15000，给足掉线窗口）。
 *   3. 轮询到任务进入 running（说明手机已 POST /started，V4#2 同时出证据）。
 *   4. 打印醒目提示：让你在“手机正卡在执行中”时手动掉线（见下），再重连/重跑脚本。
 *   5. 持续打印任务状态迁移，直到终态；打印 attempts / uncertain / status。
 *
 * 手动掉线的两种方式（任选其一，均需 PC 服务保持运行）：
 *   A) 手机网络掉线：开飞行模式 3 秒再关（或临时断开 WiFi），让手机的“结果回传”失败。
 *   B) 直接停止 Auto.js 脚本：在执行中（wait 的 15s 内）停掉 bridge.js，再重跑它。
 *      —— B 更稳：执行中被停 = 一定没有结果回传 = 任务留在飞行中，重连后必然重投。
 *
 * 判据（看手机日志，逐字）：
 *   - 重投且已有缓存结果： "task already executed+cached; re-sending cached result (idempotent)"
 *     -> 危险动作未被二次执行（V4#4 PASS 的核心证据）
 *   - 重投且上次执行一半被停（无缓存）： "executing task {..., "redelivered":true}"
 *     -> 本次只执行一次并缓存（at most one execution 不变量）
 *   - PC 侧：attempts >= 2 且终态 succeeded，同时曾出现 uncertain=true（断线期间）
 *
 * 退出码：0 = 终态 succeeded；1 = failed/timeout/cancelled；2 = 设备未注册；3 = 异常。
 *
 * 用法：
 *   npm run reconnect:check                                  # wait 15s，设备 sea-al00
 *   npm run reconnect:check -- --action=wait --ms=30000
 *   npm run reconnect:check -- --action=click --params-file=click.json
 */
import { parseArgs } from "node:util";
import { config } from "../src/config/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

const { values } = parseArgs({
  options: {
    device: { type: "string", default: config.deviceId },
    action: { type: "string", default: "wait" },
    ms: { type: "string", default: "15000" },
    params: { type: "string" },
    "params-file": { type: "string" },
    registerWaitMs: { type: "string", default: "300000" },
    watchMs: { type: "string", default: "300000" },
  },
});

const deviceId = values.device!;
const action = values.action!;

let params: unknown = { ms: Number(values.ms) };
if (values["params-file"]) {
  const fs = await import("node:fs");
  const raw = fs.readFileSync(values["params-file"]!, "utf8").replace(/^\uFEFF/, "");
  params = JSON.parse(raw);
  console.log(`[reconnect] params from file: ${JSON.stringify(params)}`);
} else if (values.params) {
  try {
    params = JSON.parse(values.params);
  } catch {
    params = values.params;
  }
}

const registerWaitMs = Number(values.registerWaitMs);
const watchMs = Number(values.watchMs);

const logger = createLogger("reconnect-check", { level: "error" });
const server = new BridgeServer({
  host: config.bridgeHost,
  port: config.bridgePort,
  token: config.accessToken,
  taskTimeoutMs: 120_000, // 长超时：操作窗口内不掉状态
  deviceOfflineMs: 8_000, // 掉线 8s 判离线 -> 触发 uncertain
  logger,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
process.once("SIGINT", () => (stopping = true));
process.once("SIGTERM", () => (stopping = true));

try {
  const port = await server.start();
  console.log(`[reconnect] bridge listening on ${config.bridgeHost}:${port}（本 driver 全程不关服务）`);
  console.log(`[reconnect] 等手机 "${deviceId}" 注册（最多 ${Math.round(registerWaitMs / 1000)}s）…`);

  const regDeadline = Date.now() + registerWaitMs;
  while (!stopping && !server.store.isRegistered(deviceId) && Date.now() < regDeadline) {
    await sleep(500);
  }
  if (!server.store.isRegistered(deviceId)) {
    console.error(`[reconnect] 设备 "${deviceId}" 未注册，请在手机运行 bridge.js 后重试`);
    await server.close();
    process.exit(2);
  }

  const task = server.createTask(deviceId, action, params);
  console.log(`[reconnect] created task ${task.taskId} (action=${action}, params=${JSON.stringify(params)})`);

  // 等任务进入 running（手机 /started 已到）
  const runDeadline = Date.now() + 60_000;
  while (!stopping && Date.now() < runDeadline) {
    const rec = server.store.getTask(task.taskId)!;
    if (rec.status === "running") break;
    if (rec.status === "succeeded" || rec.status === "failed" || rec.status === "cancelled" || rec.status === "timeout") break;
    await sleep(300);
  }
  {
    const rec = server.store.getTask(task.taskId)!;
    if (rec.status !== "running") {
      console.log(`[reconnect] 任务未到 running（当前 ${rec.status}），仍可继续按下方提示操作`);
    } else {
      console.log(`[reconnect] 任务已进入 running（手机已 /started）attempts=${rec.attempts}`);
    }
  }

  console.log("");
  console.log("============================================================");
  console.log("▶▶  现在请你手动操作（PC 服务保持运行）：");
  console.log("    首选 B：立刻在 Auto.js 6 里【停止】正在跑的 bridge.js，");
  console.log("            等 10 秒后再【重新运行】它（= 掉线->重连，且没回传结果）");
  console.log("    或   A：开飞行模式 3 秒再关，让“结果回传”失败后再重连。");
  console.log("    重连后手机会自动重投这个飞行中任务并回传结果，driver 会持续打印状态。");
  console.log("============================================================");

  // 观察直到终态
  const watchDeadline = Date.now() + watchMs;
  let lastStatus = "";
  while (!stopping && Date.now() < watchDeadline) {
    const rec = server.store.getTask(task.taskId)!;
    const line = `status=${rec.status} attempts=${rec.attempts} uncertain=${rec.uncertain}`;
    if (line !== lastStatus) {
      console.log(`[reconnect] ${line}`);
      lastStatus = line;
    }
    if (rec.status === "succeeded" || rec.status === "failed" || rec.status === "timeout" || rec.status === "cancelled") {
      break;
    }
    await sleep(500);
  }

  const final = server.store.getTask(task.taskId)!;
  console.log("");
  console.log(`[reconnect] FINAL status=${final.status} attempts=${final.attempts}`);
  console.log(
    final.attempts >= 2
      ? "[reconnect] attempts>=2 => 发生了重投（at-least-once）。请在手机日志找 " +
        "\"task already executed+cached; re-sending cached result (idempotent)\"（有缓存，未二次执行）" +
        " 或 \"executing task {...redelivered:true}\"（无缓存，只执行一次）。"
      : "[reconnect] attempts<2 => 未观察到重投；请确认手动掉线/停止确实覆盖了结果回传窗口。",
  );
  console.log(`[reconnect] 手机侧判据：同一危险动作只执行一次（屏幕未被二次点击/二次滑动）。`);

  process.exitCode = final.status === "succeeded" ? 0 : 1;
  await sleep(2000); // 给打印完的缓冲
  await server.close();
  if (process.exitCode === 0) process.exit(0);
  process.exit(1);
} catch (err) {
  console.error("[reconnect] fatal:", err);
  await server.close().catch(() => {});
  process.exit(3);
}
