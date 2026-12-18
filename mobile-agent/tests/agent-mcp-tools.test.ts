/**
 * Subtask 06 — MCP-to-Pi tool bridge tests.
 *
 * A real MCP Client (in-memory transport, same wire as a spawned client) is
 * driven through connectMcpPhoneTools() and the resulting Pi AgentTools are
 * executed: this proves (1) the Agent recognizes the ten phone_* tools with
 * their JSON Schemas, and (2) a Pi tool call round-trips through the MCP
 * `callTool` protocol to the executor — success and failure both surface
 * honestly (never a fabricated success).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  connectMcpPhoneTools,
  type McpPhoneTools,
} from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";

/** Records every submit; replies with a configurable outcome per action. */
class RecordingExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  perAction: Record<string, Omit<PhoneTaskResult, "taskId">> = {};

  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    const base = this.perAction[req.action] ?? {
      ok: true,
      status: "succeeded" as const,
      data: { echoed: req.params },
      error: null,
    };
    return { ...base, taskId: `rec-${this.calls.length}` };
  }

  isDeviceAvailable(): boolean {
    return true;
  }
}

describe("MCP phone tools exposed to Pi Core", () => {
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

  it("lists exactly the ten documented phone tools (Agent can identify them)", async () => {
    const names = await mcp.names();
    expect(names).toEqual([...TOOL_NAMES]);
  });

  it("maps every phone tool to a Pi AgentTool with its JSON Schema + description", async () => {
    const tools = await mcp.tools();
    expect(tools).toHaveLength(10);
    for (const t of tools) {
      expect(typeof t.name).toBe("string");
      expect(typeof t.description).toBe("string");
      expect(t.parameters).toBeTruthy();
      expect(typeof t.execute).toBe("function");
    }
    const click = tools.find((t) => t.name === "phone_click")!;
    // The MCP input schema (zod -> JSON Schema) is what the model sees.
    expect((click.parameters as { properties?: Record<string, unknown> }).properties).toHaveProperty("x");
    expect((click.parameters as { properties?: Record<string, unknown> }).properties).toHaveProperty("y");
  });

  it("executes a Pi tool call through the real MCP callTool round-trip", async () => {
    const tools = await mcp.tools();
    const getScreenState = tools.find((t) => t.name === "phone_get_app_state")!;
    const res = await getScreenState.execute("call-1", {});
    expect(res.isError).toBeFalsy();
    expect(res.content?.[0]).toMatchObject({ type: "text" });
    const text = String(res.content?.[0]?.text ?? "");
    expect(text).toContain('"ok":true');
    // And the executor really saw the phone action (not a fabricated result).
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0].action).toBe("get_app_state");
  });

  it("surfaces a phone-reported failure as an error tool result (no fake success)", async () => {
    exec.perAction["get_app_state"] = {
      ok: false,
      status: "failed",
      data: null,
      error: "get_app_state_failed: accessibility not ready",
    };
    const tools = await mcp.tools();
    const res = await tools.find((t) => t.name === "phone_get_app_state")!.execute("c2", {});
    expect(res.isError).toBe(true);
    const text = String(res.content?.[0]?.text ?? "");
    expect(text).toContain("get_app_state_failed");
    expect(JSON.stringify(res.details)).toContain("accessibility not ready");
  });
});
