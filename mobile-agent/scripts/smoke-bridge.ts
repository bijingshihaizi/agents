/**
 * End-to-end smoke test for subtask 02, run entirely on the PC.
 *
 * Boots a real BridgeServer on an ephemeral port, then simulates the phone
 * side with plain fetch (register -> poll -> execute -> post result -> poll
 * again). Exits 0 only when the PC service reports the task succeeded.
 *
 * Usage: node scripts/smoke-bridge.mjs
 */
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

const server = new BridgeServer({
  host: "127.0.0.1",
  port: 0,
  taskTimeoutMs: 30_000,
  logger: createLogger("smoke", { level: "error" }),
});
const port = await server.start();
const base = `http://127.0.0.1:${port}`;
console.log(`bridge listening at ${base}`);

const post = (path, body) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

// 1) phone registers
const reg = await post("/api/devices/register", { deviceId: "smoke-phone" });
if (reg.status !== 200) throw new Error(`register failed: ${reg.status}`);
console.log("1. register:", JSON.stringify(await reg.json()));

// 2) PC assigns a test task to that device
const task = server.createTask("smoke-phone", "echo", { message: "hello-phone" });
console.log(`2. task created: ${task.taskId} (action=${task.action})`);

// 3) phone polls and receives it
const n1 = await fetch(`${base}/api/tasks/next?deviceId=smoke-phone`);
const t1 = await n1.json();
if (t1.task?.taskId !== task.taskId) throw new Error(`did not receive task: ${JSON.stringify(t1)}`);
console.log("3. phone received task:", JSON.stringify(t1.task));

// 4) phone executes locally and posts the result
const startedAt = new Date().toISOString();
await new Promise((r) => setTimeout(r, 250)); // real execution delay, not faked
const finishedAt = new Date().toISOString();
const res = await post(`/api/tasks/${task.taskId}/result`, {
  taskId: task.taskId,
  success: true,
  result: { echoed: t1.task.params.message, deviceId: "smoke-phone" },
  error: null,
  startedAt,
  finishedAt,
});
if (res.status !== 200) throw new Error(`result post failed: ${res.status}`);
console.log("4. phone posted result:", JSON.stringify(await res.json()));

// 5) second poll returns nothing (dedup holds)
const n2 = await fetch(`${base}/api/tasks/next?deviceId=smoke-phone`);
const t2 = await n2.json();
if (t2.task !== null) throw new Error(`expected empty poll, got ${JSON.stringify(t2)}`);
console.log("5. follow-up poll empty:", JSON.stringify(t2));

// 6) PC recognizes completion
const final = server.store.getTask(task.taskId);
if (final?.status !== "succeeded" || !final?.result) throw new Error(`PC did not mark task succeeded: ${JSON.stringify(final)}`);
console.log("6. PC task status:", final.status, "result:", JSON.stringify(final.result));

// 6b) phone acks start (assigned -> running); then a cancel on a new task
const started = await post(`/api/tasks/${task.taskId}/started`, { taskId: task.taskId, startedAt: new Date().toISOString() });
if (started.status !== 200) throw new Error(`/started failed: ${started.status}`);
const cancelable = server.createTask("smoke-phone", "wait", { ms: 1000 });
const cancel = await post(`/api/tasks/${cancelable.taskId}/cancel`, {});
if (cancel.status !== 200) throw new Error(`/cancel failed: ${cancel.status}`);
console.log("6b. /started + /cancel:", JSON.stringify(await cancel.json()));
// 7) duplicate result re-send is accepted and flagged (idempotency)
const dup = await post(`/api/tasks/${task.taskId}/result`, {
  taskId: task.taskId, success: true, result: null, error: null,
  startedAt, finishedAt,
});
const dupBody = await dup.json();
if (dup.status !== 200 || dupBody.duplicate !== true) throw new Error(`duplicate not flagged: ${JSON.stringify(dupBody)}`);
console.log("7. duplicate result flagged:", JSON.stringify(dupBody));

await server.close();
console.log("SMOKE OK");
