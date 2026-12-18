/**
 * Task-trace event model (subtask 10 — logging, tracing and error recovery).
 *
 * One agent task = one trace. Every trace has a unique taskId; every
 * execution step has a unique stepId; every event that belongs to a step
 * carries that stepId. Phone (bridge) task ids are linked in too, so a
 * trace can jump to the bridge-level execution record of any phone action.
 *
 * The event vocabulary (subtask book "记录" list):
 *   task.started      - the user task text (+ device/option context)
 *   task.plan         - the model-produced step plan (advisory)
 *   step.start        - a step began (unique stepId)
 *   step.end          - a step finished (ok/error + classification)
 *   tool.call         - a model-issued phone tool call (MCP params captured)
 *   tool.result       - the phone/MCP result (ok, error, classified code)
 *   screenshot        - a captured screenshot linked to task/step/bridgeTask
 *   error.record      - any classified error (code + module + step)
 *   retry.record      - a retry/repeat observation (loop guard, failure breaker)
 *   task.finished     - final result (stopReason, verdict, success, summary)
 *
 * Events are JSON-serializable, append-only, and written as JSONL so a trace
 * can be replayed/recovered from a single file without re-running the task.
 */
import type { ClassifiedError } from "./errors.js";

/** One agent task identifier (unique per task; see TaskTrace.newTaskId()). */
export type AgentTaskId = string;
/** One execution step within a task (unique per step). */
export type AgentStepId = string;

export type TraceEventKind =
  | "task.started"
  | "task.plan"
  | "step.start"
  | "step.end"
  | "tool.call"
  | "tool.result"
  | "screenshot"
  | "error.record"
  | "retry.record"
  | "task.finished";

/** Base fields shared by every trace event. */
export interface TraceEventBase {
  /** ISO-8601 timestamp the event was recorded. */
  ts: string;
  /** The kind of this event. */
  kind: TraceEventKind;
  /** Owning task (required on every event). */
  taskId: AgentTaskId;
  /** Owning step, when the event belongs to one (required for step-scoped kinds). */
  stepId?: AgentStepId;
}

export interface TaskStartedEvent extends TraceEventBase {
  kind: "task.started";
  /** The user's natural-language task text. */
  taskText: string;
  /** Configured target device id (informational; the real run may target others). */
  deviceId?: string;
  /** Execution options that shaped this run. */
  options?: {
    plan?: boolean;
    maxSteps?: number;
    maxTimeMs?: number;
    highRiskTools?: string[];
  };
}

export interface TaskPlanEvent extends TraceEventBase {
  kind: "task.plan";
  /** The model's goal understanding (advisory). */
  goal?: string;
  completionCriteria?: string;
  /** Ordered, capped steps the model proposed. */
  steps: Array<{ index: number; tool: string; args: Record<string, unknown>; intent?: string; highRisk?: boolean }>;
}

export interface StepStartEvent extends TraceEventBase {
  kind: "step.start";
  stepId: AgentStepId;
  /** 1-based attempt ordinal within this step. */
  attempt: number;
  /** The tool this step drives. */
  tool: string;
}

export interface StepEndEvent extends TraceEventBase {
  kind: "step.end";
  stepId: AgentStepId;
  attempt: number;
  tool: string;
  ok: boolean;
  /** Bridge (phone) task id this step's tool call mapped to, when available. */
  bridgeTaskId?: string;
  /** The error observed, if any (kept short). */
  error?: string;
  /** Classification of that error, if any. */
  errorClassified?: ClassifiedError;
}

export interface ToolCallEvent extends TraceEventBase {
  kind: "tool.call";
  stepId: AgentStepId;
  tool: string;
  /** The MCP tool parameters exactly as the model issued them. */
  params: Record<string, unknown>;
  /** 1-based attempt ordinal within this step. */
  attempt: number;
}

export interface ToolResultEvent extends TraceEventBase {
  kind: "tool.result";
  stepId: AgentStepId;
  tool: string;
  ok: boolean;
  /** The bridge (phone) task id this call mapped to, when available. */
  bridgeTaskId?: string;
  /** Raw (truncated) result text. */
  resultText?: string;
  error?: string;
  errorClassified?: ClassifiedError;
  /** true when the result data looks like a screenshot capture (path/bytes). */
  isScreenshot?: boolean;
}

export interface ScreenshotEvent extends TraceEventBase {
  kind: "screenshot";
  stepId: AgentStepId;
  tool?: string;
  bridgeTaskId?: string;
  /** On-device path (phone-side). */
  path?: string;
  sizeBytes?: number | null;
  /** Verified readable when the phone confirmed the readback. */
  verified?: boolean;
}

export interface ErrorRecordEvent extends TraceEventBase {
  kind: "error.record";
  stepId?: AgentStepId;
  /** The module the error originated in. */
  module: string;
  classified: ClassifiedError;
  /** Stack/message excerpt. */
  detail?: string;
}

export interface RetryRecordEvent extends TraceEventBase {
  kind: "retry.record";
  stepId: AgentStepId;
  tool: string;
  /** What triggered the retry observation. */
  reason: "repeat" | "failure" | "loop_detected" | "failure_circuit" | "replan";
  /** Consecutive identical attempts observed. */
  consecutive: number;
}

export interface TaskFinishedEvent extends TraceEventBase {
  kind: "task.finished";
  stopReason: string;
  verdict: "ACHIEVED" | "NOT_ACHIEVED" | "UNKNOWN";
  success: boolean;
  /** Human summary (model or fallback). */
  summary?: string;
  /** Total duration in ms. */
  durationMs?: number;
  /** Aggregate counts for quick status at a glance. */
  counts?: {
    steps: number;
    toolCalls: number;
    toolFailures: number;
    screenshots: number;
    errors: number;
    retries: number;
  };
}

export type TraceEvent =
  | TaskStartedEvent
  | TaskPlanEvent
  | StepStartEvent
  | StepEndEvent
  | ToolCallEvent
  | ToolResultEvent
  | ScreenshotEvent
  | ErrorRecordEvent
  | RetryRecordEvent
  | TaskFinishedEvent;

/** A step's attempts grouped under its stepId. */
export interface StepTrace {
  stepId: AgentStepId;
  tool: string;
  attempts: Array<{
    attempt: number;
    ts: string;
    params: Record<string, unknown>;
    ok: boolean;
    bridgeTaskId?: string;
    error?: string;
    errorClassified?: ClassifiedError;
    resultText?: string;
  }>;
  /** Screenshot events captured under this step. */
  screenshots: ScreenshotEvent[];
  /** The terminal step.end event, if the step reached one. */
  end?: StepEndEvent;
}

/** The full reconstructed view of one task. */
export interface TaskTraceView {
  taskId: AgentTaskId;
  started?: TaskStartedEvent;
  plan?: TaskPlanEvent;
  finished?: TaskFinishedEvent;
  steps: StepTrace[];
  errors: ErrorRecordEvent[];
  retries: RetryRecordEvent[];
  /** The failure location answer (module + step + code), or null when none. */
  failure?: {
    code: string;
    module: string;
    stepId: AgentStepId;
    tool: string;
    detail: string;
  } | null;
}