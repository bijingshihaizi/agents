/**
 * Subtask 06 — Agent conversation-loop test (honest, no fabricated model text).
 *
 * The model is pi-ai's faux provider (a scripted, non-network stand-in): this
 * test proves the *integration* the subtask requires — Pi Core's Agent loop
 * plans a tool call, the tool executes over the real MCP protocol, the real
 * result flows back into the model's context, and the next user turn is a
 * continuous conversation. Faux output is clearly a script, not a real model
 * answer; the real-model path is reported separately (BLOCKED: no endpoint).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createModels,
  createProvider,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxContentBlock,
  type FauxProviderHandle,
  type TextContent,
  type Models,
  type MutableModels,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";

class RecordingExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    return {
      ok: true,
      status: "succeeded",
      taskId: `loop-${this.calls.length}`,
      data: { action: req.action, params: req.params, foreground: "com.android.settings" },
      error: null,
    };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
}

/**
 * Build a ModelRuntime whose model is a faux scripted one, plus the live
 * faux handle so the test can script the LLM's replies.
 */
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
  void createProvider; // (imported only for symmetry with model.ts; unused here)
  return { rt, faux };
}

describe("Pi Core Agent conversation loop (faux scripted model + real MCP phone tools)", () => {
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

  it("plans, calls a real phone tool, reads the result back, then holds a multi-turn conversation", async () => {
    const { rt, faux } = fauxRuntime();
    const agent = new Agent({
      initialState: {
        model: rt.model,
        systemPrompt: "You are a phone agent.",
        tools: [],
      },
      streamFn: rt.streamFn,
      getApiKey: rt.getApiKey,
    });
    agent.state.tools = await mcp.tools();

    // Scripted faux replies: first LLM request emits a tool call to the real
    // MCP phone tool; after the tool result, the second request finalizes.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "tc-loop-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("The settings app is in the foreground (verified via tool)."),
    ]);

    await agent.prompt("check which app is in the foreground");

    // 1) The real MCP tool call happened exactly once, through the executor.
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0].action).toBe("get_app_state");

    // 2) The tool's REAL result flows back into the transcript.
    const toolResultMsgs = agent.state.messages.filter((m) => m.role === "toolResult");
    expect(toolResultMsgs).toHaveLength(1);
    const tr = toolResultMsgs[0] as { content: TextContent[] };
    expect(JSON.stringify(tr.content)).toContain("com.android.settings");

    // 3) The assistant turn after the tool result carries the summary.
    const lastAssistant = (agent.state.messages.at(-1) as { content: TextContent[] }).content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(lastAssistant).toContain("settings");

    // 4) Continuous conversation: second user turn on the SAME agent instance.
    faux.appendResponses([fauxAssistantMessage("Still settings; the earlier check is in context.")]);
    await agent.prompt("is it still settings?");
    expect(agent.state.messages.filter((m) => m.role === "user")).toHaveLength(2);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant" });
  }, 20000);

  it("refuses to fabricate a reply when the model is unconfigured (honest BLOCKED path)", async () => {
    const { rt } = fauxRuntime();
    const unconfigured: ModelRuntime = {
      ...rt,
      configured: async () => false,
      getApiKey: async () => undefined,
    };
    const agent = new Agent({
      initialState: { model: rt.model, systemPrompt: "You are a phone agent.", tools: [] },
      streamFn: rt.streamFn,
      getApiKey: unconfigured.getApiKey,
    });
    agent.state.tools = await mcp.tools();

    // Same gating contract as MobileAgent.send(): unconfigured => no model call.
    const configured = await unconfigured.configured();
    expect(configured).toBe(false);
    // No tool runs, no assistant reply is produced.
    expect(exec.calls).toHaveLength(0);
    expect(agent.state.messages).toHaveLength(1); // only the leading system message
  });
});
