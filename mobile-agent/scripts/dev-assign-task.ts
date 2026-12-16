/**
 * dev-assign-task.ts — 子任务 02 验收测试工具：向真实手机分配一个测试任务。
 *
 * 启动真实 BridgeServer（配置于 MA_BRIDGE_HOST / MA_BRIDGE_PORT），
 * 等待手机（bridge.js）注册后，创建指定动作的任务，轮询并打印终态。
 * 退出码：0 = completed，1 = failed/timed_out/异常，2 = 设备未注册。
 *
 * 用法：
 *   npm run assign:task                          # echo 任务，默认设备 sea-al00
 *   npm run assign:task -- --action=sleep --params={"ms":2000}
 *   npm run assign:task -- --action=device_info
 *   npm run assign:task -- --device=myphone --waitMs=600000
 *
 * 注意：运行本工具时请停掉 `npm run dev`（同一端口只能有一个服务实例，
 * 且任务状态是进程内内存态，见 docs/PROJECT_STATUS.md 已知限制）。
 */
import { parseArgs } from "node:util";
import { config } from "../src/config/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

const { values } = parseArgs({
  options: {
    device: { type: "string", default: config.deviceId },
    action: { type: "string", default: "echo" },
    params: { type: "string", default: JSON.stringify({ message: "hello-from-pc" }) },
    waitMs: { type: "string", default: "300000" },
    intervalMs: { type: "string", default: "1000" },
  },
});

const deviceId = values.device!;
const action = values.action!;
const waitMs = Number(values.waitMs);
const intervalMs = Number(values.intervalMs);

if (action !== "echo" && action !== "sleep" && action !== "device_info") {
  console.error(`unknown action "${action}"; use echo | sleep | device_info`);
  process.exit(2);
}
let params: unknown;
try {
  params = JSON.parse(values.params!);
} catch {
  params = values.params;
}

const logger = createLogger("assign-task", { level: "error" });
const server = new BridgeServer({
  host: config.bridgeHost,
  port: config.bridgePort,
  token: config.accessToken,
  taskTimeoutMs: config.taskTimeoutMs,
  deviceOfflineMs: config.deviceOfflineMs,
  logger,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
process.once("SIGINT", () => { stopping = true; });
process.once("SIGTERM", () => { stopping = true; });

try {
  const port = await server.start();
  console.log(`[assign-task] bridge listening on ${config.bridgeHost}:${port}`);
  console.log(`[assign-task] waiting for phone "${deviceId}" to register (max ${Math.round(waitMs / 1000)}s)`);
  console.log(`[assign-task] on the phone: run phone-runtime/bridge.js with BRIDGE_BASE_URL=http://<PC-LAN-IP>:${port}`);

  const deadline = Date.now() + waitMs;
  let task = null;
  while (!stopping && Date.now() < deadline) {
    if (server.store.isRegistered(deviceId)) {
      task = server.createTask(deviceId, action, params);
      console.log(`[assign-task] device "${deviceId}" registered; created task ${task.taskId} (action=${action}, params=${JSON.stringify(params)})`);
      break;
    }
    await sleep(intervalMs);
  }
  if (!task) {
    console.error(`[assign-task] device "${deviceId}" did not register within ${Math.round(waitMs / 1000)}s`);
    process.exitCode = 2;
    await server.close();
    process.exit(2);
  }

  // Wait for the task to reach a terminal status (completed / failed / timed_out).
  const doneAt = Date.now() + waitMs + config.taskTimeoutMs;
  while (!stopping && Date.now() < doneAt) {
    const rec = server.store.getTask(task.taskId)!;
    if (rec.status === "pending" || rec.status === "in_progress") {
      process.stdout.write(`[assign-task] task ${rec.status}...\n`);
      await sleep(intervalMs);
    } else {
      break;
    }
  }
  if (stopping) {
    console.error("[assign-task] interrupted before task finished");
    process.exitCode = 1;
    await server.close();
    process.exit(1);
  }

  const final = server.store.getTask(task.taskId)!;
  console.log(`[assign-task] FINAL status=${final.status}`);
  console.log(JSON.stringify({ taskId: final.taskId, status: final.status, result: final.result, error: final.error }, null, 2));
  process.exitCode = final.status === "completed" ? 0 : 1;
  await server.close();
} catch (err) {
  console.error("[assign-task] fatal:", err);
  await server.close().catch(() => {});
  process.exit(1);
}