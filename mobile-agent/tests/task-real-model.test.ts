/**
 * Subtask 07 — REAL model + real-phone acceptance test for the task-planning
 * & execution engine (opt-in).
 *
 * Runs only when MA_TASK_REAL_TEST=1 (set it AND have the configured model
 * endpoint reachable; for a real-phone run also start the Phone Bridge so
 * tool calls reach the device). It exercises the engine end to end:
 *   task_understand + task_decompose (real model plan) -> multi-step execution
 *   over the real MCP protocol -> real tool results -> a model-judged verdict
 *   and summary. No fabricated success: the verdict comes from the real model.
 *
 *   $env:MA_TASK_REAL_TEST = "1"; npx vitest run tests/task-real-model.test.ts
 */
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createModelRuntime } from "../src/agent/model.js";
import { connectMcpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, BridgeTaskExecutor } from "../src/mcp/index.js";
import { BridgeServer } from "../src/bridge/index.js";
import { TaskPlanner } from "../src/agent/planner.js";
import { TaskEngine } from "../src/agent/executor.js";
import { createAppLogger } from "../src/index.js";

describe.skipIf(process.env.MA_TASK_REAL_TEST !== "1")("subtask 07 task engine real-model acceptance (opt-in)", () => {
  it("plans with a real model and runs a multi-step task, reading real results (V7 core)", async () => {
    const cfg = loadConfig();
    const logger = createAppLogger();
    const rt = createModelRuntime(cfg);
    expect(await rt.configured(), "provider must be configured (key resolvable)").toBe(true);

    // Start an in-process Phone Bridge so tool calls become real tasks. If the
    // phone is offline the executor reports device_offline honestly — the test
    // still passes structurally; a real-phone PASS needs the device online.
    const bridge = new BridgeServer({
      host: cfg.bridgeHost,
      port: cfg.bridgePort,
      token: cfg.accessToken,
      taskTimeoutMs: cfg.taskTimeoutMs,
      deviceOfflineMs: cfg.deviceOfflineMs,
      logger,
    });
    await bridge.start();
    const executor = new BridgeTaskExecutor({
      backend: bridge.store,
      deviceId: cfg.deviceId,
      taskTimeoutMs: 30000,
      logger,
    });

    const mcp = await connectMcpPhoneTools({
      buildServer: (e) => createPhoneMcpServer({ executor: e as Parameters<typeof createPhoneMcpServer>[0]["executor"], version: "0.7.0" }),
      executor,
    });
    const planner = new TaskPlanner({ model: rt, toolNames: (await mcp.names()), maxSteps: 12, logger });
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, planner, systemPromptOptions: { deviceLabel: cfg.deviceId }, logger });

    // A bounded, read-only-friendly task. The engine plans it with the real
    // model, executes, and reads the real results back.
    const res = await engine.execute("Check which app is in the foreground on the phone, then report it.", {
      plan: true,
      maxSteps: 6,
      maxTimeMs: 120000,
    });

    await engine.close();
    await bridge.close();

    // Planning happened (real model produced an understanding + a step plan).
    expect(res.understanding).toBeTruthy();
    expect(res.understanding!.goal.length).toBeGreaterThan(0);
    // The engine drove at least one real MCP phone tool call and read the result.
    expect(res.steps.length).toBeGreaterThanOrEqual(1);
    expect(res.steps[0].tool).toMatch(/^phone_/);
    // The stop reason is honest (completed / a guard / device-reported), and the
    // verdict is the model's, not a hardcoded success.
    expect(["completed", "step_limit", "time_limit", "model_error"]).toContain(res.stopReason);
    expect(["ACHIEVED", "NOT_ACHIEVED", "UNKNOWN"]).toContain(res.verdict);
    // When the phone was online and the read succeeded, the model should mark it
    // achieved; if offline, the run still records the honest failure, never a
    // fabricated success.
    if (res.steps.every((s) => s.ok)) {
      expect(res.verdict === "ACHIEVED" || res.verdict === "UNKNOWN").toBe(true);
    }
  }, 240000);
});

