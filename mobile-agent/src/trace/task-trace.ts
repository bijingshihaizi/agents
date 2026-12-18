/**
 * TaskTrace (subtask 10) — the per-task execution trace.
 *
 * A TaskTrace owns one agent task (unique taskId). It records the full event
 * stream of that task (see types.ts) and, when a traceDir is supplied,
 * mirrors every event to a JSONL file (<traceDir>/<taskId>.jsonl) so a task
 * can be recovered from disk after the process is gone.
 *
 * Recording is append-only and synchronous; nothing here runs model calls,
 * touches the phone, or mutates task state. It is pure observation. Secrets
 * supplied via `redact` are masked in any free-text that is persisted.
 *
 * Recovery:
 *   - replay() rebuilds a structured TaskTraceView (steps, screenshots,
 *     errors, retries, final result) from the in-memory stream.
 *   - failure() answers "which module / which step did this task fail in".
 *   - TaskTrace.load(file) re-reads a JSONL file into a fresh trace so a
 *     historical task can be inspected/replayed offline.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { classifyError, type ClassifiedError, type ErrorModule } from "./errors.js";
import type {
  ErrorRecordEvent,
  RetryRecordEvent,
  ScreenshotEvent,
  StepEndEvent,
  StepStartEvent,
  TaskFinishedEvent,
  TaskPlanEvent,
  TaskStartedEvent,
  TaskTraceView,
  ToolCallEvent,
  ToolResultEvent,
  TraceEvent,
  StepTrace
} from "./types.js";
export interface TaskTraceOptions {
  /** Directory to write `<taskId>.jsonl` into. Omit for in-memory-only tracing. */
  traceDir?: string;
  /** Explicit task id; generated when omitted. */
  taskId?: string;
  /** Values masked in persisted free text (e.g. access tokens, API keys). */
  secrets?: readonly string[];
  /** Prefix for step ids (defaults to a fresh UUID fragment). */
  stepIdBase?: string;
}

let stepCounter = 0;

export class TaskTrace {
  readonly taskId: string;
  readonly file: string | undefined;
  private readonly eventsList: TraceEvent[] = [];
  private readonly secrets: readonly string[];
  private readonly stepIdBase: string;

  /** stepId -> running bookkeeping for the current step. */
  private readonly steps = new Map<string, StepTrace>();
  /** tool -> number of distinct stepIds seen for that tool (for retry detection). */
  private readonly toolCalls: ToolCallEvent[] = [];
  private readonly screenshotsList: ScreenshotEvent[] = [];
  private readonly errors: ErrorRecordEvent[] = [];
  private readonly retries: RetryRecordEvent[] = [];
  private started?: TaskStartedEvent;
  private planEvent?: TaskPlanEvent;
  private finished?: TaskFinishedEvent;
  private lastSignature = "";

  constructor(opts: TaskTraceOptions = {}) {
    this.taskId = opts.taskId ?? TaskTrace.newTaskId();
    this.secrets = opts.secrets ?? [];
    this.stepIdBase = opts.stepIdBase ?? randomUUID().slice(0, 8);
    if (opts.traceDir) {
      mkdirSync(opts.traceDir, { recursive: true });
      this.file = path.join(opts.traceDir, `${this.taskId}.jsonl`);
      // Start the file with a header line carrying the task identity.
      appendFileSync(this.file, JSON.stringify({ header: "task-trace", version: 1, taskId: this.taskId }) + "\n", "utf8");
    } else {
      this.file = undefined;
    }
  }

  // ---- id generation (unique per task / per step) --------------------------
  static newTaskId(): string {
    return randomUUID();
  }

  /** Mint a fresh, unique step id for this task. */
  newStepId(): string {
    stepCounter = (stepCounter + 1) % 100000;
    return `${this.stepIdBase}-${String(stepCounter).padStart(5, "0")}`;
  }

  // ---- event recording (each returns the recorded event) --------------------

  start(taskText: string, ctx: TaskStartedEvent["options"] & { deviceId?: string } = {}): TaskStartedEvent {
    const ev: TaskStartedEvent = {
      ts: new Date().toISOString(),
      kind: "task.started",
      taskId: this.taskId,
      taskText,
      ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}),
      options: ctx,
    };
    this.started = ev;
    this.record(ev);
    return ev;
  }

  plan(plan: { goal?: string; completionCriteria?: string; steps: TaskPlanEvent["steps"] }): TaskPlanEvent {
    const ev: TaskPlanEvent = {
      ts: new Date().toISOString(),
      kind: "task.plan",
      taskId: this.taskId,
      goal: plan.goal,
      completionCriteria: plan.completionCriteria,
      steps: plan.steps,
    };
    this.planEvent = ev;
    this.record(ev);
    return ev;
  }

  startStep(tool: string, attempt = 1): { stepId: string; event: StepStartEvent } {
    const stepId = this.newStepId();
    const ev: StepStartEvent = {
      ts: new Date().toISOString(),
      kind: "step.start",
      taskId: this.taskId,
      stepId,
      attempt,
      tool,
    };
    this.steps.set(stepId, { stepId, tool, attempts: [], screenshots: [] });
    this.record(ev);
    return { stepId, event: ev };
  }

  endStep(
    stepId: string,
    ok: boolean,
    extra: { attempt?: number; tool?: string; bridgeTaskId?: string; error?: string; detail?: string; module?: ErrorModule } = {},
  ): StepEndEvent {
    const step = this.steps.get(stepId);
    const error = extra.error;
    const classified: ClassifiedError | undefined = error
      ? classifyError(error, extra.module ?? (step ? undefined : "unknown"))
      : undefined;
    const ev: StepEndEvent = {
      ts: new Date().toISOString(),
      kind: "step.end",
      taskId: this.taskId,
      stepId,
      attempt: extra.attempt ?? step?.attempts.length ?? 1,
      tool: extra.tool ?? step?.tool ?? "unknown",
      ok,
      ...(extra.bridgeTaskId ? { bridgeTaskId: extra.bridgeTaskId } : {}),
      ...(error ? { error } : {}),
      ...(classified ? { errorClassified: classified } : {}),
    };
    if (step) step.end = ev;
    this.record(ev);
    return ev;
  }

  toolCall(stepId: string, tool: string, params: Record<string, unknown>, attempt = 1): ToolCallEvent {
    const ev: ToolCallEvent = {
      ts: new Date().toISOString(),
      kind: "tool.call",
      taskId: this.taskId,
      stepId,
      tool,
      params,
      attempt,
    };
    this.toolCalls.push(ev);
    const step = this.steps.get(stepId);
    if (step) step.attempts.push({ attempt, ts: ev.ts, params, ok: false });
    this.record(ev);
    return ev;
  }

  toolResult(
    stepId: string,
    tool: string,
    ok: boolean,
    extra: {
      attempt?: number;
      bridgeTaskId?: string;
      resultText?: string;
      error?: string;
      detail?: string;
      module?: ErrorModule;
      isScreenshot?: boolean;
    } = {},
  ): ToolResultEvent & { classified?: ClassifiedError } {
    const step = this.steps.get(stepId);
    const lastAttempt = step?.attempts[step.attempts.length - 1];
    if (lastAttempt) lastAttempt.ok = ok;
    if (lastAttempt && extra.bridgeTaskId) lastAttempt.bridgeTaskId = extra.bridgeTaskId;
    if (lastAttempt && extra.resultText !== undefined) lastAttempt.resultText = extra.resultText;

    const classified = extra.error ? classifyError(extra.error, extra.module) : undefined;
    const ev: ToolResultEvent = {
      ts: new Date().toISOString(),
      kind: "tool.result",
      taskId: this.taskId,
      stepId,
      tool,
      ok,
      ...(extra.bridgeTaskId ? { bridgeTaskId: extra.bridgeTaskId } : {}),
      ...(extra.resultText !== undefined ? { resultText: this.redact(extra.resultText) } : {}),
      ...(extra.error ? { error: this.redact(extra.error) } : {}),
      ...(classified ? { errorClassified: classified } : {}),
      ...(extra.isScreenshot !== undefined ? { isScreenshot: extra.isScreenshot } : {}),
    };
    this.record(ev);
    return { ...ev, classified };
  }

  screenshot(
    stepId: string,
    extra: { tool?: string; bridgeTaskId?: string; path?: string; sizeBytes?: number | null; verified?: boolean } = {},
  ): ScreenshotEvent {
    const ev: ScreenshotEvent = {
      ts: new Date().toISOString(),
      kind: "screenshot",
      taskId: this.taskId,
      stepId,
      tool: extra.tool,
      bridgeTaskId: extra.bridgeTaskId,
      path: extra.path,
      sizeBytes: extra.sizeBytes,
      verified: extra.verified,
    };
    this.screenshotsList.push(ev);
    const step = this.steps.get(stepId);
    if (step) step.screenshots.push(ev);
    this.record(ev);
    return ev;
  }

  error(module: ErrorModule | string, message: string | null, opts: { stepId?: string; detail?: string } = {}): ErrorRecordEvent {
    const classified = classifyError(message, opts.stepId ? (module as ErrorModule) : (module as ErrorModule));
    const ev: ErrorRecordEvent = {
      ts: new Date().toISOString(),
      kind: "error.record",
      taskId: this.taskId,
      ...(opts.stepId ? { stepId: opts.stepId } : {}),
      module: typeof module === "string" ? module : classified.module,
      classified,
      ...(opts.detail ? { detail: this.redact(opts.detail) } : {}),
    };
    this.errors.push(ev);
    this.record(ev);
    return ev;
  }

  retry(stepId: string, tool: string, reason: RetryRecordEvent["reason"], consecutive: number): RetryRecordEvent {
    const ev: RetryRecordEvent = {
      ts: new Date().toISOString(),
      kind: "retry.record",
      taskId: this.taskId,
      stepId,
      tool,
      reason,
      consecutive,
    };
    this.retries.push(ev);
    this.record(ev);
    return ev;
  }

  finish(
    stopReason: string,
    verdict: TaskFinishedEvent["verdict"],
    success: boolean,
    extra: { summary?: string; durationMs?: number } = {},
  ): TaskFinishedEvent {
    const ev: TaskFinishedEvent = {
      ts: new Date().toISOString(),
      kind: "task.finished",
      taskId: this.taskId,
      stopReason,
      verdict,
      success,
      ...(extra.summary ? { summary: this.redact(extra.summary) } : {}),
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      counts: {
        steps: this.steps.size,
        toolCalls: this.toolCalls.length,
        toolFailures: this.toolCalls.filter((t) => {
          const step = this.steps.get(t.stepId);
          return step ? step.attempts.some((a) => !a.ok) : false;
        }).length,
        screenshots: this.screenshotsList.length,
        errors: this.errors.length,
        retries: this.retries.length,
      },
    };
    this.finished = ev;
    this.record(ev);
    return ev;
  }

  // ---- accessors / recovery -------------------------------------------------

  /** All events in record order. */
  events(): readonly TraceEvent[] {
    return this.eventsList;
  }

  /** Screenshot events for a task. */
  screenshots(): readonly ScreenshotEvent[] {
    return this.screenshotsList;
  }

  /** The persisted JSONL path, when a traceDir was supplied. */
  filePath(): string | undefined {
    return this.file;
  }

  /** True when a JSONL mirror exists on disk. */
  hasFile(): boolean {
    return this.file !== undefined && existsSync(this.file);
  }

  /** Rebuild the structured view (steps + errors + retries + final result). */
  replay(): TaskTraceView {
    const stepList: StepTrace[] = [];
    for (const step of this.steps.values()) {
      if (step.attempts.length > 0 || step.screenshots.length > 0 || step.end) {
        stepList.push({ ...step, end: step.end });
      }
    }
    return {
      taskId: this.taskId,
      started: this.started,
      plan: this.planEvent,
      finished: this.finished,
      steps: stepList,
      errors: this.errors,
      retries: this.retries,
      failure: this.failure(),
    };
  }

  /**
   * Answer: which module and which step did this task fail in?
   *
   * Preference order for the "failing step":
   *   1. the last step.end that was NOT ok;
   *   2. the last error.record (carries module + stepId);
   *   3. a task.finished with success=false (module from stopReason).
   * Returns null when there was no observed failure.
   */
  /**
   * Answer: which module and which step did this task fail in?
   *
   * Preference:
   *   1. A tool call that failed inside a step (last non-ok step.end with a
   *      classified error) — the most specific "which module / which step".
   *   2. The task-level stopReason mapping (control-flow stops: step_limit,
   *      time_limit, loop_detected, model_error, failure_circuit, ...) so a
   *      guard stop is located to the right module even when no tool call
   *      itself failed.
   *   3. A task-level error record that is NOT the generic unknown_error
   *      guard fallback (so a real recorded error still wins).
   * Returns null when there was no observed failure.
   */
  failure(): TaskTraceView["failure"] {
    const stepByStop: Record<string, { module: ErrorModule; code: string }> = {
      model_error: { module: "model", code: "model_error" },
      time_limit: { module: "agent-control", code: "operation_timeout" },
      step_limit: { module: "agent-control", code: "operation_timeout" },
      loop_detected: { module: "agent-control", code: "operation_timeout" },
      failure_circuit: { module: "agent-control", code: "unknown_error" },
      authorization_denied: { module: "agent-control", code: "unknown_error" },
      aborted: { module: "agent-control", code: "unknown_error" },
      blocked_unconfigured: { module: "model", code: "model_error" },
    };

    // 1. Most specific: a tool call that failed inside a step.
    const failedEnd = [...this.steps.values()]
      .map((st) => st.end)
      .filter((e): e is StepEndEvent => !!e && !e.ok && !!e.errorClassified);
    const lastFailedEnd = failedEnd[failedEnd.length - 1];
    if (lastFailedEnd?.errorClassified) {
      const c = lastFailedEnd.errorClassified;
      return {
        code: c.code,
        module: c.module,
        stepId: lastFailedEnd.stepId,
        tool: lastFailedEnd.tool,
        detail: lastFailedEnd.error ?? c.detail,
      };
    }

    // 2. Control-flow stop reason maps to its owning module.
    if (this.finished && !this.finished.success) {
      const m = stepByStop[this.finished.stopReason];
      if (m) {
        return {
          code: m.code,
          module: m.module,
          stepId: "(task)",
          tool: "n/a",
          detail: "task ended " + this.finished.stopReason + " (verdict " + this.finished.verdict + ")",
        };
      }
    }

    // 3. A real task-level error record that is not the generic guard fallback.
    const meaningful = [...this.errors]
      .reverse()
      .find((e) => e.classified.code !== "unknown_error" || e.classified.detail !== "");
    if (meaningful) {
      return {
        code: meaningful.classified.code,
        module: meaningful.classified.module,
        stepId: meaningful.stepId ?? "(task)",
        tool: "n/a",
        detail: meaningful.classified.detail,
      };
    }
    return null;
  }

  // ---- persistence ----------------------------------------------------------

  private record(ev: TraceEvent): void {
    this.eventsList.push(ev);
    if (this.file) {
      appendFileSync(this.file, JSON.stringify(this.redactEvent(ev)) + "\n", "utf8");
    }
  }

  /** Mask configured secrets in any string carried by an event. */
  private redact(text: string): string {
    let out = text;
    for (const s of this.secrets) {
      if (s && s.length >= 4) out = out.split(s).join("***");
    }
    return out;
  }

  private redactEvent(ev: TraceEvent): TraceEvent {
    if (this.secrets.length === 0) return ev;
    // Deep-redact a plain value: mask every string it contains.
    const deepMask = (v: unknown): unknown => {
      if (typeof v === "string") return this.redact(v);
      if (Array.isArray(v)) return v.map(deepMask);
      if (v && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) out[k] = deepMask(val);
        return out;
      }
      return v;
    };
    return deepMask(ev) as unknown as TraceEvent;
  }

  /** Read a JSONL trace file back into a fresh, replayable trace. */
  static load(file: string, opts: { taskId?: string; secrets?: readonly string[] } = {}): TaskTrace {
    const text = readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let taskId = opts.taskId ?? "";
    const first = lines[0];
    let firstIsHeader = true;
    try {
      const hdr = JSON.parse(first);
      if (hdr && typeof hdr === "object" && "taskId" in hdr) {
        taskId = (hdr as { taskId?: string }).taskId ?? taskId;
      }
    } catch {
      firstIsHeader = false;
    }
    const trace = new TaskTrace({ taskId, secrets: opts.secrets });
    // Suppress the header re-write; replay in-memory only for loaded traces.
    const evts = lines.slice(firstIsHeader ? 1 : 0).map((l) => JSON.parse(l) as TraceEvent);
    for (const ev of evts) {
      trace.applyEvent(ev);
    }
    return trace;
  }

  /** Re-apply a single event into internal state (used by load + replay). */
  private applyEvent(ev: TraceEvent): void {
    switch (ev.kind) {
      case "task.started": this.started = ev; break;
      case "task.plan": this.planEvent = ev; break;
      case "step.start": {
        this.steps.set(ev.stepId, { stepId: ev.stepId, tool: ev.tool, attempts: [], screenshots: [] });
        break;
      }
      case "step.end": {
        const s = this.steps.get(ev.stepId);
        if (s) s.end = ev;
        break;
      }
      case "tool.call": {
        this.toolCalls.push(ev);
        const s = this.steps.get(ev.stepId);
        if (s) s.attempts.push({ attempt: ev.attempt, ts: ev.ts, params: ev.params, ok: false, bridgeTaskId: undefined, resultText: undefined });
        break;
      }
      case "tool.result": {
        const s = this.steps.get(ev.stepId);
        if (s) {
          const a = s.attempts[s.attempts.length - 1];
          if (a) {
            a.ok = ev.ok;
            if (ev.bridgeTaskId) a.bridgeTaskId = ev.bridgeTaskId;
            if (ev.resultText !== undefined) a.resultText = ev.resultText;
            if (ev.error !== undefined) a.error = ev.error;
            if (ev.errorClassified) a.errorClassified = ev.errorClassified;
          }
        }
        break;
      }
      case "screenshot": {
        this.screenshotsList.push(ev);
        const s = this.steps.get(ev.stepId);
        if (s) s.screenshots.push(ev);
        break;
      }
      case "error.record": this.errors.push(ev); break;
      case "retry.record": this.retries.push(ev); break;
      case "task.finished": this.finished = ev; break;
    }
  }
}