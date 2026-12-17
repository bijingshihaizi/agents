/**
 * Subtask 05 — MCP server acceptance test.
 *
 * A REAL MCP `Client` (from @modelcontextprotocol/sdk) drives every one of the
 * ten phone_* tools over an in-memory transport (the same protocol a spawned
 * MCP client uses), against a fake PhoneExecutor that records the phone action
 * + params it was asked to run. This proves the tools are actually invocable
 * through the MCP protocol and forward correctly to the Phone Bridge layer
 * (约束 4/5). No phone is required here; a real phone run is covered by
 * `npm run test:mcp` (PENDING DEVICE TEST).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPhoneMcpServer, TOOL_NAMES } from "../src/mcp/server.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";

/** Records every submit; replies with a configurable outcome per action. */
class RecordingExecutor implements PhoneExecutor {
  calls: BridgeActionRequest[] = [];
  defaultResult: Omit<PhoneTaskResult, "taskId"> = {
    ok: true,
    status: "succeeded",
    data: {},
    error: null,
  };
  perAction: Record<string, Omit<PhoneTaskResult, "taskId">> = {};

  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    this.calls.push(req);
    const base = this.perAction[req.action] ?? this.defaultResult;
    return { ...base, taskId: `rec-${this.calls.length}` };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
}

async function connect(executor: RecordingExecutor): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createPhoneMcpServer({ executor, version: "0.5.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.1.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function textOf(res: { content?: unknown; structuredContent?: unknown }): Record<string, unknown> {
  // CallToolResult: { content: [ {type:"text", text} ], structuredContent, isError }
  const sc = (res as { structuredContent?: unknown }).structuredContent;
  return sc as Record<string, unknown>;
}

describe("phone MCP server (real MCP client, in-memory transport)", () => {
  let exec: RecordingExecutor;
  let conn: Awaited<ReturnType<typeof connect>>;

  beforeEach(async () => {
    exec = new RecordingExecutor();
    conn = await connect(exec);
  });

  it("lists exactly the ten documented phone tools", async () => {
    const { tools } = await conn.client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of TOOL_NAMES) {
      expect(names).toContain(expected);
    }
    expect(names.length).toBe(TOOL_NAMES.length);
  });

  it("every tool forwards the right phone action + params to the executor", async () => {
    const cases: Array<{ name: string; args: Record<string, unknown>; expectAction: string; expectParams?: unknown }> = [
      { name: "phone_get_screen", args: {}, expectAction: "get_screenshot" },
      { name: "phone_get_ui_tree", args: { maxNodes: 100 }, expectAction: "get_ui_tree", expectParams: { maxNodes: 100 } },
      { name: "phone_click", args: { x: 540, y: 1000 }, expectAction: "click", expectParams: { x: 540, y: 1000 } },
      { name: "phone_long_press", args: { x: 540, y: 1000, durationMs: 900 }, expectAction: "long_press", expectParams: { x: 540, y: 1000, durationMs: 900 } },
      { name: "phone_swipe", args: { fromX: 540, fromY: 1900, toX: 540, toY: 600, durationMs: 800 }, expectAction: "swipe", expectParams: { fromX: 540, fromY: 1900, toX: 540, toY: 600, durationMs: 800 } },
      { name: "phone_input", args: { text: "hello", focus: { x: 540, y: 800 } }, expectAction: "input_text", expectParams: { text: "hello", focus: { x: 540, y: 800 } } },
      { name: "phone_launch_app", args: { package: "com.android.settings" }, expectAction: "launch_app", expectParams: { package: "com.android.settings" } },
      { name: "phone_back", args: {}, expectAction: "back", expectParams: {} },
      { name: "phone_wait", args: { ms: 2000 }, expectAction: "wait", expectParams: { ms: 2000 } },
      { name: "phone_get_app_state", args: {}, expectAction: "get_app_state", expectParams: {} },
    ];

    for (const c of cases) {
      const res = await conn.client.callTool({ name: c.name, arguments: c.args });
      const out = textOf(res);
      expect(out.ok, `${c.name} should be ok`).toBe(true);
      // The matching executor call is the last one for this action.
      const last = exec.calls[exec.calls.length - 1];
      expect(last.action, `${c.name} -> action`).toBe(c.expectAction);
      if (c.expectParams !== undefined) {
        expect(last.params, `${c.name} -> params`).toEqual(c.expectParams);
      }
    }
    expect(exec.calls.length).toBe(cases.length);
  });

  it("maps phone_get_screen optional saveDir/fileName through", async () => {
    await conn.client.callTool({ name: "phone_get_screen", arguments: { saveDir: "/data", fileName: "a.png" } });
    const last = exec.calls[exec.calls.length - 1];
    expect(last.action).toBe("get_screenshot");
    expect(last.params).toEqual({ saveDir: "/data", fileName: "a.png" });
  });

  it("returns a clear error (no fabricated success) when launch_app has no target", async () => {
    const res = await conn.client.callTool({ name: "phone_launch_app", arguments: {} });
    const out = textOf(res);
    expect(out.ok).toBe(false);
    expect(out.status).toBe("failed");
    expect(String(out.error)).toContain("requires at least one of 'package' or 'name'");
    // And it must NOT have asked the executor to run the phone action.
    expect(exec.calls.filter((c) => c.action === "launch_app")).toHaveLength(0);
  });

  it("rejects out-of-range coordinates via the input schema (validation error, no executor call)", async () => {
    // The MCP SDK returns an isError result (not a throw) for schema violations.
    const res = await conn.client.callTool({ name: "phone_click", arguments: { x: 99999, y: 1000 } });
    expect((res as { isError?: boolean }).isError).toBe(true);
    const txt = String((res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "");
    expect(txt).toContain("-32602");
    expect(txt).toMatch(/x/i);
    // The executor must never have been asked to click (validation happened first).
    expect(exec.calls.filter((c) => c.action === "click")).toHaveLength(0);
  });

  it("propagates a phone-reported failure as isError with the device error text", async () => {
    exec.perAction["swipe"] = { ok: false, status: "failed", data: null, error: "swipe_failed: timeout" };
    const res = await conn.client.callTool({
      name: "phone_swipe",
      arguments: { fromX: 1, fromY: 1, toX: 2, toY: 2 },
    });
    const out = textOf(res);
    expect(out.ok).toBe(false);
    expect(out.status).toBe("failed");
    expect(String(out.error)).toContain("swipe_failed");
    expect((res as { isError?: boolean }).isError).toBe(true);
  });
});

