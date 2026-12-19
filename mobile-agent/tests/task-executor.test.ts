/**
 * Subtask 07 — Task execution-control unit tests.
 *
 * The model is pi-ai's faux provider (a scripted, non-network stand-in) and the
 * phone tools run over the REAL MCP protocol into a recording executor. These
 * tests prove the execution controls:
 *   - step cap (step_limit)
 *   - identical-call loop guard (loop_detected)
 *   - consecutive-failure breaker (failure_circuit)
 *   - high-risk pause + authorization (authorization_denied / granted)
 *   - honest model-judged verdict + summary (no fabricated success)
 *
 * Semantics: `res.steps` records every tool call the MODEL attempted (including
 * guard-blocked ones); `exec.calls` records the actions that actually reached
 * the phone executor. The "never exceeds the budget" invariant is asserted on
 * `exec.calls` (real device actions), which is the meaningful bound.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxProviderHandle,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { TaskEngine, parseVerdict } from "../src/agent/executor.js";
import { TaskPlanner } from "../src/agent/planner.js";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";

/** Executor that succeeds per-action, or fails configured actions. */
class ScriptedExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  constructor(private fail: Set<string> = new Set()) {}
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    const ok = !this.fail.has(req.action);
    return {
      ok,
      status: ok ? "succeeded" : "failed",
      taskId: `scripted-${this.calls.length}`,
      data: ok ? { foreground: "com.android.settings", action: req.action } : null,
      error: ok ? null : `action_failed: ${req.action}`,
    };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
}

function makeRuntime(): { rt: ModelRuntime; faux: FauxProviderHandle } {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels() as MutableModels;
  models.setProvider(faux.provider);
  const model = models.getModel("faux", "faux-1")!;
  const rt: ModelRuntime = {
    models,
    model,
    providerId: "faux",
    modelId: "faux-1",
    api: model.api,
    builtin: false,
    configured: async () => true,
    getApiKey: async () => "faux-key",
    streamFn: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
  };
  return { rt, faux };
}

async function makeMcp(exec: PhoneExecutor): Promise<McpPhoneTools> {
  return connectMcpPhoneTools({
    buildServer: (executor) => createPhoneMcpServer({ executor: executor as PhoneExecutor, version: "0.7.0" }),
    executor: exec,
  });
}

describe("TaskEngine execution controls", () => {
  let exec: ScriptedExecutor;
  let mcp: McpPhoneTools;

  beforeEach(async () => {
    exec = new ScriptedExecutor();
    mcp = await makeMcp(exec);
  });
  afterEach(async () => {
    await mcp.close();
  });

  it("runs a multi-step task to completion with a model verdict of ACHIEVED", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "t1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "t2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done — settings is confirmed in the foreground."),
      // summary (verdict) call — a real model response, not a fabrication.
      fauxAssistantMessage("VERDICT: ACHIEVED\nSettings confirmed in the foreground via get_app_state."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("Open settings and confirm it is in the foreground", {
      maxSteps: 6,
      maxTimeMs: 20000,
    });
    expect(res.stopReason).toBe("completed");
    expect(res.success).toBe(true);
    expect(res.verdict).toBe("ACHIEVED");
    expect(res.steps.map((s) => s.tool)).toEqual(["phone_launch_app", "phone_get_app_state"]);
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app", "get_app_state"]);
    expect(parseVerdict(res.summary)).toBe("ACHIEVED");
    await engine.close();
  });

  it("reuses the in-loop VERDICT reply without spending an extra summary call", async () => {
    const { rt, faux } = makeRuntime();
    // The final in-loop reply ALREADY opens with a VERDICT line, so summarize()
    // must reuse it and NOT queue a 4th model call. Only 3 responses are queued;
    // if summarize still spent a call, the faux provider would run out of
    // responses and the run could not reach ACHIEVED.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "r1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "r2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("VERDICT: ACHIEVED\nSettings confirmed in the foreground via get_app_state."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("Open settings and confirm it is in the foreground", {
      maxSteps: 6,
      maxTimeMs: 20000,
    });
    expect(res.stopReason).toBe("completed");
    expect(res.verdict).toBe("ACHIEVED");
    expect(res.success).toBe(true);
    expect(res.summarySource).toBe("model");
    expect(res.summary).toContain("VERDICT: ACHIEVED");
    expect(res.steps.map((s) => s.tool)).toEqual(["phone_launch_app", "phone_get_app_state"]);
    await engine.close();
  });

  it("enforces the step cap: real device actions never exceed the budget", async () => {
    const { rt, faux } = makeRuntime();
    // Each call is DISTINCT (unique ms) so the identical-call loop guard does not
    // preempt; the STEP CAP is what must stop the run.
    const tool = (i: number) =>
      fauxAssistantMessage([fauxToolCall("phone_wait", { ms: i }, { id: `cap-${i}` })], { stopReason: "toolUse" });
    faux.setResponses([tool(1), tool(2), tool(3), tool(4), tool(5), tool(6), tool(7)]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("wait repeatedly", { maxSteps: 4, maxTimeMs: 20000 });
    expect(res.stopReason).toBe("step_limit");
    expect(res.success).toBe(false);
    // The phone never received more actions than the cap allowed.
    expect(exec.calls.length).toBeLessThanOrEqual(4);
    await engine.close();
  });

  it("stops a blind-repeat loop (loop_detected) when the same call repeats", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "l1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "l2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "l3" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "l4" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "l5" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("gave up: repeating the same call."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("check state", { maxSteps: 10, maxTimeMs: 20000, repeatLimit: 2 });
    expect(res.stopReason).toBe("loop_detected");
    expect(res.success).toBe(false);
    // Bounded, not infinite: the guard stops shortly after repeatLimit repeats.
    expect(exec.calls.length).toBeGreaterThanOrEqual(1);
    expect(exec.calls.length).toBeLessThanOrEqual(2);
    await engine.close();
  });

  it("opens the failure circuit after consecutive failures (failure_circuit)", async () => {
    exec = new ScriptedExecutor(new Set(["click"])); // phone_click always fails
    mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 1, y: 1 }, { id: "f1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 1, y: 2 }, { id: "f2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 2, y: 1 }, { id: "f3" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 2, y: 2 }, { id: "f4" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("all clicks failed"),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("click things", {
      maxSteps: 10,
      maxTimeMs: 20000,
      failureBreakerLimit: 2,
    });
    expect(res.stopReason).toBe("failure_circuit");
    expect(res.success).toBe(false);
    expect(res.steps.filter((s) => s.ok).length).toBe(0);
    // No more failures executed than the breaker limit allowed.
    expect(exec.calls.length).toBeLessThanOrEqual(2);
    await engine.close();
  });

  it("pauses a high-risk call for authorization and stops when denied (authorization_denied)", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "a1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("stopped waiting for authorization"),
    ]);
    let asked = 0;
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("launch settings", {
      maxSteps: 5,
      maxTimeMs: 20000,
      highRiskTools: ["phone_launch_app"],
      authorize: async () => {
        asked += 1;
        return false; // deny
      },
    });
    expect(res.stopReason).toBe("authorization_denied");
    expect(res.success).toBe(false);
    expect(asked).toBe(1);
    expect(exec.calls).toHaveLength(0); // the denied high-risk call was NOT executed
    await engine.close();
  });

  it("proceeds with a high-risk call when authorization is granted", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "g1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("settings launched after approval."),
      fauxAssistantMessage("VERDICT: ACHIEVED\nLaunch approved and executed."),
    ]);
    let granted = 0;
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("launch settings", {
      maxSteps: 5,
      maxTimeMs: 20000,
      highRiskTools: ["phone_launch_app"],
      authorize: async () => {
        granted += 1;
        return true;
      },
    });
    expect(res.stopReason).toBe("completed");
    expect(granted).toBe(1);
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app"]);
    await engine.close();
  });

  it("returns a blocked, non-executed result when the model is unconfigured", async () => {
    const { rt } = makeRuntime();
    const unconfigured: ModelRuntime = {
      ...rt,
      configured: async () => false,
      getApiKey: async () => undefined,
    };
    const engine = new TaskEngine({ model: unconfigured, mcpTools: mcp });
    const res = await engine.execute("anything", { maxSteps: 5 });
    expect(res.stopReason).toBe("blocked_unconfigured");
    expect(res.success).toBe(false);
    expect(res.verdict).toBe("UNKNOWN");
    expect(exec.calls).toHaveLength(0);
    await engine.close();
  });

  it("wraps the planner + executor into one runnable engine (integration)", async () => {
    const { rt, faux } = makeRuntime();
    const planner = new TaskPlanner({ model: rt, toolNames: TOOL_NAMES, maxSteps: 4 });
    // planner.plan makes ONE unified call + exec turns + summary.
    faux.setResponses([
      // planner.plan — SINGLE unified call (understanding + steps in one JSON reply)
      fauxAssistantMessage(
        JSON.stringify({
          goal: "launch settings and confirm",
          acceptance: ["settings foreground"],
          approach: "launch_app then get_app_state",
          completionCriteria: "get_app_state reports com.android.settings",
          highRiskExpected: [],
          steps: [
            { tool: "phone_launch_app", args: { package: "com.android.settings" }, intent: "open", expectedOutcome: "fg", onFailure: "check", highRisk: false },
            { tool: "phone_get_app_state", args: {}, intent: "verify", expectedOutcome: "settings", onFailure: "report", highRisk: false },
          ],
        }),
      ),
      // exec turn 1
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "p1" })], {
        stopReason: "toolUse",
      }),
      // exec turn 2
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "p2" })], { stopReason: "toolUse" }),
      // exec final
      fauxAssistantMessage("settings confirmed."),
      // summary
      fauxAssistantMessage("VERDICT: ACHIEVED\nPlanned and executed: launched settings, confirmed foreground."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, planner });
    const res = await engine.execute("open settings and confirm it is foreground", {
      plan: true,
      maxSteps: 6,
      maxTimeMs: 20000,
    });
    expect(res.understanding?.goal).toContain("settings");
    expect(res.plan?.steps).toHaveLength(2);
    expect(res.stopReason).toBe("completed");
    expect(res.success).toBe(true);
    expect(res.verdict).toBe("ACHIEVED");
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app", "get_app_state"]);
    await engine.close();
  });
});

describe("parseVerdict", () => {
  it("reads the verdict from the first line and defaults to UNKNOWN", () => {
    expect(parseVerdict("VERDICT: ACHIEVED\nbecause...")).toBe("ACHIEVED");
    expect(parseVerdict("VERDICT: NOT_ACHIEVED")).toBe("NOT_ACHIEVED");
    expect(parseVerdict("VERDICT: UNKNOWN")).toBe("UNKNOWN");
    expect(parseVerdict("no verdict line here")).toBe("UNKNOWN");
  });
});
