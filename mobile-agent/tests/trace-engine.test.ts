/**
 * Subtask 10 — TaskEngine trace integration.
 *
 * Proves the engine (subtask 07) writes a complete, recoverable trace when a
 * trace is supplied, and stays byte-compatible (no trace fields) when it is
 * not. Reuses the faux model + recording executor pattern from
 * tests/task-executor.test.ts so no network and no phone are needed.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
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
import { createPhoneMcpServer } from "../src/mcp/index.js";
import { TaskTrace } from "../src/trace/index.js";
import { AgentErrorCodes } from "../src/trace/errors.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";
import type { ModelRuntime } from "../src/agent/model.js";

class RecordingExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  taskIds: string[] = [];
  constructor(private failAction: string | null = null) {}
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    const uuid = randomUUID();
    this.taskIds.push(uuid);
    const failed = this.failAction !== null && req.action === this.failAction;
    return failed
      ? { ok: false, status: "failed", taskId: uuid, data: null, error: "control_not_found: no matching control" }
      : { ok: true, status: "succeeded", taskId: uuid, data: { target: req.action }, error: null };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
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
    buildServer: (e) => createPhoneMcpServer({ executor: e as Parameters<typeof createPhoneMcpServer>[0]["executor"], version: "0.10.0" }),
    executor: exec,
  });
}

describe("TaskEngine trace integration", () => {
  let dir: string;
  let mcp: McpPhoneTools;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ma-engine-trace-"));
  });
  afterEach(async () => {
    await mcp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes a complete, recoverable trace for a successful multi-step run", async () => {
    const exec = new RecordingExecutor();
    mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_launch_app", { package: "com.android.settings" }, { id: "s1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "s2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("settings confirmed"),
      fauxAssistantMessage("VERDICT: ACHIEVED\nSettings confirmed in the foreground."),
    ]);
    const trace = new TaskTrace({ traceDir: dir, secrets: ["faux-key"] });
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, trace });
    const res = await engine.execute("open settings and confirm it is in the foreground", {
      maxSteps: 6,
      maxTimeMs: 20000,
    });

    expect(res.success).toBe(true);
    expect(res.taskId).toBe(trace.taskId);
    expect(res.traceFile).toBe(trace.filePath());
    expect(res.failure).toBe(null);

    // The trace file exists and can be replayed offline.
    const loaded = TaskTrace.load(trace.filePath()!);
    const view = loaded.replay();
    expect(view.started?.taskText).toBe("open settings and confirm it is in the foreground");
    expect(view.finished?.success).toBe(true);
    expect(view.finished?.verdict).toBe("ACHIEVED");
    // two real steps, one trace step each, unique step ids
    expect(view.steps).toHaveLength(2);
    const ids = view.steps.map((s) => s.stepId);
    expect(new Set(ids).size).toBe(2);
    // tool params + bridge task ids captured (MCP params + phone result linkage)
    expect(view.steps[0].attempts[0].params).toMatchObject({ package: "com.android.settings" });
    expect(view.steps[0].attempts[0].bridgeTaskId).toBe(exec.taskIds[0]);
    // screenshot association: no get_screenshot this run -> none recorded
    expect(view.steps.flatMap((s) => s.screenshots)).toHaveLength(0);
    await engine.close();
  });

  it("locates a failing step + module and records the classified error", async () => {
    const exec = new RecordingExecutor("click"); // phone_click always fails
    mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 5, y: 5 }, { id: "c1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 5, y: 5 }, { id: "c2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 5, y: 5 }, { id: "c3" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("phone_click", { x: 5, y: 5 }, { id: "c4" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("all clicks failed"),
      fauxAssistantMessage("VERDICT: NOT_ACHIEVED\nEvery click failed."),
    ]);
    const trace = new TaskTrace({ traceDir: dir });
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, trace });
    const res = await engine.execute("click things", {
      maxSteps: 10,
      maxTimeMs: 20000,
      failureBreakerLimit: 2,
    });
    expect(res.success).toBe(false);
    expect(res.stopReason).toBe("failure_circuit");
    // Failure located: module=phone-action (the phone side), the failing step, control_not_found.
    expect(res.failure?.module).toBe("phone-action");
    expect(res.failure?.code).toBe(AgentErrorCodes.control_not_found);
    expect(typeof res.failure?.stepId).toBe("string");
    // a classified error record was written to the trace
    const loaded = TaskTrace.load(trace.filePath()!);
    expect(loaded.replay().errors.length).toBeGreaterThan(0);
    await engine.close();
  });

  it("stays byte-compatible (no trace fields) when no trace is supplied", async () => {
    const exec = new RecordingExecutor();
    mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "g1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("state read"),
      fauxAssistantMessage("VERDICT: ACHIEVED\nRead the foreground app."),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp }); // no trace
    const res = await engine.execute("read state", { maxSteps: 4, maxTimeMs: 20000 });
    expect(res.success).toBe(true);
    expect(res).not.toHaveProperty("taskId");
    expect(res).not.toHaveProperty("traceFile");
    expect(res).not.toHaveProperty("failure");
    await engine.close();
  });

  it("exposes traceDir auto-creation (engine creates its own trace)", async () => {
    const exec = new RecordingExecutor();
    mcp = await makeMcp(exec);
    const { rt, faux } = makeRuntime();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_get_app_state", {}, { id: "a1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
      fauxAssistantMessage("VERDICT: ACHIEVED\ndone"),
    ]);
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, traceDir: dir });
    const res = await engine.execute("state", { maxSteps: 4, maxTimeMs: 20000 });
    expect(res.taskId).toBeDefined();
    expect(res.traceFile).toBeDefined();
    expect(res.traceFile?.includes(path.sep)).toBe(true);
    const view = TaskTrace.load(res.traceFile!).replay();
    expect(view.finished?.success).toBe(true);
    await engine.close();
  });
});