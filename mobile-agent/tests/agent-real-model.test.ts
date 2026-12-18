/**
 * Subtask 06 — REAL model acceptance test (opt-in).
 *
 * Runs only when MA_REAL_MODEL_TEST=1 (set it AND have the configured endpoint
 * reachable). It exercises the real acceptance items that were BLOCKED while no
 * endpoint existed: the Agent actually connecting to the model, replying to
 * natural language, and planning a real phone tool call whose (possibly
 * offline) result flows back honestly. Faux/CI runs skip this file.
 *
 *   $env:MA_REAL_MODEL_TEST = "1"; npx vitest run tests/agent-real-model.test.ts
 */
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createModelRuntime } from "../src/agent/model.js";
import { connectMcpPhoneTools } from "../src/agent/mcp-tools.js";
import { MobileAgent } from "../src/agent/index.js";
import { createPhoneMcpServer } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";

/** No-phone executor: records calls and returns the honest device_offline result. */
class OfflineExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    return {
      ok: false,
      status: "offline",
      taskId: "",
      data: null,
      error: `device_offline: no phone bridge was started for this test; action "${req.action}" was not executed on a device.`,
    };
  }
  isDeviceAvailable(): boolean {
    return false;
  }
}

describe.skipIf(process.env.MA_REAL_MODEL_TEST !== "1")("subtask 06 real-model acceptance (opt-in)", () => {
  it("connects to the configured model and answers natural language (acceptance 1/2/3)", async () => {
    const cfg = loadConfig();
    const rt = createModelRuntime(cfg);
    expect(await rt.configured(), "provider must be configured (key resolvable)").toBe(true);

    const exec = new OfflineExecutor();
    const mcp = await connectMcpPhoneTools({
      buildServer: (e) => createPhoneMcpServer({ executor: e as PhoneExecutor, version: "0.6.0" }),
      executor: exec,
    });
    const agent = new MobileAgent({
      model: rt,
      mcpTools: mcp,
      systemPromptOptions: { deviceLabel: cfg.deviceId },
    });

    const turn = await agent.send("Reply with exactly: PONG-real");
    await agent.close();
    await mcp.close();

    expect(turn.blocked, "model must be reachable (not a BLOCKED turn)").toBe(false);
    expect(turn.reply.trim().length).toBeGreaterThan(0);
    expect(turn.reply.toUpperCase()).toContain("PONG");
  }, 90000);

  it("plans a real phone tool call and reads its (offline) result back honestly (acceptance 5/6)", async () => {
    const cfg = loadConfig();
    const rt = createModelRuntime(cfg);
    expect(await rt.configured()).toBe(true);

    const exec = new OfflineExecutor();
    const mcp = await connectMcpPhoneTools({
      buildServer: (e) => createPhoneMcpServer({ executor: e as PhoneExecutor, version: "0.6.0" }),
      executor: exec,
    });
    const agent = new MobileAgent({
      model: rt,
      mcpTools: mcp,
      systemPromptOptions: { deviceLabel: cfg.deviceId },
    });

    const turn = await agent.send(
      "Use the phone_get_app_state tool to check which app is in the foreground, then summarize the tool result.",
    );
    await agent.close();
    await mcp.close();

    expect(turn.blocked).toBe(false);
    // The model must have issued a real phone tool call through the MCP bridge.
    expect(exec.calls.length).toBeGreaterThanOrEqual(1);
    expect(exec.calls[0].action).toBe("get_app_state");
    // And its summary must reflect the honest offline result (never a fake success).
    const text = JSON.stringify({ turn, calls: exec.calls });
    expect(text).toMatch(/offline|device_offline/i);
  }, 120000);
});
