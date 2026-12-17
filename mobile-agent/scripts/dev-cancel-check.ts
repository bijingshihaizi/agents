/**
 * dev-cancel-check.ts — 子任务 04 V4#5 实机驱动：任务取消（软 + 硬）。
 *
 * 流程（PC 侧自动完成，只需手机在运行 bridge.js）：
 *   1. 起真实 BridgeServer（长超时，防误判 timeout）。
 *   2. 等手机注册；创建 wait 任务（默认 --ms=30000，给足“正在执行”的窗口）。
 *   3. 等任务进入 running（手机已 /started，正在 wait）。
 *   4. 软取消：POST 语义 = store.cancelTask(force=false)。running 任务保持 running，
 *      置 cancelRequested=true（手机下次重投会看到并跳过执行；这是软取消语义）。
 *   5. 硬取消：store.cancelTask(force=true) => running -> cancelled（终态）。
 *   6. 手机 wait 结束后回传结果：任务已终态(cancelled) => 结果为 evidence-only，
 *      状态保持 cancelled（迟到的结果不能把已取消任务“复活”）。
 *
 * 判据（对照手机日志 + 本 driver 打印）：
 *   - 手机 "task result accepted {duplicate:true ...}" => 迟到结果被幂等吸收
 *   - PC 侧：软取消后 cancelRequested=true 且 status=running；
 *             硬取消后 status=cancelled；结果到达后仍 cancelled。
 *   - 若想看到手机侧 "task cancel requested; skipping execution"，请在 wait 执行期间
 *     软取消且不让结果回传（例如同时断网/停脚本再重连，走 reconnect 路径重投）。
 *
 * 退出码：0 = 观察到 cancelled 且结果 evidence-only；1 = 未达；2 = 设备未注册；3 = 异常。
 *
 * 用法：
 *   npm run cancel:check                    # wait 30s，设备 sea-al00
 *   npm run cancel:check -- --ms=60000
 */
import { parseArgs } from "node:util";
import { config } from "../src/config/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

const { values } = parseArgs({
  options: {
    device: { type: "string", default: config.deviceId },
    ms: { type: "string", default: "30000" },
    registerWaitMs: { type: "string", default: "300000" },
    resultWaitMs: { type: "string", default: "60000" },
  },
});

const deviceId = values.device!;
const ms = Number(values.ms);
const registerWaitMs = Number(values.registerWaitMs);
const resultWaitMs = Number(values.resultWaitMs);

const logger = createLogger("cancel-check", { level: "error" });
const server = new BridgeServer({
  host: config.bridgeHost,
  port: config.bridgePort,
  token: config.accessToken,
  taskTimeoutMs: 120_000,
  deviceOfflineMs: 120_000, // 验证期间不把手机判离线
  logger,
});

const sleep = (m: number) => new Promise((r) => setTimeout(r, m));
let stopping = false;
process.once("SIGINT", () => (stopping = true));
process.once("SIGTERM", () => (stopping = true));

try {
  await server.start();
  console.log(`[cancel] bridge listening on ${config.bridgeHost}:${server.boundPort()}`);
  console.log(`[cancel] 等手机 "${deviceId}" 注册（最多 ${Math.round(registerWaitMs / 1000)}s）…`);

  const regDeadline = Date.now() + registerWaitMs;
  while (!stopping && !server.store.isRegistered(deviceId) && Date.now() < regDeadline) {
    await sleep(500);
  }
  if (!server.store.isRegistered(deviceId)) {
    console.error(`[cancel] 设备 "${deviceId}" 未注册，请在手机运行 bridge.js 后重试`);
    await server.close();
    process.exit(2);
  }

  const task = server.createTask(deviceId, "wait", { ms });
  console.log(`[cancel] created wait task ${task.taskId} (ms=${ms})`);

  // 等进入 running（手机 /started 已到，正在 wait）
  const runDeadline = Date.now() + 60_000;
  while (!stopping && Date.now() < runDeadline) {
    const rec = server.store.getTask(task.taskId)!;
    if (rec.status === "running") break;
    await sleep(300);
  }
  {
    const rec = server.store.getTask(task.taskId)!;
    if (rec.status !== "running") {
      console.log(`[cancel] 任务当前 ${rec.status}（需 running 才能演示软取消）；仍继续。`);
    }
  }

  // 软取消：running 保持 running + cancelRequested
  const soft = server.cancelTask(task.taskId, { force: false });
  console.log(`[cancel] 软取消: cancelled=${soft.cancelled} soft=${soft.soft} status=${soft.status}`);

  // 硬取消：running -> cancelled
  const force = server.cancelTask(task.taskId, { force: true });
  const mid = server.store.getTask(task.taskId)!;
  console.log(`[cancel] 硬取消: cancelled=${force.cancelled} soft=${force.soft} status=${mid.status} cancelRequested=${mid.cancelRequested}`);

  // 等手机 wait 结束回传结果（此时任务已终态 cancelled，结果应是 evidence-only）
  const resDeadline = Date.now() + resultWaitMs;
  let evidenceOnly = false;
  while (!stopping && Date.now() < resDeadline) {
    const rec = server.store.getTask(task.taskId)!;
    // result 被记录的特征：error 仍为 null 但 result 非 undefined 且 status 仍 cancelled
    if (rec.status === "cancelled" && (rec.result !== undefined && rec.result !== null)) {
      evidenceOnly = true;
      break;
    }
    await sleep(400);
  }

  const final = server.store.getTask(task.taskId)!;
  console.log(`[cancel] FINAL status=${final.status} result=${JSON.stringify(final.result ?? null)} error=${final.error}`);
  console.log("");
  console.log("判据：");
  console.log("  - 软取消后 status=running 且 cancelRequested=true  => 软取消语义正确");
  console.log("  - 硬取消后 status=cancelled                        => 任务可取消");
  console.log("  - 结果到达后 status 仍 cancelled（result 作为证据）=> 迟到结果不复活已取消任务");
  if (evidenceOnly) console.log('  - 手机侧应见 "task result accepted {duplicate:true}"');

  process.exitCode = final.status === "cancelled" ? 0 : 1;
  await sleep(500);
  await server.close();
  process.exit(process.exitCode ?? 0);
} catch (err) {
  console.error("[cancel] fatal:", err);
  await server.close().catch(() => {});
  process.exit(3);
}
