/**
 * Task-tracing public API (subtask 10 — logging, tracing and error recovery).
 *
 * This module is pure observation: it never runs the model, touches the phone
 * or mutates task state. It exists so that, for any taskId, a full task can
 * be reconstructed (events, steps, screenshots, errors, retries, final
 * result) and a failure can be located to a module + step.
 *
 * Integrations (wired in the executor) use TaskTrace as the recorder; this
 * index re-exports everything a caller needs.
 */
export * from "./types.js";
export { classifyError, AgentErrorCodes, ERROR_CODE_DEFS } from "./errors.js";
export type { ClassifiedError, ErrorModule, AgentErrorCode } from "./errors.js";
export { TaskTrace } from "./task-trace.js";
export type { TaskTraceOptions } from "./task-trace.js";