/**
 * TaskEngine — subtask 08 memory integration.
 *
 * When a MemoryStore is supplied via TaskEngineOptions.memoryStore:
 *   - before execution: task-relevant memories are retrieved and injected
 *     into the system prompt (bounded, FTS-ranked, no full-history dump);
 *   - after execution: a session-category memory is recorded with the
 *     task text, stop reason, and model summary.
 *
 * The integration is additive: omitting memoryStore means no memory
 * interaction, and all subtask-07 behavior is unchanged.
 */
import { MemoryStore, type MemoryCategory, type MemoryConfidence } from "../memory/store.js";
import type { TaskExecutionResult, TaskStopReason, TaskVerdict } from "./executor.js";

export interface MemorySessionOptions {
  memoryStore: MemoryStore;
  /** Which categories to search when building the context block (default: all). */
  categories?: MemoryCategory[];
  /** Max records to inject into the prompt (default 8, bounded at 50). */
  limit?: number;
}

/**
 * Build the bounded memory context block for a task, ready to append to a
 * system prompt. Returns "" when the store is empty or no records match.
 */
export function memoryContextForTask(
  memoryStore: MemoryStore,
  taskText: string,
  goal?: string,
  options: { categories?: MemoryCategory[]; limit?: number } = {},
): string {
  const subQueries = [taskText, goal ?? ""]
    .filter((q): q is string => q !== undefined && q !== null && q.trim().length > 0);
  return memoryStore.contextBlockFor(subQueries, { categories: options.categories, limit: options.limit });
}

/**
 * Record a session memory after task execution. Called from TaskEngine
 * when a MemoryStore is configured.
 */
export function recordSessionMemory(
  memoryStore: MemoryStore,
  result: Pick<TaskExecutionResult, "taskText" | "stopReason" | "verdict" | "success" | "summary" | "summarySource" | "error">,
): void {
  const confidence: MemoryConfidence = result.success ? "verified" : "inferred";
  memoryStore.add({
    category: "session",
    title: result.taskText,
    content: [
      `stop reason: ${result.stopReason}`,
      `verdict: ${result.verdict}`,
      `summary source: ${result.summarySource}`,
      result.summary ? `summary: ${result.summary}` : "",
      result.error ? `error: ${result.error}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    tags: [result.stopReason, result.verdict],
    confidence,
    sourceKind: "task-summary",
    source: `stop=${result.stopReason};verdict=${result.verdict}`,
  });
}