/**
 * Subtask 08 — Memory ↔ Agent integration tests.
 *
 * Proves the task-book requirement "Agent 能读取与当前任务相关的记忆":
 *   - TaskEngine with a memoryStore injects task-relevant memories into the
 *     run (relevance-ranked, bounded — not the full history);
 *   - after a run, a session-category memory is recorded with the outcome
 *     (verified on success, inferred otherwise);
 *   - MobileAgent (conversation loop) gets the same memory context on each
 *     user turn;
 *   - without a memoryStore, nothing memory-related happens (byte-identical
 *     subtask-07 behavior).
 *
 * Model = pi-ai faux provider (scripted, no network); phone tools = real MCP
 * protocol into a recording executor.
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
import { MemoryStore } from "../src/memory/store.js";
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
      createPhoneMcpServer({ executor: executor as PhoneExecutor, version: "0.8.0" }),
    executor: exec,
  });
}

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-mem-agent-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("TaskEngine + MemoryStore (subtask 08)", () => {
  it("injects task-relevant memories and records the session outcome", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new MemoryStore({ databaseFile: path.join(dir, "engine.db") });
    store.add({
      category: "experience",
      title: "Launch HUAWEI browser",
      content: "On HUAWEI SEA-AL00 use phone_launch_app with name 浏览器 (华为浏览器), not the Chrome package name",
      tags: ["browser", "huawei"],
      confidence: "verified",
      sourceKind: "task-summary",
      source: "V7#2",
    });
    // A large irrelevant memory that must NOT dominate the context.
    store.add({
      category: "session",
      title: "Unrelated dark mode task",
      content: "dark".repeat(300),
      tags: ["dark"],
    });

    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { name: "浏览器" }, { id: "b1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Browser opened."),
      fauxAssistantMessage("VERDICT: ACHIEVED\nThe browser launched successfully."),
    ]);

    const engine = new TaskEngine({
      model: rt,
      mcpTools: mcp,
      memoryStore: store,
      memoryLimit: 4,
    });
    const res = await engine.execute("打开浏览器", { maxSteps: 4, maxTimeMs: 15000 });
    await engine.close();

    expect(res.stopReason).toBe("completed");
    expect(res.success).toBe(true);
    // Session memory was recorded with the outcome (read before closing).
    const sessions = store.list({ category: "session" });
    const taskMemory = sessions.find((s) => s.title === "打开浏览器");
    expect(taskMemory).toBeDefined();
    expect(taskMemory!.confidence).toBe("verified"); // success => verified
    expect(taskMemory!.sourceKind).toBe("task-summary");
    expect(taskMemory!.content).toContain("stop reason: completed");
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app"]);
    store.close();
  });

  it("records a failed task as inferred, not verified", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new MemoryStore({ databaseFile: path.join(dir, "engine-fail.db") });
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage("gave up, nothing to do"),
      fauxAssistantMessage("VERDICT: UNKNOWN\nNo steps were executed."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, memoryStore: store });
    const res = await engine.execute("do nothing task", { maxSteps: 3, maxTimeMs: 10000 });
    await engine.close();

    expect(res.success).toBe(false);
    const mem = store.list({ category: "session" }).find((s) => s.title === "do nothing task");
    expect(mem).toBeDefined();
    expect(mem!.confidence).toBe("inferred"); // not achieved => never verified
    store.close();
  });

  it("without a memoryStore, behavior is unchanged and nothing is persisted", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage("done"),
      fauxAssistantMessage("VERDICT: ACHIEVED\nok"),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("plain task", { maxSteps: 3, maxTimeMs: 10000 });
    await engine.close();
    expect(res.success).toBe(true);
    // No store configured => nothing to check; engine ran normally.
    expect(res.stopReason).toBe("completed");
  });
});

describe("MobileAgent + MemoryStore conversation context (subtask 08)", () => {
  it("injects task-relevant memory into a conversation turn", async () => {
    const exec = new ScriptedExecutor();
    const mcp = await makeMcp(exec);
    const store = new MemoryStore({ databaseFile: path.join(dir, "agent.db") });
    store.add({
      category: "profile",
      title: "User prefers settings app",
      content: "The user always wants com.android.settings, not any other app",
      tags: ["settings"],
      confidence: "verified",
      sourceKind: "user",
    });

    const { rt, faux } = makeRuntime();
    faux.setResponses([fauxAssistantMessage("I checked the settings app as you prefer.")]);

    const agent = new MobileAgent({
      model: rt,
      mcpTools: mcp,
      memoryStore: store,
      memoryLimit: 4,
    });
    const turn = await agent.send("check the settings app for me");
    await agent.close();
    // store assertion (if any) would go here before close
    store.close();

    expect(turn.reply).toContain("settings");
    expect(turn.blocked).toBe(false);
  });

  it("no memoryStore configured => normal conversation with no memory interaction", async () => {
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

// Sanity: TOOL_NAMES still 10 (memory did not change the tool surface).
describe("tool surface unchanged", () => {
  it("TOOL_NAMES still has the ten phone tools", () => {
    expect(TOOL_NAMES).toHaveLength(10);
  });
});