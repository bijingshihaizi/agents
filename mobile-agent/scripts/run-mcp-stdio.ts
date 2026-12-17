/**
 * run-mcp-stdio.ts — standalone Phone MCP server over stdio (subtask 05).
 *
 * Serves the ten phone_* MCP tools AND the Phone Bridge in one process, so a
 * single `node`/`tsx` launch both exposes MCP to any MCP client (stdio) and
 * delivers the real tasks to the Auto.js 6 phone.
 *
 * Usage:
 *   npx tsx scripts/run-mcp-stdio.ts          # MCP on stdio + bridge on :8130
 *
 * The MCP client talks to this process over stdio (JSON-RPC lines). Phone
 * task delivery uses the configured bridge host/port/device/token.
 *
 * Config comes from env/.env (MA_BRIDGE_HOST, MA_BRIDGE_PORT, MA_DEVICE_ID,
 * MA_ACCESS_TOKEN, MA_TASK_TIMEOUT_MS, MA_DEVICE_OFFLINE_MS, MA_LOG_LEVEL).
 */
import { config } from "../src/config/index.js";
import { createAppLogger } from "../src/index.js";
import { BridgeServer } from "../src/bridge/server.js";
import {
  BridgeTaskExecutor,
  runMcpStdio,
} from "../src/mcp/index.js";

async function main(): Promise<void> {
  const logger = createAppLogger();

  // 1) Start the Phone Bridge HTTP service (phone polls it for tasks).
  const bridge = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    token: config.accessToken,
    taskTimeoutMs: config.taskTimeoutMs,
    deviceOfflineMs: config.deviceOfflineMs,
    logger,
  });
  const port = await bridge.start();
  logger.info("phone bridge + MCP stdio server starting", {
    bridge: `${config.bridgeHost}:${port}`,
    deviceId: config.deviceId,
  });

  // 2) Build the MCP executor against this bridge's shared store, then serve
  //    MCP tools over stdio. The phone and the MCP tools share one task queue.
  const executor = new BridgeTaskExecutor({
    backend: bridge.store,
    deviceId: config.deviceId,
    taskTimeoutMs: config.taskTimeoutMs,
    logger: logger,
  });

  const mcp = await runMcpStdio({
    executor,
    startBridge: async () => ({
      close: async () => {
        await bridge.close();
      },
    }),
  });

  const shutdown = async (sig: string): Promise<void> => {
    logger.info("mcp stdio shutting down", { signal: sig });
    await mcp.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info("MCP stdio server ready", {
    protocol: "stdio",
    tools: 10,
    deviceId: config.deviceId,
  });
}

main().catch((err) => {
  // stdio servers should keep stdout clean for JSON-RPC; log fatal to stderr.
  process.stderr.write(`[mcp-stdio] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
