import { config } from "./config/index.js";
import { createLogger, type Logger } from "./logger/index.js";
import { BridgeServer } from "./bridge/server.js";

/**
 * Mobile Agent entry point — subtask 02 phase.
 *
 * Wires configuration + logging (subtask 01) and starts the Phone Bridge
 * HTTP service (subtask 02). The Agent, Phone, MCP, Memory, Skills and
 * Security modules are still placeholders; the Agent core (Pi Core) is
 * integrated in subtask 06.
 */
export { config } from "./config/index.js";
export type { MobileAgentConfig } from "./config/index.js";
export * from "./logger/index.js";
export { BridgeServer } from "./bridge/server.js";
export { BridgeStore } from "./bridge/store.js";
export type { BridgeTask, TaskRecord, TaskResultPayload, DeviceRecord } from "./bridge/index.js";

export function createAppLogger(): Logger {
  return createLogger("mobile-agent", {
    level: (process.env.MA_LOG_LEVEL as "debug" | "info" | "warn" | "error" | undefined) ?? "info",
    logDir: config.logDir,
    secrets: config.accessToken ? [config.accessToken] : [],
  });
}

export interface BridgeApp {
  server: BridgeServer;
  close: () => Promise<void>;
}

/**
 * Start the Phone Bridge HTTP service bound to the configured
 * host/port. Resolves once the socket is listening so tests and callers
 * know the service is actually up.
 */
export async function startBridgeApp(): Promise<BridgeApp> {
  const logger = createAppLogger();
  const server = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    token: config.accessToken,
    taskTimeoutMs: config.taskTimeoutMs,
    deviceOfflineMs: config.deviceOfflineMs,
    logger,
  });
  const boundPort = await server.start();
  logger.info("mobile-agent bridge started", {
    host: config.bridgeHost,
    port: boundPort,
    deviceId: config.deviceId,
    modelProvider: config.modelProvider,
    modelId: config.modelId,
    accessTokenConfigured: Boolean(config.accessToken),
  });

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    logger.info("shutting down phone bridge");
    await server.close();
  };

  process.once("SIGINT", () => void close().then(() => process.exit(0)));
  process.once("SIGTERM", () => void close().then(() => process.exit(0)));

  return { server, close };
}

export async function main(): Promise<void> {
  const app = await startBridgeApp();
  // Keep the process alive; graceful shutdown is wired in startBridgeApp.
  void app;
}

// Only auto-run when executed directly (not when imported by tests).
const isDirectRun = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("\\").pop()!.replace(/\.ts$/, ".ts"));
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[mobile-agent] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}