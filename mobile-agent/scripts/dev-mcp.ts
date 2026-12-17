/**
 * dev-mcp.ts — 子任务 05 实机验收工具：用真实 MCP Client 逐个调用 10 个
 * phone_* 工具，任务经 Phone Bridge 下发到真实手机（Auto.js 6）。
 *
 * 与 dev-assign-task 相同约定：
 *   退出码 0 = 全部工具调用成功；1 = 有工具失败/异常；2 = 设备未注册。
 *
 * 用法：
 *   npm run test:mcp                       # 逐个调用全部 10 个工具（含副作用动作）
 *   npm run test:mcp -- --readonly          # 只调用只读工具（get_screen/ui_tree/app_state/wait）
 *   npm run test:mcp -- --timeout=90000 --uitree=150   # 拉长 bridge 任务超时（慢动作如 get_ui_tree）与 ui_tree 节点上限
 *   npm run test:mcp -- --offline=180000                # 设备离线判定窗口（长动作期间手机不发心跳，需 >= 最慢动作）
 *   npm run test:mcp -- --waitMs=120000
 *   npm run test:mcp -- --only=phone_click,phone_wait
 *
 * 注意：运行前请先停掉其它占用同一端口的 bridge 实例；手机需运行
 * phone-runtime/bridge.js 指向本服务端口。手机离线时本工具会如实报告
 * 每个工具为 device_offline（PENDING DEVICE TEST），绝不虚报成功。
 */
import { parseArgs } from "node:util";
import { config } from "../src/config/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";
import { config as appConfig } from "../src/config/index.js";
import { BridgeTaskExecutor } from "../src/mcp/executor.js";
import { createPhoneMcpServer } from "../src/mcp/server.js";
import { TOOL_NAMES } from "../src/mcp/tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const READONLY = new Set([
  "phone_get_screen",
  "phone_get_ui_tree",
  "phone_get_app_state",
  "phone_wait",
]);

const { values } = parseArgs({
  options: {
    device: { type: "string", default: config.deviceId },
    waitMs: { type: "string", default: "120000" },
    intervalMs: { type: "string", default: "1000" },
    /** Bridge per-task timeout in ms; executor budget = this + 5000. Default 60000. */
    timeout: { type: "string", default: "60000" },
    /** Node cap for phone_get_ui_tree in this run. Default 200. */
    uitree: { type: "string", default: "200" },
    /** ms without a heartbeat before the PC counts the device offline. Long single-threaded
     *  phone actions (get_ui_tree on a dense page, wait) suppress heartbeats, so keep this
     *  >= the longest expected action. Default 180000 (3 min). */
    offline: { type: "string", default: "180000" },
    readonly: { type: "boolean", default: false },
    only: { type: "string" },
  },
});

const deviceId = values.device!;
const waitMs = Number(values.waitMs);
const intervalMs = Number(values.intervalMs);
const taskTimeoutMs = Number(values.timeout);
const uiTreeMaxNodes = Number(values.uitree);
const deviceOfflineMs = Number(values.offline);

// 选择要调用的工具：--only > 默认全部；--readonly 收窄到只读 4 个。
let tools = TOOL_NAMES.slice();
if (values.only) tools = values.only.split(",").map((s) => s.trim()).filter(Boolean);
if (values.readonly) tools = tools.filter((t) => READONLY.has(t));

/** 每个工具在本实机验收里使用的参数（保守值；副作用动作已显著化）。 */
function argsFor(tool: string): Record<string, unknown> {
  switch (tool) {
    case "phone_get_screen": return { fileName: "ma-mcp-shot.png" };
    case "phone_get_ui_tree": return { maxNodes: uiTreeMaxNodes };
    case "phone_click": return { x: 540, y: 1000 };
    case "phone_long_press": return { x: 540, y: 1000, durationMs: 600 };
    case "phone_swipe": return { fromX: 540, fromY: 1800, toX: 540, toY: 700, durationMs: 700 };
    case "phone_input": return { text: "mobile-agent-mcp" };
    case "phone_launch_app": return { package: "com.android.settings" };
    case "phone_back": return {};
    case "phone_wait": return { ms: 1500 };
    case "phone_get_app_state": return {};
    default: return {};
  }
}

async function main(): Promise<void> {
  const logger = createLogger("dev-mcp", {
    level: (process.env.MA_LOG_LEVEL as "debug" | "info" | "warn" | "error" | undefined) ?? "info",
    logDir: appConfig.logDir,
    fileName: "dev-mcp",
    secrets: appConfig.accessToken ? [appConfig.accessToken] : [],
    console: { info: () => {}, error: () => {} }, // keep the per-tool summary on stdout clean
  });
  console.log(`[dev-mcp] tool-call audit log -> ${appConfig.logDir}/dev-mcp.log`);
  const bridge = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    token: config.accessToken,
    taskTimeoutMs: taskTimeoutMs,
    deviceOfflineMs: deviceOfflineMs,
    logger,
  });
  const port = await bridge.start();
  const executor = new BridgeTaskExecutor({
    backend: bridge.store,
    deviceId,
    taskTimeoutMs: taskTimeoutMs,
    logger,
  });

  console.log(`[dev-mcp] bridge listening on ${config.bridgeHost}:${port}`);
  console.log(`[dev-mcp] bridge taskTimeoutMs=${taskTimeoutMs} (executor budget=${taskTimeoutMs + 5000}); get_ui_tree maxNodes=${uiTreeMaxNodes}; deviceOfflineMs=${deviceOfflineMs}`);
  console.log(`[dev-mcp] tools to call: ${tools.join(", ")}`);
  console.log(`[dev-mcp] waiting for phone "${deviceId}" to register (max ${Math.round(waitMs / 1000)}s)...`);
  console.log(`[dev-mcp] on the phone: run phone-runtime/bridge.js -> BRIDGE_BASE_URL=http://<PC-LAN-IP>:${port}`);

  // 等设备注册（否则每个工具都会是 device_offline，但仍会把 MCP 链路本身验完）。
  const regDeadline = Date.now() + waitMs;
  while (!bridge.store.isRegistered(deviceId) && Date.now() < regDeadline) {
    await sleep(intervalMs);
  }
  const online = bridge.store.isDeviceOnline(deviceId);
  if (!bridge.store.isRegistered(deviceId)) {
    console.log(`[dev-mcp] WARNING: device "${deviceId}" not registered within budget; MCP link will be validated but phone actions report device_offline (PENDING DEVICE TEST).`);
  } else {
    console.log(`[dev-mcp] device "${deviceId}" registered; online=${online}`);
  }

  // 真实 MCP 客户端（内存传输，与 spawn 客户端走同一套协议）。
  const server = createPhoneMcpServer({ executor, version: "0.5.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "dev-mcp-client", version: "0.1.0" });
  await client.connect(clientTransport);

  const listed = await client.listTools();
  console.log(`[dev-mcp] MCP server exposes ${listed.tools.length} tools`);
  // MCP client per-request timeout (RequestOptions.timeout) must exceed the executor budget
  // (taskTimeoutMs + 5000), otherwise the SDK client's 60s DEFAULT_REQUEST_TIMEOUT_MSEC fires
  // first and throws -32001 'Request timed out' before the phone finishes a slow tool.
  const clientRequestTimeoutMs = taskTimeoutMs + 15000;
  console.log(`[dev-mcp] MCP client per-request timeout = ${clientRequestTimeoutMs} ms (> executor budget ${taskTimeoutMs + 5000} ms)`);

  let failures = 0;
  const rows: Array<{ tool: string; ok: boolean; status: string; note: string }> = [];
  for (const tool of tools) {
    const args = argsFor(tool);
    try {
      const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: clientRequestTimeoutMs });
      const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
      const ok = sc.ok === true;
      const status = String(sc.status ?? ((res as { isError?: boolean }).isError ? "error" : "ok"));
      const note = ok
        ? "phone succeeded"
        : String(sc.error ?? (res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "error");
      if (!ok) failures += 1;
      rows.push({ tool, ok, status, note });
      console.log(`  ${ok ? "PASS" : "FAIL"} ${tool} -> ${status}`);
      if (!ok) console.log(`        ${note}`);
    } catch (e) {
      failures += 1;
      rows.push({ tool, ok: false, status: "exception", note: String(e) });
      console.log(`  EXC  ${tool} -> ${e}`);
    }
    await sleep(300); // 让副作用动作之间留出 UI 稳定时间
  }

  console.log(`\n[dev-mcp] summary: ${tools.length - failures}/${tools.length} tools ok`);
  for (const r of rows) console.log(`   ${r.ok ? "PASS" : "FAIL"}  ${r.tool}  [${r.status}]  ${r.note}`);

  await client.close();
  await server.close();
  await bridge.close();
  process.exitCode = !bridge.store.isRegistered(deviceId) ? 2 : failures === 0 ? 0 : 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error("[dev-mcp] fatal:", err);
  process.exit(1);
});



