/**
 * Phone MCP module public API (subtask 05).
 *
 * Wires the Phone Bridge (computer side) into MCP tools so the Agent core
 * (Pi Core, subtask 06) can drive the phone through the standard MCP
 * protocol. The MCP layer is transport-agnostic over the executor: it can be
 * served over stdio (a spawned MCP client) or driven in-process (tests / the
 * Agent core).
 *
 * The executor is backed by the bridge's `BridgeStore` (shared with the HTTP
 * service), so a task created by an MCP tool is the *same* task the phone
 * polls and executes — real execution, never a fabricated result.
 */
import type { BridgeServer } from "../bridge/server.js";
import type { BridgeStore } from "../bridge/store.js";
import type { Logger } from "../logger/index.js";
import { BridgeTaskExecutor } from "./executor.js";
import { createPhoneMcpServer, runMcpStdio, MCP_SERVER_NAME } from "./server.js";
import { TOOL_NAMES } from "./tools.js";
import type { PhoneExecutor } from "./types.js";

export { BridgeTaskExecutor } from "./executor.js";
export type { BridgeTaskExecutorOptions, TaskBackend } from "./executor.js";
export { registerPhoneTools, TOOL_NAMES as PHONE_TOOL_NAMES, TOOL_NAMES } from "./tools.js";
export { createPhoneMcpServer, runMcpStdio, MCP_SERVER_NAME } from "./server.js";
export type {
  BridgeActionRequest,
  PhoneExecutor,
  PhoneTaskOutcome,
  PhoneTaskResult,
  OutcomeStatus,
} from "./types.js";

/**
 * Build a PhoneExecutor that submits to a live Phone Bridge. The executor and
 * the bridge share one `BridgeStore`, so an MCP-created task is the same task
 * the phone executes.
 */
export function executorForBridge(
  bridge: BridgeServer | BridgeStore,
  opts: {
    deviceId: string;
    taskTimeoutMs: number;
    logger?: Logger;
    pollIntervalMs?: number;
    toolTimeoutMs?: number;
  },
): BridgeTaskExecutor {
  // BridgeServer exposes a `store`; use it directly when given a server.
  const backend: BridgeStore = "store" in bridge ? bridge.store : bridge;
  return new BridgeTaskExecutor({
    backend,
    deviceId: opts.deviceId,
    taskTimeoutMs: opts.taskTimeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    toolTimeoutMs: opts.toolTimeoutMs,
    logger: opts.logger,
  });
}

/** Convenience: an MCP server bound to a live bridge + its executor. */
export function mcpServerForBridge(
  bridge: BridgeServer,
  opts: {
    deviceId: string;
    taskTimeoutMs: number;
    logger?: Logger;
    version?: string;
    toolTimeoutMs?: number;
  },
): ReturnType<typeof createPhoneMcpServer> {
  const executor = executorForBridge(bridge, opts);
  return createPhoneMcpServer({
    executor,
    version: opts.version,
    toolTimeoutMs: opts.toolTimeoutMs,
  });
}
