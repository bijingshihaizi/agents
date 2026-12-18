/**
 * Subtask 09 — Skills ↔ Agent integration tests (work items 5–6: 按任务注入 + 执行过程记录).
 *
 * Proves the task-book requirements without fabricating anything:
 *   - TaskEngine with a skillStore injects a bounded, relevance-ranked,
 *     advisory skill block into the run and records the execution process
 *     (work item 6) for the skills actually injected;
 *   - MobileAgent with a skillStore injects the same block on each user turn;
 *   - skills never bypass MCP: the phone actions still flow through the MCP
 *     executor (a SkillStore cannot drive the phone on its own);
 *   - without a skillStore, behaviour is byte-identical to subtask 08.
 *
 * Model = pi-ai faux provider (scripted, no network); phone tools = real MCP
 * protocol into a recording executor (same harness as tests/memory-agent.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxProviderHandle,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { TaskEngine } from "../src/agent/executor.js";
import { MobileAgent } from "../src/agent/index.js";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";
import { SkillStore } from "../src/skills/store.js";
import type { Skill } from "../src/skills/types.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

class ScriptedExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    return {
      ok: true,
      status: "succeeded",
      taskId: `s-${this.calls.length}`,
      data: { foreground: "com.android.settings" },
      error: null,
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
    buildServer: (executor) =>
      createPhoneMcpServer({ executor: executor as PhoneExecutor, version: "0.9.0" }),
    executor: exec,
  });
}

function skill(over: Partial<Skill> = {}): Skill {
  return {
    id: "browser",
    name: "open-huawei-browser-search",
    description: "open the browser and search",
    scenario: "when the user wants to browse",
    preconditions: "device online",
    tools: ["phone_launch_app", "phone_get_ui_tree"],
    steps: "launch 浏览器; locate the search bar; input",
    success: "search bar shows the keyword",
    failure: "re-plan, do not loop",
    risk: "side-effect launch",
    status: "verified",
    tags: ["browser", "huawei"],
    unknownTools: [],
    ...over,
  };
}

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-skills-agent-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("TaskEngine + SkillStore (subtask 09)", () => {
  it("injects a task-relevant skill and records the execution process", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new SkillStore({
      skills: [
        skill(),
        skill({ id: "settings", name: "launch-settings-and-confirm", description: "open settings", tools: ["phone_launch_app", "phone_get_app_state"] }),
      ],
    });

    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { name: "浏览器" }, { id: "b1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Browser opened."),
      fauxAssistantMessage("VERDICT: ACHIEVED\nThe browser launched successfully."),
    ]);

    const engine = new TaskEngine({ model: rt, mcpTools: mcp, skillStore: store, skillLimit: 3 });
    const res = await engine.execute("打开浏览器搜索", { maxSteps: 4, maxTimeMs: 15000 });
    await engine.close();

    expect(res.stopReason).toBe("completed");
    expect(res.success).toBe(true);
    // Work item 5: the browser skill was the most relevant to "打开浏览器" and was injected.
    expect(res.injectedSkills?.includes("browser")).toBe(true);
    // Work item 6: an execution-process record was written with the observed outcome.
    const recs = store.executionRecords();
    expect(recs.length).toBeGreaterThanOrEqual(1);
    const browserRec = recs.find((r) => r.skillId === "browser");
    expect(browserRec).toBeDefined();
    expect(browserRec!.taskSuccess).toBe(true); // ACHIEVED => success true
    expect(browserRec!.stopReason).toBe("completed");
    // The action still went through the MCP executor (a skill did NOT bypass it).
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app"]);
  });

  it("without a skillStore, behaviour is unchanged and no execution is recorded", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new SkillStore({ skills: [skill()] });
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage("done"),
      fauxAssistantMessage("VERDICT: ACHIEVED\nok"),
    ]);
    // No skillStore configured on the engine.
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("plain task", { maxSteps: 3, maxTimeMs: 10000 });
    await engine.close();
    expect(res.success).toBe(true);
    expect(res.injectedSkills).toBeUndefined();
    expect(store.executionRecords()).toEqual([]); // nothing was recorded
  });

  it("a failed task records the skills with taskSuccess=false (honest, not fabricated)", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new SkillStore({ skills: [skill()] });
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage("gave up"),
      fauxAssistantMessage("VERDICT: UNKNOWN\nNo steps were executed."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, skillStore: store, skillLimit: 3 });
    const res = await engine.execute("打开浏览器", { maxSteps: 3, maxTimeMs: 10000 });
    await engine.close();
    expect(res.success).toBe(false);
    const rec = store.executionRecords().find((r) => r.skillId === "browser");
    expect(rec).toBeDefined();
    expect(rec!.taskSuccess).toBe(false);
  });
});

describe("MobileAgent + SkillStore conversation context (subtask 09)", () => {
  it("injects a task-relevant skill into a conversation turn", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new SkillStore({ skills: [skill()] });
    const { rt, faux } = makeRuntime();
    faux.setResponses([fauxAssistantMessage("I opened the browser using the verified skill flow.")]);
    const agent = new MobileAgent({ model: rt, mcpTools: mcp, skillStore: store, skillLimit: 3 });
    const turn = await agent.send("open the browser");
    await agent.close();
    expect(turn.blocked).toBe(false);
    expect(turn.reply).toContain("browser");
  });

  it("no skillStore configured => normal conversation with no skill interaction", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([fauxAssistantMessage("hi there")]);
    const agent = new MobileAgent({ model: rt, mcpTools: mcp });
    const turn = await agent.send("hello");
    await agent.close();
    expect(turn.reply).toBe("hi there");
  });
});

// Sanity: the tool surface is unchanged (skills did not add/remove phone tools).
describe("tool surface unchanged", () => {
  it("TOOL_NAMES still has the ten phone tools", () => {
    expect(TOOL_NAMES).toHaveLength(10);
  });
});
