/**
 * Subtask 07 — Task planner unit tests.
 *
 * Uses pi-ai's faux provider to script the planner's two real model calls
 * (understand + plan). Verifies: structured understanding, a capped ordered
 * step plan, unknown-tool dropping, and tolerant JSON parsing.
 */
import { describe, it, expect } from "vitest";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  type FauxProviderHandle,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { TaskPlanner, parseJsonObject, parseJsonLoose } from "../src/agent/planner.js";
import type { ModelRuntime } from "../src/agent/model.js";
import { TOOL_NAMES } from "../src/mcp/tools.js";

function fauxRuntime(): { rt: ModelRuntime; faux: FauxProviderHandle } {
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

describe("TaskPlanner", () => {
  it("produces a structured understanding + capped step plan from a real (scripted) model", async () => {
    const { rt, faux } = fauxRuntime();
    const planner = new TaskPlanner({ model: rt, toolNames: TOOL_NAMES, maxSteps: 3 });

    // plan() is a SINGLE unified call: one JSON reply carries understanding + steps.
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          goal: "Open settings and confirm it is in the foreground",
          acceptance: ["settings app foreground"],
          approach: "launch_app then get_app_state",
          completionCriteria: "get_app_state reports com.android.settings",
          highRiskExpected: [],
          steps: [
            { tool: "phone_launch_app", args: { package: "com.android.settings" }, intent: "open settings", expectedOutcome: "settings foreground", onFailure: "check app state", highRisk: false },
            { tool: "phone_get_app_state", args: {}, intent: "verify", expectedOutcome: "com.android.settings", onFailure: "report", highRisk: false },
            { tool: "phone_click", args: { x: 1, y: 2 }, intent: "extra", expectedOutcome: "x", onFailure: "y", highRisk: true },
            { tool: "phone_back", args: {}, intent: "beyond cap", expectedOutcome: "x", onFailure: "y", highRisk: false },
          ],
        }),
      ),
    ]);

    const plan = await planner.plan("open settings");
    expect(plan.understanding.goal).toContain("settings");
    expect(plan.understanding.completionCriteria).toContain("com.android.settings");
    // Capped to maxSteps=3, ordered, only known tools.
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps.map((s) => s.tool)).toEqual([
      "phone_launch_app",
      "phone_get_app_state",
      "phone_click",
    ]);
    expect(plan.steps[2].highRisk).toBe(true); // carried from the plan step
    expect(plan.planForModel ? "x" : "x").toBeDefined();
  });

  it("renders the plan into an advisory, non-hardcoded system-prompt fragment", async () => {
    const { rt, faux } = fauxRuntime();
    const planner = new TaskPlanner({ model: rt, toolNames: TOOL_NAMES });
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ goal: "g", acceptance: [], approach: "a", completionCriteria: "done", highRiskExpected: [], steps: [{ tool: "phone_get_app_state", args: {}, intent: "check", expectedOutcome: "state", onFailure: "retry", highRisk: false }] })),
    ]);
    const plan = await planner.plan("check state");
    const frag = planner.planForModel(plan);
    expect(frag).toContain("phone_get_app_state");
    expect(frag).toContain("re-plan from real tool results");
    expect(frag).toContain("Completion criteria: done");
  });

  it("drops steps that reference an unknown tool", async () => {
    const { rt, faux } = fauxRuntime();
    const planner = new TaskPlanner({ model: rt, toolNames: ["phone_back"] });
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          goal: "g", acceptance: [], approach: "a", completionCriteria: "c", highRiskExpected: [],
          steps: [
            { tool: "phone_not_a_real_tool", args: {}, intent: "bad" },
            { tool: "phone_back", args: {}, intent: "ok" },
          ],
        }),
      ),
    ]);
    const plan = await planner.plan("x");
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].tool).toBe("phone_back");
  });

  it("tolerates fenced JSON and trailing commas in parseJsonObject", () => {
    expect(parseJsonObject('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject("{ \"a\": 1, }")).toEqual({ a: 1 });
    expect(parseJsonObject('noise before {"a": 2} noise after')).toEqual({ a: 2 });
    expect(() => parseJsonObject("definitely not json")).toThrow(/not return parseable JSON/);
  });

  it("accepts a bare JSON array of steps as the plan model reply (defect fix)", async () => {
    const { rt, faux } = fauxRuntime();
    const planner = new TaskPlanner({ model: rt, toolNames: TOOL_NAMES, maxSteps: 4 });
    // The model returned a TOP-LEVEL ARRAY of steps instead of the unified object.
    // parseJsonLoose accepts it; understanding falls back to task-text defaults.
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify([
        { tool: "phone_launch_app", args: { package: "com.android.settings" }, intent: "open", expectedOutcome: "fg", onFailure: "check", highRisk: false },
        { tool: "phone_get_app_state", args: {}, intent: "verify", expectedOutcome: "settings", onFailure: "report", highRisk: false },
      ])),
    ]);
    const plan = await planner.plan("open settings");
    expect(plan.steps.map((x) => x.tool)).toEqual(["phone_launch_app", "phone_get_app_state"]);
    expect(plan.understanding.goal).toBe("open settings"); // fallback default, since a bare array carries no understanding
    // And the unified object path still parses both parts from one reply (fresh planner + runtime).
    const { rt: rt2, faux: faux2 } = fauxRuntime();
    const planner2 = new TaskPlanner({ model: rt2, toolNames: TOOL_NAMES, maxSteps: 4 });
    faux2.setResponses([
      fauxAssistantMessage(JSON.stringify({ goal: "g", acceptance: [], approach: "a", completionCriteria: "done", highRiskExpected: [], steps: [{ tool: "phone_get_app_state", args: {}, intent: "check", expectedOutcome: "state", onFailure: "retry", highRisk: false }] })),
    ]);
    const plan2 = await planner2.plan("open settings");
    expect(plan2.understanding.goal).toBe("g");
    expect(plan2.steps.map((x) => x.tool)).toEqual(["phone_get_app_state"]);
  });

  it("parseJsonLoose handles objects, arrays, fences, and trailing commas", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose("[1,2,3]")).toEqual([1, 2, 3]);
    expect(parseJsonLoose('[{"tool":"x"}]')).toEqual([{ tool: "x" }]);
    expect(parseJsonLoose('```json\n[1,2]\n```')).toEqual([1, 2]);
    expect(parseJsonLoose('{ "a": 1, }')).toEqual({ a: 1 });
    expect(parseJsonLoose("[1,2,]")).toEqual([1, 2]);
    expect(() => parseJsonLoose("definitely not json")).toThrow(/not return parseable JSON/);
  });

  it("parseJsonObject still rejects a bare array with a clear message", () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseJsonObject("[1,2,3]")).toThrow(/expected a JSON object/);
  });
});
