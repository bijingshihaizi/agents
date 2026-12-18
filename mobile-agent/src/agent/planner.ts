/**
 * Task planning module (subtask 07 — Agent task-planning & execution engine).
 *
 * Delivers the two planning artifacts the subtask book asks for:
 *   1. task_understand — a structured understanding of the user's task;
 *   2. task_decompose  — an ordered, capped, verifiable step plan.
 *
 * Both are produced by the ACTUAL configured model via pi-ai's non-streaming
 * `completeSimple` (a verified pi-ai API), so nothing here is a fabricated
 * plan. The returned plan is ADVISORY: the Pi Core execution loop still
 * decides each next action from real tool results (subtask book: "必须根据
 * 真实执行结果决定下一步"). The plan is injected into the system prompt so
 * the model aims at a tight, verifiable sequence, but it is never hardcoded
 * into the prompt as a fixed phone-operation recipe (总体任务书 §6).
 *
 * JSON output is requested in-prompt and parsed with a tolerant parser (no
 * provider-specific structured-output dependency), which keeps the planner
 * portable across the built-in catalog and the custom Agnes gateway.
 */
import type { ModelRuntime } from "./model.js";
import type { Logger } from "../logger/index.js";

/** Static, version-safe risk classification for the ten phone tools. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "phone_get_screen",
  "phone_get_ui_tree",
  "phone_get_app_state",
  "phone_wait",
]);
export const SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  "phone_click",
  "phone_long_press",
  "phone_swipe",
  "phone_input",
  "phone_launch_app",
  "phone_back",
]);

export interface TaskUnderstanding {
  goal: string;
  acceptance: string[];
  approach: string;
  completionCriteria: string;
  highRiskExpected: string[];
}

export interface TaskPlanStep {
  index: number;
  tool: string;
  args: Record<string, unknown>;
  intent: string;
  expectedOutcome: string;
  onFailure: string;
  highRisk: boolean;
}

export interface TaskPlan {
  taskText: string;
  understanding: TaskUnderstanding;
  steps: TaskPlanStep[];
}

export interface TaskPlannerOptions {
  model: ModelRuntime;
  /** Known tool names the plan may reference (anything else is dropped). */
  toolNames: readonly string[];
  /** Advisory cap on plan steps (also the execution budget the engine enforces). */
  maxSteps?: number;
  logger?: Logger;
}

const UNDERSTAND_SYSTEM =
  "You are a phone-operation planner. Given a natural-language task that will be " +
  "carried out on one Android phone through phone_* MCP tools, produce a concise " +
  "structured understanding. Respond with a single JSON object ONLY (no markdown, " +
  "no commentary).";

const PLAN_SYSTEM =
  "You are a phone-operation planner. Decompose a task into a tight, verifiable " +
  "sequence of phone_* tool calls. Prefer the fewest steps that reach the goal. " +
  "Only use tool names from the provided list. Respond with a single JSON object " +
  "ONLY (no markdown, no commentary).";

export class TaskPlanner {
  private readonly model: ModelRuntime;
  private readonly toolNames: readonly string[];
  private readonly maxSteps: number;
  private readonly logger: Logger | undefined;

  constructor(opts: TaskPlannerOptions) {
    this.model = opts.model;
    this.toolNames = [...opts.toolNames];
    this.maxSteps = opts.maxSteps ?? 12;
    this.logger = opts.logger;
  }

  /** 1. Task understanding — a real model call, never a canned answer. */
  async understand(task: string): Promise<TaskUnderstanding> {
    const raw = await this.complete(
      UNDERSTAND_SYSTEM,
      `Task: ${task}\nKnown phone tools: ${this.toolNames.join(", ")}\n\nReturn JSON with keys: ` +
        'goal (string), acceptance (string[]), approach (string), completionCriteria (string), highRiskExpected (string[] of tool names that may need authorization).',
    );
    const obj = parseJsonObject(raw);
    return {
      goal: str(obj.goal, task),
      acceptance: strings(obj.acceptance),
      approach: str(obj.approach, ""),
      completionCriteria: str(obj.completionCriteria, ""),
      highRiskExpected: strings(obj.highRiskExpected),
    };
  }

  /** 2. Task decomposition — understanding + a capped, ordered step plan. */
  async plan(task: string): Promise<TaskPlan> {
    const understanding = await this.understand(task);
    const raw = await this.complete(
      PLAN_SYSTEM,
      `Task: ${task}\nKnown phone tools: ${this.toolNames.join(", ")}\n` +
        `Maximum steps: ${this.maxSteps}\nExpected high-risk steps: ${understanding.highRiskExpected.join(", ") || "(none)"}\n\n` +
        "Return JSON with key 'steps': an array of { tool, args (object), intent, expectedOutcome, onFailure, highRisk (bool) }. " +
        "Each step must use a tool from the known list. Order steps so each outcome is verifiable before the next.",
    );
    const obj = parseJsonObject(raw);
    const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
    const steps: TaskPlanStep[] = [];
    for (const [i, s] of rawSteps.entries()) {
      if (steps.length >= this.maxSteps) {
        this.logger?.warn("plan step beyond maxSteps dropped", { index: i, maxSteps: this.maxSteps });
        break;
      }
      const rec = (s ?? {}) as Record<string, unknown>;
      const tool = typeof rec.tool === "string" ? rec.tool.trim() : "";
      if (!tool || !this.toolNames.includes(tool)) {
        this.logger?.warn("plan step uses unknown tool; dropped", { index: i, tool });
        continue;
      }
      const args = (rec.args && typeof rec.args === "object" ? rec.args : {}) as Record<string, unknown>;
      steps.push({
        index: steps.length + 1,
        tool,
        args,
        intent: str(rec.intent, ""),
        expectedOutcome: str(rec.expectedOutcome, ""),
        onFailure: str(rec.onFailure, ""),
        // High-risk signal: model flag OR a side-effect tool in the expected list.
        highRisk: Boolean(rec.highRisk) || understanding.highRiskExpected.includes(tool),
      });
    }
    return { taskText: task, understanding, steps };
  }

  /**
   * Render the plan as a system-prompt fragment for the execution model. This is
   * advisory guidance — it names the intended steps but explicitly tells the
   * model to re-plan from real results. It never hardcodes a fixed recipe.
   */
  planForModel(plan: TaskPlan): string {
    const lines = [
      "Planned steps (advisory — re-plan from real tool results; do not follow blindly):",
      ...plan.steps.map(
        (s) =>
          `${s.index}. ${s.tool} ${JSON.stringify(s.args)} — ${s.intent}` +
          (s.expectedOutcome ? ` (expect: ${s.expectedOutcome})` : "") +
          (s.highRisk ? " [high-risk: requires authorization]" : ""),
      ),
      plan.steps.length === 0 ? "(no explicit plan; derive steps from the goal)" : "",
      `Completion criteria: ${plan.understanding.completionCriteria || plan.understanding.goal}`,
    ];
    return lines.filter(Boolean).join("\n");
  }

  /** One non-streaming model call (verified pi-ai API). */
  private async complete(systemPrompt: string, userText: string): Promise<string> {
    const msg = await this.model.models.completeSimple(this.model.model, {
      systemPrompt,
      messages: [{ role: "user", content: userText, timestamp: Date.now() }],
    });
    return assistantText(msg);
  }
}

/** Pull all text content out of an assistant message. */
export function assistantText(msg: { content?: Array<{ type: string; text?: string }> }): string {
  const blocks = msg.content ?? [];
  return blocks
    .filter((c): c is { type: string; text?: string } => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text ?? "")
    .join("");
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

/**
 * Tolerant JSON extractor: strips optional code fences, isolates the outermost
 * object, and retries after removing trailing commas. Throws on true garbage so
 * a non-JSON model reply is a clear planner error, never a silent empty plan.
 */
export function parseJsonObject(text: string): Record<string, unknown> {
  let s = (text ?? "").trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  const attempt = (candidate: string): Record<string, unknown> => JSON.parse(candidate) as Record<string, unknown>;
  try {
    return attempt(s);
  } catch {
    const cleaned = s.replace(/,\s*}/g, "}").replace(/,\s*]/g, "]");
    try {
      return attempt(cleaned);
    } catch {
      throw new Error(
        "task planner: model did not return parseable JSON (got " + JSON.stringify(text).slice(0, 200) + ")",
      );
    }
  }
}
