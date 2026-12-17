/**
 * run-phone-actions.ts — 子任务 03 实机验收驱动（一次性跑完 12 个手机动作）。
 *
 * 与 dev-assign-task.ts 的区别：
 *   - 只在启动时起一次 BridgeServer（不逐条重启），消除 403/连接失败噪声；
 *   - 参数在代码内是 JS 对象，不经过 Windows shell，彻底绕开 JSON 引号坑；
 *   - 每条动作的 result 自动写入 data/phone-actions-evidence/<序号>-<action>.json；
 *   - 最后打印 PASS/FAIL 汇总，供回填 docs/03-phone-actions-test.md 的 VERIFY 表。
 *
 * 退出码：0 = 全部 succeeded，1 = 任一 failed/timeout/cancelled/异常。
 *
 * 用法：
 *   npm run test:phone-actions
 *   手机侧：Auto.js 6 运行 phone-runtime/bridge.js（新三联文件）。
 */
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import pathmod from "node:path";
import { config } from "../src/config/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";
import type { TaskRecord } from "../src/bridge/types.js";

const deviceId = config.deviceId;
const evidenceDir = pathmod.resolve("data/phone-actions-evidence");
if (!existsSync(evidenceDir)) mkdirSync(evidenceDir, { recursive: true });

// 12 个动作（顺序 = 实机依赖：先开真实 App，再取控件树/截图，后做点击/输入等）。
// 参数是 JS 对象——无 shell 引号问题。坐标/控件文字按需调整。
const STEPS: Array<{ action: string; params: Record<string, unknown>; note: string }> = [
  { action: "get_device_info", params: {}, note: "VERIFY#3 基线信息" },
  { action: "launch_app", params: { package: "com.android.settings" }, note: "VERIFY#17 开真实 App" },
  { action: "get_ui_tree", params: { maxNodes: 300 }, note: "VERIFY#8/#9 真实 App 控件树 + 屏幕尺寸" },
  { action: "get_screenshot", params: { fileName: "settings.png" }, note: "VERIFY#6/#7/#5 截图读回验证（存 Auto.js 脚本工作目录；Android 10 首次需允许存储权限弹窗）" },
  { action: "click", params: { x: 540, y: 1000 }, note: "VERIFY#12 坐标点击" },
  { action: "long_press", params: { x: 540, y: 1000, durationMs: 1500 }, note: "VERIFY#13 长按" },
  { action: "swipe", params: { fromX: 540, fromY: 1900, toX: 540, toY: 600, durationMs: 800 }, note: "VERIFY#14 滑动" },
  { action: "click_control", params: { text: "设置" }, note: "VERIFY#10/#11 控件点击" },
  { action: "input_text", params: { text: "mobile-agent-test" }, note: "VERIFY#15 输入（需先聚焦输入框）" },
  { action: "back", params: {}, note: "VERIFY#16 返回" },
  { action: "get_app_state", params: {}, note: "VERIFY#18 当前应用信息" },
  { action: "wait", params: { ms: 2000 }, note: "等待 + deadline" },
];

const logger = createLogger("run-actions", { level: "error" });
const server = new BridgeServer({
  host: config.bridgeHost,
  port: config.bridgePort,
  token: config.accessToken,
  taskTimeoutMs: config.taskTimeoutMs,
  deviceOfflineMs: config.deviceOfflineMs,
  logger,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitTaskDone(taskId: string, budgetMs: number): Promise<TaskRecord | null> {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    const rec = server.store.getTask(taskId);
    if (rec && rec.status !== "pending" && rec.status !== "assigned" && rec.status !== "running") return rec;
    await sleep(500);
  }
  return server.store.getTask(taskId);
}

let allCompleted = true;
const summary: Array<{ i: number; action: string; status: string; ok: boolean }> = [];

try {
  const port = await server.start();
  console.log(`[run-actions] bridge listening on ${config.bridgeHost}:${port}`);
  console.log(`[run-actions] waiting for phone "${deviceId}" to register...`);
  const reg = Date.now() + 60_000;
  while (!server.store.isRegistered(deviceId) && Date.now() < reg) await sleep(500);
  if (!server.store.isRegistered(deviceId)) {
    console.error("[run-actions] device not registered within 60s; check bridge.js is running");
    process.exit(2);
  }
  console.log(`[run-actions] "${deviceId}" registered; dispatching ${STEPS.length} actions...`);

  for (let i = 0; i < STEPS.length; i++) {
    const step = STEPS[i];
    const task = server.createTask(deviceId, step.action, step.params);
    const rec = await waitTaskDone(task.taskId, 60_000);
    const ok = rec?.status === "succeeded";
    if (!ok) allCompleted = false;
    const evidence = {
      step: i + 1,
      action: step.action,
      note: step.note,
      params: step.params,
      taskId: task.taskId,
      status: rec?.status ?? "missing",
      result: rec?.result ?? null,
      error: rec?.error ?? null,
      ts: new Date().toISOString(),
    };
    const file = pathmod.join(evidenceDir, String(i + 1).padStart(2, "0") + "-" + step.action + ".json");
    writeFileSync(file, JSON.stringify(evidence, null, 2), "utf8");
    summary.push({ i: i + 1, action: step.action, status: rec?.status ?? "missing", ok });
    console.log(
      `[run-actions] #${i + 1} ${step.action.padEnd(14)} -> ${rec?.status ?? "missing"} ` +
        (ok ? "OK" : "!!") + ` | ${step.note} | evidence: ${file}`,
    );
    // 动作间隔：让手机完成动作的副作用（切应用/键盘/动画）再发下一条
    if (i < STEPS.length - 1) await sleep(1500);
  }

  console.log("\n[run-actions] ===== SUMMARY =====");
  for (const s of summary) {
    console.log(`  ${s.ok ? "PASS" : "FAIL"}  #${s.i} ${s.action.padEnd(14)} ${s.status}`);
  }
  console.log(`\n[run-actions] evidence dir: ${evidenceDir}`);
  console.log(`[run-actions] overall: ${allCompleted ? "ALL SUCCEEDED" : "SOME NOT SUCCEEDED (failed/timeout/cancelled)"}`);
  process.exitCode = allCompleted ? 0 : 1;
} catch (err) {
  console.error("[run-actions] fatal:", err);
  process.exitCode = 1;
} finally {
  await server.close().catch(() => {});
}
