/**
 * Execution control module (subtask 07 — Agent task-planning & execution engine).
 *
 * Wraps the Pi Core Agent loop with the execution controls the subtask book
 * requires, without hardcoding any phone recipe:
 *   - task_understand / task_decompose  (optional, via TaskPlanner — real model)
 *   - 逐步调用 MCP + 读取执行结果          (the Pi Core Agent tool loop, unchanged)
 *   - 最大执行步骤 / 最大执行时间           (step cap + wall-clock deadline)
 *   - 不能无限循环 / 失败后不盲目重复        (identical-call loop guard)
 *   - 失败重试 + 熔断                       (consecutive-failure breaker)
 *   - 高风险操作暂停并请求授权                (beforeToolCall gate + authorize cb)
 *   - 任务结果总结                            (real model summary + verdict, honest fallback)
 *
 * Guards are enforced through Pi Core's verified hooks:
 *   beforeToolCall -> { block, reason, terminate }  (gates / stops a single call)
 *   finishTurn      -> { action: "end" }            (stops the run between turns)
 *   agent.abort()   -> cleanly ends an in-flight run (deadline backstop)
 *
 * Honesty: `success` is a conservative model VERDICT (ACHIEVED / NOT_ACHIEVED /
 * UNKNOWN) — a real model judgment from the execution evidence, never a
 * fabrication. Limits, errors and denials are never a success. Tool success
 * (a device-level ok) is distinct from the business verdict (总体任务书 §5).
 *
 * Tool execution is sequential (a single phone is single-threaded), which
 * makes the step cap deterministic: it bounds TOTAL tool-call attempts.
 */
import {
  Agent,
  type AgentEvent,
  type AgentTurnContext,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "./model.js";
import type { McpPhoneTools } from "./mcp-tools.js";
import { buildAgentSystemPrompt, type BuildSystemPromptOptions } from "./system-prompt.js";
import { TaskPlanner, assistantText, type TaskPlan, type TaskUnderstanding } from "./planner.js";
import type { MemoryStore } from "../memory/store.js";
import type { SkillStore } from "../skills/store.js";
import { memoryContextForTask, recordSessionMemory } from "./memory-integration.js";
import { randomUUID } from "node:crypto";
import { TaskTrace } from "../trace/index.js";
import type { Logger } from "../logger/index.js";
import {
  AuthorizationService,
  assessCallRisk,
  canonicalArgs,
  type SecurityOptions,
  type AuditRecorder,
} from "../security/index.js";
import type { RiskFinding } from "../security/index.js";

export type TaskStopReason =
  | "completed"
  | "step_limit"
  | "time_limit"
  | "loop_detected"
  | "failure_circuit"
  | "authorization_denied"
  | "model_error"
  | "blocked_unconfigured"
  | "aborted";

/** Conservative task-achieved verdict. */
export type TaskVerdict = "ACHIEVED" | "NOT_ACHIEVED" | "UNKNOWN";

export interface ExecutedStep {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: string;
  index: number;
}

export interface TaskExecutionResult {
  taskText: string;
  understanding?: TaskUnderstanding;
  plan?: TaskPlan;
  /** The real, ordered phone-tool calls actually attempted (honest record). */
  steps: ExecutedStep[];
  /** Final assistant text for the run ("" when the run stopped before a final answer). */
  reply: string;
  stopReason: TaskStopReason;
  /** Conservative, model-judged verdict (see TaskVerdict); never a fabrication. */
  verdict: TaskVerdict;
  /** True only when the run completed AND the model judged the goal ACHIEVED. */
  success: boolean;
  /** 任务结果总结 — model-generated when available, else a deterministic fallback. */
  summary: string;
  summarySource: "model" | "fallback";
  durationMs: number;
  /** Skill ids actually injected into this run's prompt (subtask 09). */
  injectedSkills?: string[];
  error?: string;
  /**
   * Unique task id for this run (subtask 10). Present when a trace was
   * recorded (injected or auto-created). Lets a full run be reconstructed
   * from the trace file alone.
   */
  taskId?: string;
  /** The persisted JSONL trace file, when tracing is enabled. */
  traceFile?: string;
  /** Which module + step a failure was located in (null/absent when none observed). */
  failure?: { code: string; module: string; stepId: string; tool: string; detail: string } | null;
}

export interface TaskExecutionOptions {
  /** Run task_understand + task_decompose first (real model). */
  plan?: boolean;
  /** Maximum total tool-call attempts before the run is capped (default 12). */
  maxSteps?: number;
  /** Maximum wall-clock time for the whole run in ms (default 10 min). */
  maxTimeMs?: number;
  /** Max consecutive identical (tool,args) attempts before the loop guard stops. */
  repeatLimit?: number;
  /** Max consecutive tool failures before the breaker stops. */
  failureBreakerLimit?: number;
  /** Extra tool names to treat as high-risk (unioned with the plan's flags). */
  highRiskTools?: string[];
  /** When provided, a high-risk call is PAUSED here for authorization; false denies. */
  authorize?: (tool: string, args: Record<string, unknown>) => Promise<boolean>;
  /**
   * Subtask 11 security context. When set, content-based high-risk calls are
   * additionally detected, every approval is scoped to this task + the exact
   * operation, and authorization/decision events are written to the audit log.
   * Omitted => the engine behaves exactly as of subtask 07.
   */
  security?: SecurityOptions;
}

export interface TaskEngineOptions {
  model: ModelRuntime;
  mcpTools: McpPhoneTools;
  planner?: TaskPlanner;
  systemPromptOptions?: BuildSystemPromptOptions;
  logger?: Logger;
  /** Optional long-term memory store (subtask 08). */
  memoryStore?: MemoryStore;
  /** Categories searched when building the memory context block (default: all). */
  memoryCategories?: import("../memory/types.js").MemoryCategory[];
  /** Max memories injected into the prompt (default 8). */
  memoryLimit?: number;
  /** Optional Skills store (subtask 09). When set, a bounded, relevance-ranked, advisory skill block is injected into the prompt; execution still flows through the MCP tools and the authorization gate. */
  skillStore?: SkillStore;
  /** Max skills injected into the prompt (default 3). */
  skillLimit?: number;
  /**
   * Pre-built task trace to record into (subtask 10). When omitted, one is
   * auto-created per execute() call if `traceDir` is set. Without either, the
   * engine behaves byte-for-byte as before subtask 10.
   */
  trace?: TaskTrace;
  /** Directory to persist one JSONL trace file per task (subtask 10). */
  traceDir?: string;
  /** Values masked in persisted trace free-text (tokens, API keys). */
  traceSecrets?: readonly string[];
}

export class TaskEngine {
  private readonly model: ModelRuntime;
  private readonly mcp: McpPhoneTools;
  private readonly planner: TaskPlanner | undefined;
  private readonly systemPromptOptions: BuildSystemPromptOptions;
  private readonly logger: Logger | undefined;
  private readonly memoryStore: MemoryStore | undefined;
  private readonly memoryCategories: import("../memory/types.js").MemoryCategory[] | undefined;
  private readonly memoryLimit: number | undefined;
  private readonly skillStore: SkillStore | undefined;
  private readonly skillLimit: number | undefined;
  private readonly trace: TaskTrace | undefined;
  private readonly traceDir: string | undefined;
  private readonly traceSecrets: readonly string[] | undefined;

  constructor(opts: TaskEngineOptions) {
    this.model = opts.model;
    this.mcp = opts.mcpTools;
    this.planner = opts.planner;
    this.systemPromptOptions = opts.systemPromptOptions ?? {};
    this.logger = opts.logger;
    this.memoryStore = opts.memoryStore;
    this.memoryCategories = opts.memoryCategories;
    this.memoryLimit = opts.memoryLimit;
    this.skillStore = opts.skillStore;
    this.skillLimit = opts.skillLimit;
    this.trace = opts.trace;
    this.traceDir = opts.traceDir;
    this.traceSecrets = opts.traceSecrets;
  }

  /** Run one task end to end with the execution controls. */
  async execute(taskText: string, opts: TaskExecutionOptions = {}): Promise<TaskExecutionResult> {
    const started = Date.now();
    const maxSteps = opts.maxSteps ?? 12;
    const maxTimeMs = opts.maxTimeMs ?? 10 * 60 * 1000;
    const repeatLimit = opts.repeatLimit ?? 3;
    const failureBreaker = opts.failureBreakerLimit ?? 3;
    const deadline = started + maxTimeMs;

    // Subtask 10: one trace per task (injected, or auto-created when traceDir set).
    const trace: TaskTrace | undefined =
      this.trace ??
      (this.traceDir
        ? new TaskTrace({ traceDir: this.traceDir, secrets: this.traceSecrets ?? [] })
        : undefined);

    // 1. Optional planning (task_understand + task_decompose) — real model.
    let understanding: TaskUnderstanding | undefined;
    let plan: TaskPlan | undefined;
    if (opts.plan) {
      if (!this.planner) {
        trace?.start(taskText, { plan: true, maxSteps, maxTimeMs });
        trace?.finish("blocked_unconfigured", "UNKNOWN", false, { summary: "planning requested but no planner was configured" });
        return this.blockedResult(taskText, started, "planning requested but no planner was configured");
      }
      plan = await this.planner.plan(taskText);
      understanding = plan.understanding;
      this.logger?.info("task planned", { steps: plan.steps.length, goal: understanding.goal });
    }
    trace?.start(taskText, { plan: opts.plan, maxSteps, maxTimeMs, highRiskTools: opts.highRiskTools });
    if (trace && plan) {
      trace.plan({
        goal: understanding?.goal,
        completionCriteria: understanding?.completionCriteria,
        steps: plan.steps.map((st) => ({
          index: st.index,
          tool: st.tool,
          args: st.args,
          intent: st.intent,
          highRisk: st.highRisk,
        })),
      });
    }

    // Honesty gate: no model config => no run, no fabricated result.
    if (!(await this.model.configured())) {
      trace?.finish("blocked_unconfigured", "UNKNOWN", false, {
        summary: "model provider has no API key configured; the task was not executed and no result was fabricated",
      });
      return this.blockedResult(
        taskText,
        started,
        "model provider has no API key configured; the task was not executed and no result was fabricated",
      );
    }

    const tools = await this.mcp.tools();
    const highRisk = this.collectHighRiskSet(plan, opts.highRiskTools);

    // Run-local control state (closed over by the hooks and the subscriber).
    const run = {
      executed: 0,
      consecutiveFailures: 0,
      lastSig: "",
      sameCount: 0,
      authorized: new Set<string>(),
      securityAuthorized: new Set<string>(),
      stopReason: "completed" as TaskStopReason,
      modelError: "",
      steps: [] as ExecutedStep[],
    };
    // Subtask 11: resolved per-run security context (undefined when not configured).
    const sec:
      | {
          taskId: string;
          authorization: AuthorizationService;
          audit?: AuditRecorder;
          classifier: (tool: string, args: Record<string, unknown>, ctx: { taskText?: string }) => RiskFinding;
          highRiskTools?: string[];
        }
      | undefined = opts.security
      ? {
          taskId: opts.security.taskId ?? trace?.taskId ?? randomUUID(),
          authorization: opts.security.authorization ?? new AuthorizationService(),
          audit: opts.security.audit,
          classifier: opts.security.classifier ?? assessCallRisk,
          highRiskTools: opts.security.highRiskTools,
        }
      : undefined;
    const sig = (tool: string, args: Record<string, unknown>) =>
      tool + "|" + JSON.stringify(sortObject(args ?? {}));

    // beforeToolCall: the proactive gate (step cap / loop guard / breaker / auth).
    const beforeToolCall = async (ctx: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> => {
      const call = ctx.toolCall;
      const name = call.name;
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const s = sig(name, args);

      if (run.executed >= maxSteps) {
        run.stopReason = "step_limit";
        return {
          block: true,
          terminate: true,
          reason: `step cap reached: ${maxSteps} tool calls attempted; stop and summarize the outcome.`,
        };
      }
      run.sameCount = s === run.lastSig ? run.sameCount + 1 : 1;
      run.lastSig = s;
      if (run.sameCount > repeatLimit) {
        run.stopReason = "loop_detected";
        return {
          block: true,
          terminate: true,
          reason: `the call ${name} ${JSON.stringify(args)} repeated ${run.sameCount}x in a row; stopping to avoid an infinite loop.`,
        };
      }
      if (run.consecutiveFailures >= failureBreaker) {
        run.stopReason = "failure_circuit";
        return {
          block: true,
          terminate: true,
          reason: `${run.consecutiveFailures} consecutive tool failures; stopping to avoid hammering the device.`,
        };
      }
      // Subtask 07 name-set gate. Only active when a Subtask 11 security
      // context is NOT configured: the security gate supersedes it with
      // operation-scoped gating (subtask book: an approval must bind a specific
      // task + operation, not every later operation of the same tool name).
      if (!sec && opts.authorize && highRisk.has(name) && !run.authorized.has(name)) {
        this.logger?.warn("high-risk tool requires authorization", { tool: name, args });
        const ok = await opts.authorize(name, args);
        if (!ok) {
          run.stopReason = "authorization_denied";
          return {
            block: true,
            terminate: true,
            reason: `authorization was denied for high-risk tool "${name}"; the task is paused. Do not retry it.`,
          };
        }
        run.authorized.add(name);
      }
      // Subtask 11: content-based high-risk detection + scoped authorization +
      // audit, layered on top of the name-set gate above. Only flags calls the
      // name-set did not already clear; binds approval to THIS task + the exact
      // args (never a blanket grant).
      const opKey = name + "|" + s;
      if (sec && !run.securityAuthorized.has(opKey)) {
        const finding = sec.classifier(name, args, { taskText });
        const extraHighRisk = sec.highRiskTools?.includes(name) ?? false;
        if (highRisk.has(name) || finding.risk || extraHighRisk) {
          const opRef = { taskId: sec.taskId, tool: name, argsSig: canonicalArgs(args) };
          const req = sec.authorization.request(opRef, {
            categories: finding.categories,
            reasons: finding.reasons,
          });
          sec.audit?.record("auth.request", {
            taskId: sec.taskId,
            tool: name,
            args,
            approvalRef: req.requestId,
            detail: { riskCategories: finding.categories },
          });
          this.logger?.warn("high-risk tool requires authorization", {
            tool: name,
            task: sec.taskId,
            risk: finding.categories,
          });
          const approved = opts.authorize ? await opts.authorize(name, args) : sec.authorization.isAuthorized(opRef);
          sec.authorization.decide(req.requestId, approved);
          sec.audit?.record("auth.decision", {
            taskId: sec.taskId,
            tool: name,
            args,
            approvalRef: req.requestId,
            detail: { approved },
          });
          if (!approved) {
            run.stopReason = "authorization_denied";
            return {
              block: true,
              terminate: true,
              reason:
                `authorization was denied for high-risk tool "${name}"` +
                (finding.categories.length > 0 ? ` (risk: ${finding.categories.join(", ")})` : "") +
                "; the task is paused. Do not retry it.",
            };
          }
          run.securityAuthorized.add(opKey);
        }
      }
      return undefined;
    };

    // finishTurn: the reactive backstop between turns.
    const finishTurn = (_ctx: AgentTurnContext): { action: "end" } | undefined => {
      if (run.stopReason !== "completed") return { action: "end" };
      if (run.executed >= maxSteps) {
        run.stopReason = "step_limit";
        return { action: "end" };
      }
      if (run.consecutiveFailures >= failureBreaker) {
        run.stopReason = "failure_circuit";
        return { action: "end" };
      }
      if (Date.now() > deadline) {
        run.stopReason = "time_limit";
        return { action: "end" };
      }
      return undefined; // natural scheduling: keep going if there are pending tool results
    };

    // Subtask 08: task-relevant memories (bounded, relevance-ranked) are
    // injected into the prompt; without a memoryStore this is "" and the
    // prompt is byte-identical to the subtask-07 version.
    const memoryBlock = this.memoryStore
      ? memoryContextForTask(this.memoryStore, taskText, understanding?.goal, {
          categories: this.memoryCategories,
          limit: this.memoryLimit,
        })
      : "";

    // Subtask 09: task-relevant skills (bounded, relevance-ranked, advisory).
    // Empty catalog / no relevance => "" => prompt is byte-identical to the
    // subtask-08 version (no context pollution).
    let skillBlock = "";
    const injectedSkills: string[] = [];
    if (this.skillStore) {
      skillBlock = this.skillStore.renderSkillBlockForTask({ text: taskText, limit: this.skillLimit });
      const scored = this.skillStore
        .retrievalForTask({ text: taskText, limit: this.skillLimit })
        .filter((x) => x.score > 0);
      injectedSkills.push(...scored.map((x) => x.skill.id));
    }

    const systemPrompt = [
      buildAgentSystemPrompt({ ...this.systemPromptOptions, maxStepsHint: maxSteps }),
      plan ? this.planner!.planForModel(plan) : "",
      memoryBlock,
      skillBlock,
      directivesBlock(maxSteps),
    ]
      .filter(Boolean)
      .join("\n\n");

    const agent = new Agent({
      initialState: { model: this.model.model, systemPrompt, tools: [] },
      streamFn: this.model.streamFn,
      getApiKey: this.model.getApiKey,
      beforeToolCall,
      finishTurn,
      toolExecution: "sequential",
    });
    agent.state.tools = tools;

    // Deadline backstop: cleanly abort an in-flight (long) run once the budget
    // is exhausted. abort() resolves the run; it does not kill anything.
    const timer = setTimeout(() => {
      if (run.stopReason === "completed") run.stopReason = "time_limit";
      agent.abort();
    }, maxTimeMs);

    // Record real executions + honest failures as the run flows.
    const startedArgs = new Map<string, Record<string, unknown>>();
    // Subtask 10: record real executions + honest failures into the trace as
    // the run flows. The trace is pure observation — it does not influence the
    // guards, the model, or the phone.
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      if (event.type === "tool_execution_start") {
        startedArgs.set(event.toolCallId, (event.args ?? {}) as Record<string, unknown>);
      }
      if (event.type === "tool_execution_end") {
        run.executed += 1;
        const isError = event.isError === true;
        run.consecutiveFailures = isError ? run.consecutiveFailures + 1 : 0;
        const resultText = extractToolText(event.result);
        const args = startedArgs.get(event.toolCallId) ?? {};
        run.steps.push({
          tool: event.toolName,
          args,
          ok: !isError,
          result: resultText,
          index: run.executed,
        });
        if (trace) {
          // One trace step per tool call (unique stepId per attempt).
          const { stepId } = trace.startStep(event.toolName, run.executed);
          trace.toolCall(stepId, event.toolName, args, run.executed);
          const errText = isError ? resultText || "tool returned an error" : undefined;
          const res = trace.toolResult(stepId, event.toolName, !isError, {
            attempt: run.executed,
            bridgeTaskId: bridgeTaskIdFromText(resultText),
            resultText: truncate(resultText, 2000),
            error: errText,
            isScreenshot: /phone_get_screen/i.test(event.toolName),
          });
          // 关键截图: link the capture to this task + step (phone-side path/bytes).
          const shot = screenshotFromResult(resultText);
          if (shot) {
            trace.screenshot(stepId, { tool: event.toolName, bridgeTaskId: res.bridgeTaskId, ...shot });
          }
          // Retry / repeat observation within the same run.
          const sigNow = sig(event.toolName, args);
          if (sigNow === run.lastSig && run.sameCount > 1) {
            trace.retry(stepId, event.toolName, "repeat", run.sameCount);
          }
          // Close the step so a failure can be located to this module + step.
          trace.endStep(stepId, !isError, {
            attempt: run.executed,
            tool: event.toolName,
            bridgeTaskId: res.bridgeTaskId,
            error: errText,
          });
        }
      }
    });

    let promptError: unknown;
    try {
      await agent.prompt(taskText);
    } catch (e) {
      promptError = e;
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }

    const msgs = agent.state.messages;
    const reply = lastAssistantText(msgs);
    const finalAsst = [...msgs].reverse().find((m) => m.role === "assistant") as
      | AssistantMessage
      | undefined;
    if (promptError && !run.modelError) {
      run.modelError = promptError instanceof Error ? promptError.message : String(promptError);
    }
    // A provider/abort error that a guard did not already attribute.
    if ((finalAsst?.stopReason === "error" || finalAsst?.stopReason === "aborted") && run.stopReason === "completed") {
      run.stopReason = "model_error";
      run.modelError = finalAsst.errorMessage ?? `model stopped: ${finalAsst.stopReason}`;
    }

    // 9. 任务结果总结 — a real model summary + conservative verdict when the
    // provider is configured; otherwise a deterministic honest fallback.
    const { text, source, verdict } = await this.summarize(
      taskText,
      understanding,
      run.steps,
      reply,
      run.stopReason,
    );
    const success = run.stopReason === "completed" && verdict === "ACHIEVED";

    // Subtask 10: record a task-level error (model/guard) into the trace before
    // closing it, so the trace answers which module failed even when no tool call failed.
    if (trace && !success) {
      const guardMsg = guardErrorMessage(run.stopReason, run.modelError);
      if (guardMsg) {
        trace.error(guardModule(run.stopReason), guardMsg, { detail: String(run.stopReason) });
      }
    }
    // Subtask 10: close the trace (final result) and expose the failure location.
    if (trace) {
      trace.finish(run.stopReason, verdict, success, {
        summary: text,
        durationMs: Date.now() - started,
      });
    }

    const result: TaskExecutionResult = {
      taskText,
      understanding,
      plan,
      steps: run.steps,
      reply,
      stopReason: run.stopReason,
      verdict,
      success,
      summary: text,
      summarySource: source,
      durationMs: Date.now() - started,
      ...(injectedSkills.length > 0 ? { injectedSkills } : {}),
      error: run.modelError || undefined,
      ...(trace ? { taskId: trace.taskId, traceFile: trace.filePath() ?? undefined } : {}),
      ...(trace ? { failure: trace.failure() } : {}),
    };

    // Subtask 08: persist a session-category memory of this task outcome.
    // success => verified; anything else => inferred (an unverified model
    // inference must never become high-confidence memory).
    if (this.memoryStore && run.stopReason !== "blocked_unconfigured") {
      try {
        recordSessionMemory(this.memoryStore, result);
      } catch (e) {
        this.logger?.warn("session memory write failed; task result is unaffected", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Subtask 09: record the skill execution process (work item 6) for the
    // skills actually injected. The observed outcome is recorded honestly — a
    // skill's success is never assumed; it is tied to the real task result.
    if (this.skillStore && injectedSkills.length > 0) {
      for (const id of injectedSkills) {
        const sk = this.skillStore.getById(id);
        if (!sk) continue;
        this.skillStore.recordExecution({
          skillId: sk.id,
          task: taskText,
          status: sk.status,
          taskSuccess: result.success,
          stopReason: result.stopReason,
        });
      }
    }

    return result;
  }

  /**
   * 任务结果总结. Subtask 12 hardening: the execution loop is instructed to open its
   * final reply with a VERDICT line, so when that line is present we REUSE the in-loop
   * answer (zero extra model calls). Only when it is absent do we spend one extra,
   * paced model call; without a configured model we fall back to a deterministic
   * honest summary. The verdict is always a model judgment — never fabricated.
   */
  private async summarize(
    taskText: string,
    understanding: TaskUnderstanding | undefined,
    steps: ExecutedStep[],
    reply: string,
    stopReason: TaskStopReason,
  ): Promise<{ text: string; source: "model" | "fallback"; verdict: TaskVerdict }> {
    // Reuse the in-loop final reply when it already carries a VERDICT line.
    const inLoopVerdict = parseVerdict(reply);
    if (reply.trim() !== "" && inLoopVerdict !== "UNKNOWN") {
      return { text: reply.trim(), source: "model", verdict: inLoopVerdict };
    }
    if (await this.model.configured()) {
      await this.model.paceBefore?.();
      try {
        const transcript = steps
          .map(
            (s) =>
              `${s.index}. ${s.tool} ${JSON.stringify(s.args)} -> ${s.ok ? "ok" : "FAILED"}` +
              (s.result ? " | " + s.result.split("\n")[0] : ""),
          )
          .join("\n");
        const msg = await this.model.models.completeSimple(this.model.model, {
          systemPrompt:
            "You summarize the outcome of a phone task. First output exactly one line in the form " +
            "'VERDICT: ACHIEVED' or 'VERDICT: NOT_ACHIEVED' or 'VERDICT: UNKNOWN' — mark ACHIEVED only " +
            "when the executed steps and their results demonstrate the goal was actually reached; " +
            "UNKNOWN when there is not enough evidence. Then add one short plain paragraph: what was " +
            "done, what was observed, and any open issues. Do not call any tool.",
          messages: [
            {
              role: "user",
              content:
                `Task: ${taskText}\nGoal: ${understanding?.goal ?? taskText}\n` +
                `Final stop reason: ${stopReason}\nExecuted steps:\n${transcript || "(none)"}\n` +
                `Model's final reply:\n${reply || "(none)"}`,
              timestamp: Date.now(),
            },
          ],
        });
        const raw = assistantText(msg).trim();
        if (raw) {
          const verdict = parseVerdict(raw);
          return { text: raw, source: "model", verdict };
        }
      } catch (e) {
        this.logger?.warn("summary model call failed; using deterministic fallback", { error: String(e) });
      }
    }
    // Deterministic, honest fallback (never claims a success it did not observe).
    const lines = [
      `任务「${taskText}」执行结果（${stopReason}）：`,
      ...steps.map((s) => `  ${s.index}. ${s.tool} ${JSON.stringify(s.args)} -> ${s.ok ? "成功" : "失败"}`),
      reply ? `  模型结论：${reply.split("\n")[0]}` : "  （无模型最终文本）",
      "  判定：UNKNOWN（未做达成度判定）",
    ];
    return { text: lines.join("\n"), source: "fallback", verdict: "UNKNOWN" };
  }

  /** Compute the high-risk tool set: plan flags unioned with explicit options. */
  private collectHighRiskSet(plan: TaskPlan | undefined, explicit: string[] | undefined): Set<string> {
    const set = new Set<string>(explicit ?? []);
    for (const step of plan?.steps ?? []) if (step.highRisk) set.add(step.tool);
    return set;
  }

  private blockedResult(taskText: string, started: number, reason: string): TaskExecutionResult {
    return {
      taskText,
      steps: [],
      reply: "",
      stopReason: "blocked_unconfigured",
      verdict: "UNKNOWN",
      success: false,
      summary: `未执行：${reason}`,
      summarySource: "fallback",
      durationMs: Date.now() - started,
      error: reason,
    };
  }

  async close(): Promise<void> {
    await this.mcp.close();
  }
}

// ---- helpers ----------------------------------------------------------------

/** Parse a conservative verdict from the summary's first line; default UNKNOWN. */
export function parseVerdict(text: string): TaskVerdict {
  const first = (text ?? "").split("\n")[0] ?? "";
  const m = first.match(/VERDICT:\s*(ACHIEVED|NOT_ACHIEVED|UNKNOWN)/i);
  if (!m) return "UNKNOWN";
  const v = m[1].toUpperCase();
  return v === "ACHIEVED" ? "ACHIEVED" : v === "NOT_ACHIEVED" ? "NOT_ACHIEVED" : "UNKNOWN";
}

function directivesBlock(maxSteps: number): string {
  return (
    "\n\nExecution controls for THIS task:\n" +
    `- At most ${maxSteps} tool calls in total.\n` +
    "- Verify the business outcome (re-check the screen/UI) before concluding the goal is reached.\n" +
    "- Stop calling tools as soon as the goal is reached.\n" +
    "- If a step fails, try a different approach rather than repeating the same failed call.\n" +
    "- Finish with a short plain-language summary: open it with exactly one line 'VERDICT: ACHIEVED' / 'VERDICT: NOT_ACHIEVED' / 'VERDICT: UNKNOWN' (ACHIEVED only if the executed steps and their results demonstrate the goal was reached), then a short paragraph: what you did, what you observed, and any open issues."
  );
}

function sortObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}

function lastAssistantText(messages: Array<{ role: string; content?: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const text = assistantText(m as { content?: Array<{ type: string; text?: string }> });
    if (text) return text;
  }
  return "";
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== "object") return String(result);
  const r = result as { content?: Array<{ type: string; text?: string }> };
  return (r.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

// Map a stop reason to the module that should own a task-level error record.
function guardModule(stopReason: TaskStopReason): "model" | "agent-control" | "phone-action" {
  switch (stopReason) {
    case "model_error":
    case "blocked_unconfigured":
      return "model";
    case "failure_circuit":
      return "phone-action";
    case "step_limit":
    case "time_limit":
    case "loop_detected":
    case "authorization_denied":
    case "aborted":
    default:
      return "agent-control";
  }
}

// A human-readable message for a task-level guard/model stop, or undefined.
function guardErrorMessage(stopReason: TaskStopReason, modelError: string): string | undefined {
  switch (stopReason) {
    case "model_error":
      return modelError || "model call failed";
    case "blocked_unconfigured":
      return "model provider not configured; task not executed";
    case "step_limit":
      return "step cap reached before the task completed";
    case "time_limit":
      return "wall-clock deadline exceeded";
    case "loop_detected":
      return "identical tool call repeated (loop detected)";
    case "failure_circuit":
      return "consecutive tool failures tripped the breaker";
    case "authorization_denied":
      return "high-risk tool authorization was denied";
    case "aborted":
      return "run was aborted";
    case "completed":
    default:
      return undefined;
  }
}

// ---- subtask 10 trace helpers (pure parsing; no side effects) ---------------

/** Extract the bridge (phone) taskId from an MCP tool result's JSON text. */
function bridgeTaskIdFromText(resultText: string): string | undefined {
  const t = (resultText ?? "").match(/"taskId"\s*:\s*"([0-9a-f-]{36})"/i);
  return t ? t[1] : undefined;
}

/** Bound a free-text field so one trace line cannot bloat the trace file. */
function truncate(text: string, max: number): string {
  const t = text ?? "";
  return t.length > max ? t.slice(0, max) + "..." : t;
}

/**
 * Pull screenshot evidence (path / size / verified) out of a
 * phone_get_screen result text so the trace can link key screenshots to a
 * specific task + step (subtask book: 关键截图关联到任务和步骤).
 */
function screenshotFromResult(resultText: string):
  | { path?: string; sizeBytes?: number | null; verified?: boolean }
  | undefined {
  let data: unknown;
  try {
    data = JSON.parse(resultText ?? "");
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object") return undefined;
  const rec = data as Record<string, unknown>;
  const ok = rec.ok === true;
  const d = (rec.data ?? {}) as Record<string, unknown>;
  const p = d.path;
  if (!ok || (typeof p !== "string" && !("sizeBytes" in d))) return undefined;
  return {
    path: typeof p === "string" ? p : undefined,
    sizeBytes: typeof d.sizeBytes === "number" ? d.sizeBytes : null,
    verified: typeof d.verified === "boolean" ? d.verified : undefined,
  };
}
