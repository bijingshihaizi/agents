/**
 * Subtask 06 — MobileAgent facade test (the public deliverable).
 *
 * Wires a (faux-scripted) model runtime + the real MCP phone tools into the
 * public MobileAgent and verifies: tool identification, an honest BLOCKED
 * reply when the model is unconfigured, and a full tool-calling turn with a
 * real result flowing back. Faux output is a script, not a real model reply.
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
import { MobileAgent } from "../src/agent/index.js";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";

class RecordingExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    return {
      ok: true,
      status: "succeeded",
      taskId: `facade-${this.calls.length}`,
      data: { action: req.action, params: req.params, foreground: "com.android.settings" },
      error: null,
    };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
}

function makeFauxModelRuntime(): { rt: ModelRuntime; faux: FauxProviderHandle } {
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

describe("MobileAgent facade", () => {
  let exec: RecordingExecutor;
  let mcp: McpPhoneTools;

  beforeEach(async () => {
    exec = new RecordingExecutor();
    mcp = await connectMcpPhoneTools({
      buildServer: (executor) =>
        createPhoneMcpServer({ executor: executor as PhoneExecutor, version: "0.6.0" }),
      executor: exec,
    });
  });

  afterEach(async () => {
    await mcp.close();
  });

  it("identifies the ten phone tools (验收 4: Agent 能识别可用手机工具)", async () => {
    const { rt } = makeFauxModelRuntime();
    const agent = new MobileAgent({ model: rt, mcpTools: mcp });
    expect(await agent.toolNames()).toEqual([...TOOL_NAMES]);
    await agent.close();
  });

  it("returns a BLOCKED, non-fabricated reply when the model is unconfigured", async () => {
    const { rt } = makeFauxModelRuntime();
    const unconfigured: ModelRuntime = {
      ...rt,
      configured: async () => false,
      getApiKey: async () => undefined,
    };
    const agent = new MobileAgent({ model: unconfigured, mcpTools: mcp });
    const turn = await agent.send("open settings");
    expect(turn.blocked).toBe(true);
    expect(turn.reply).toBe("");
    expect(turn.blockedReason).toMatch(/no API key configured/i);
    expect(exec.calls).toHaveLength(0); // no phone action ran
    await agent.close();
  });

  it("runs a tool-calling turn and returns the real result + final text (验收 5/6)", async () => {
    const { rt, faux } = makeFauxModelRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "facade-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Confirmed: settings is in the foreground (tool result read back)."),
    ]);
    const agent = new MobileAgent({ model: rt, mcpTools: mcp });
    const turn = await agent.send("which app is in the foreground?");
    expect(turn.blocked).toBe(false);
    // Real tool call happened through the MCP executor.
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0].action).toBe("get_app_state");
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0].ok).toBe(true);
    expect(turn.reply).toContain("settings");
    await agent.close();
  }, 20000);
});
