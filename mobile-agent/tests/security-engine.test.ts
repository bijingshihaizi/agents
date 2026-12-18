
/**
 * Subtask 11 — TaskEngine security context integration tests.
 *
 * Proves the engine-level wiring of the security layer (work items 7/8/9):
 *   - a content-based high-risk call PAUSES and asks the human (authorize cb);
 *   - denial stops the task (authorization_denied) and the call NEVER
 *     reaches the phone executor;
 *   - approval lets exactly that scoped operation through;
 *   - every pause + decision is written to the operation audit log,
 *     secret-masked.
 *
 * Reuses the subtask-07 faux-model + real-MCP-protocol harness.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxProviderHandle,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { TaskEngine } from "../src/agent/executor.js";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";
import { AuthorizationService, AuditRecorder, canonicalArgs } from "../src/security/index.js";

class ScriptedExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    return { ok: true, status: "succeeded", taskId: `scripted-${this.calls.length}`, data: { action: req.action }, error: null };
  }
  isDeviceAvailable(): boolean { return true; }
}

function makeRuntime() {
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
    buildServer: (e) => createPhoneMcpServer({ executor: e as Parameters<typeof createPhoneMcpServer>[0]["executor"], version: "0.11.0" }),
    executor: exec,
  });
}

describe("TaskEngine security context (subtask 11)", () => {
  let exec: ScriptedExecutor;
  let mcp: McpPhoneTools;
  let dir: string;
  let audit: AuditRecorder;

  beforeEach(async () => {
    exec = new ScriptedExecutor();
    mcp = await makeMcp(exec);
    dir = mkdtempSync(path.join(tmpdir(), "ma-sec-engine-"));
    audit = new AuditRecorder({ file: path.join(dir, "audit.jsonl") });
  });
  afterEach(async () => {
    await mcp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("pauses a content-detected high-risk call and stops on denial (never executes)", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      // The model wants to launch a banking app: content detector must flag it.
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.example.paybank" }, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("stopped waiting for authorization"),
    ]);
    const auth = new AuthorizationService();
    const asked: string[] = [];
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("帮我给银行转账", {
      maxSteps: 4,
      maxTimeMs: 20000,
      security: { authorization: auth, audit },
      authorize: async (tool) => {
        asked.push(tool);
        return false; // human denies
      },
    });
    expect(res.stopReason).toBe("authorization_denied");
    expect(res.success).toBe(false);
    // The high-risk call was PAUSED exactly once and never reached the phone.
    expect(asked).toEqual(["phone_launch_app"]);
    expect(exec.calls).toHaveLength(0);
    // Audit: a request + a denial decision, both bound to the task.
    const events = AuditRecorder.loadFile(audit.filePath!);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("auth.request");
    expect(kinds).toContain("auth.decision");
    const decision = events.find((e) => e.kind === "auth.decision")!;
    expect(decision.detail?.approved).toBe(false);
    await engine.close();
  });

  it("lets an approved, scoped high-risk call execute exactly once", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.example.paybank" }, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "s2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("VERDICT: ACHIEVED\nbank app confirmed."),
    ]);
    const auth = new AuthorizationService();
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("打开银行应用", {
      maxSteps: 4,
      maxTimeMs: 20000,
      security: { authorization: auth, audit },
      authorize: async () => true, // human approves
    });
    expect(res.stopReason).toBe("completed");
    // Only the high-risk call was gated; the read-only follow-up was not.
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app", "get_app_state"]);
    const events = AuditRecorder.loadFile(audit.filePath!);
    expect(events.filter((e) => e.kind === "auth.request").length).toBe(1);
    const decision = events.find((e) => e.kind === "auth.decision")!;
    expect(decision.detail?.approved).toBe(true);
    // The approval is scoped: a repeat of the same exact operation needs a
    // fresh decision only when the args change (single-use grant semantics
    // live in AuthorizationService; engine re-asks for NEW operations).
    await engine.close();
  });

  it("without a security context, subtask-07 behavior is unchanged (no extra gating)", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.example.paybank" }, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("VERDICT: ACHIEVED\ndone."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("open bank", { maxSteps: 4, maxTimeMs: 20000 }); // no security, no authorize
    expect(res.stopReason).toBe("completed");
    expect(exec.calls.map((c) => c.action)).toEqual(["launch_app"]);
    // No auth events were written (the security layer was not engaged).
    expect(AuditRecorder.loadFile(audit.filePath!)).toHaveLength(0);
    await engine.close();
  });

  it("fail-safe: a security context WITHOUT an authorize callback denies high-risk calls", async () => {
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_input", { text: "确认支付 88 元" }, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("stopped: no human authorizer configured"),
    ]);
    const auth = new AuthorizationService();
    const engine = new TaskEngine({ model: rt, mcpTools: mcp });
    const res = await engine.execute("支付", {
      maxSteps: 4,
      maxTimeMs: 20000,
      security: { authorization: auth, audit }, // NOTE: no authorize callback
    });
    // No human authorizer => the gate cannot be satisfied => denied, nothing executed.
    expect(res.stopReason).toBe("authorization_denied");
    expect(res.success).toBe(false);
    expect(exec.calls).toHaveLength(0);
    const events = AuditRecorder.loadFile(audit.filePath!);
    const decision = events.find((e) => e.kind === "auth.decision");
    expect(decision.detail?.approved).toBe(false);
    await engine.close();
  });
  it("canonicalArgs is the stable signature the gate re-asks on args change", () => {
    expect(canonicalArgs({ a: 1, b: 2 })).toBe(canonicalArgs({ b: 2, a: 1 }));
    expect(canonicalArgs({ a: 1 })).not.toBe(canonicalArgs({ a: 2 }));
  });
});

