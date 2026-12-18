/**
 * Mobile Agent entry point — subtask 06 phase.
 *
 * Wires configuration + logging (subtask 01), tracing (subtask 10) and exposes the Phone Bridge
 * HTTP service (subtasks 02/04) plus the Phone MCP server (subtask 05): the
 * ten phone_* tools that forward to the bridge and await real device results.
 *
 * The Agent core (Pi Core) is now integrated in subtask 06 (src/agent/); Memory in subtask 08
 * (src/memory/); Skills in subtask 09 (src/skills/); Security & authorization in subtask 11
 * (src/security/ — device identity, token verification, parameter validation, task cancellation,
 * step/time limits, high-risk detection, scoped authorization, and a masked JSONL audit log).
 */
import { config } from "./config/index.js";
import { createLogger, type Logger } from "./logger/index.js";
import { BridgeServer } from "./bridge/server.js";
export { config } from "./config/index.js";
export type { MobileAgentConfig } from "./config/index.js";
export * from "./logger/index.js";
export { BridgeServer, BridgeStore } from "./bridge/index.js";
export {
  assertTransition,
  canTransition,
  isTerminal,
  isNonTerminal,
  isTaskStatus,
  InvalidTransitionError,
  VALID_TRANSITIONS,
  ALL_TASK_STATUSES,
  TERMINAL_STATUSES,
} from "./bridge/state-machine.js";
export type {
  BridgeTask,
  TaskRecord,
  TaskResultPayload,
  TaskStartPayload,
  TaskCancelPayload,
  TaskStatus,
  BridgeHealth,
  DeviceStatusResponse,
} from "./bridge/types.js";
export type { DeviceRecord, MarkStartedResult, CancelResult, ResultOutcome } from "./bridge/store.js";

// Subtask 05: Phone MCP server (tools + executor + stdio runner).
export * from "./mcp/index.js";

// Subtask 06: Agent Core (Pi Core) — model runtime + MCP phone tools + Agent loop.
export { MobileAgent } from "./agent/index.js";
export type { MobileAgentOptions, AgentTurn } from "./agent/index.js";
export { createModelRuntime, isBuiltinProviderId } from "./agent/model.js";
export type { ModelRuntime } from "./agent/model.js";
export { connectMcpPhoneTools } from "./agent/mcp-tools.js";
export type { McpPhoneTools, McpPhoneToolsOptions, McpClientLike } from "./agent/mcp-tools.js";
export { buildAgentSystemPrompt } from "./agent/system-prompt.js";
export type { BuildSystemPromptOptions } from "./agent/system-prompt.js";

// Subtask 07: Task planning + execution engine.
export { TaskPlanner, parseJsonObject, parseJsonLoose, READ_ONLY_TOOLS, SIDE_EFFECT_TOOLS } from "./agent/planner.js";
export type {
  TaskPlannerOptions,
  TaskUnderstanding,
  TaskPlan,
  TaskPlanStep,
} from "./agent/planner.js";
export { TaskEngine, parseVerdict } from "./agent/executor.js";
export type {
  TaskStopReason,
  TaskVerdict,
  ExecutedStep,
  TaskExecutionResult,
  TaskExecutionOptions,
  TaskEngineOptions,
} from "./agent/executor.js";

// Subtask 10: task tracing + unified error classification.
export { TaskTrace, classifyError, AgentErrorCodes, ERROR_CODE_DEFS } from "./trace/index.js";
export * from "./security/index.js";
export type {
  ClassifiedError,
  ErrorModule,
  AgentErrorCode,
  TraceEvent,
  TaskTraceView,
  TaskTraceOptions,
} from "./trace/index.js";

// Subtask 09: Skills system (Markdown) — bounded, relevance-ranked, advisory
// skill injection; never bypasses the MCP phone tools or the authorization gate.
export {
  SkillStore,
  renderSkillBlock,
  parseSkill,
  scanSkillsDirectory,
  listSkillFiles,
  openSkillStore,
  defaultSkillsDir,
  SKILL_STATUSES,
} from "./skills/index.js";
export type {
  Skill,
  ParsedSkill,
  SkillExecutionRecord,
  ScoredSkill,
  SkillSearchOptions,
  SkillStatus,
  ScanOptions,
  ScanResult,
} from "./skills/index.js";

// Subtask 08: Memory system (SQLite + Markdown) — long-term memory with
// 4 categories, confidence levels, source tracking, secret guard, FTS5
// relevance retrieval and bounded context injection.
export {
  MemoryStore,
  renderContextBlock,
  openMemoryStore,
  defaultMemoryDbPath,
  MemorySecretDetectedError,
  detectSecrets,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SOURCE_KINDS,
  SCHEMA_VERSION,
} from "./memory/index.js";
export type {
  MemoryCategory,
  MemoryConfidence,
  MemoryInput,
  MemoryListFilters,
  MemoryPatch,
  MemoryRecord,
  MemorySearchOptions,
  MemorySourceKind,
} from "./memory/index.js";
export {
  memoryToMarkdown,
  markdownToMemory,
  exportToMarkdown,
  importFromMarkdown,
} from "./memory/index.js";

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
 * Start the Phone Bridge HTTP service bound to the configured host/port.
 * Resolves once the socket is listening so tests and callers know the service
 * is actually up.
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


