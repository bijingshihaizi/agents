/**
 * Subtask 10 — unified error classification tests.
 *
 * Every rule must map to error text THIS project actually produces
 * (phone-runtime/actions.js prefixes, src/mcp/executor.ts, bridge sweep,
 * model errors), never invented strings. Unknown text must fall back to
 * unknown_error with a caller hint, and must never silently recode.
 */
import { describe, it, expect } from "vitest";
import {
  AgentErrorCodes,
  ERROR_CODE_DEFS,
  classifyError,
} from "../src/trace/errors.js";

describe("classifyError", () => {
  it("maps device-offline text to device_offline / phone-bridge", () => {
    const c = classifyError(
      'device_offline: device "sea-al00" is not registered with the phone bridge; start the phone runtime and the bridge service, then retry.',
    );
    expect(c.code).toBe(AgentErrorCodes.device_offline);
    expect(c.module).toBe("phone-bridge");
  });

  it("maps bridge task timeout to operation_timeout / phone-bridge", () => {
    const c = classifyError("task timed out after 30000 ms (device offline)");
    expect(c.code).toBe(AgentErrorCodes.operation_timeout);
    expect(c.module).toBe("phone-bridge");
  });

  it("maps MCP tool timeout to operation_timeout / mcp", () => {
    const c = classifyError(
      'mcp_tool_timeout: waited 35000 ms for device "sea-al00" to complete "get_ui_tree" (final bridge status=timeout); the device may be offline or the action hung.',
    );
    expect(c.code).toBe(AgentErrorCodes.operation_timeout);
    expect(c.module).toBe("mcp");
  });

  it("maps phone action deadline to operation_timeout / phone-action", () => {
    const c = classifyError('wait_timeout: deadline exceeded (action deadline exceeded)');
    expect(c.code).toBe(AgentErrorCodes.operation_timeout);
    expect(c.module).toBe("phone-action");
  });

  it("maps UI-tree failures to accessibility_error", () => {
    const c = classifyError("ui_tree_unavailable: no accessible root node; check that the accessibility service is running");
    expect(c.code).toBe(AgentErrorCodes.accessibility_error);
    expect(c.module).toBe("phone-action");
  });

  it("maps control lookup failures to control_not_found", () => {
    const c = classifyError("control_not_found: no matching control (text=搜索, id=null, desc=null)");
    expect(c.code).toBe(AgentErrorCodes.control_not_found);
    expect(c.module).toBe("phone-action");
  });

  it("maps screenshot pipeline failures to screenshot_error", () => {
    for (const msg of [
      "screenshot_capture_failed: no available capture API (VERIFY#6)",
      "screenshot_save_failed: captured image but no known save API available (VERIFY#7)",
      "screenshot_verify_failed: saved file could not be re-read",
    ]) {
      const c = classifyError(msg);
      expect(c.code).toBe(AgentErrorCodes.screenshot_error);
      expect(c.module).toBe("phone-action");
    }
  });

  it("maps parameter errors to invalid_params with per-layer modules", () => {
    const phone = classifyError("invalid_params: text (string) required");
    expect(phone.code).toBe(AgentErrorCodes.invalid_params);
    expect(phone.module).toBe("phone-action");

    const bridge = classifyError("invalid_device_id");
    expect(bridge.code).toBe(AgentErrorCodes.invalid_params);
    expect(bridge.module).toBe("phone-bridge");

    const coord = classifyError("coordinate_out_of_screen: (9999,0) outside recorded screen 1080x2340");
    expect(coord.code).toBe(AgentErrorCodes.invalid_params);
    expect(coord.module).toBe("phone-action");
  });

  it("maps model provider failures to model_error / model", () => {
    for (const msg of [
      "429 Too Many Requests",
      "rate limit exceeded on agnes free tier",
      "authentication_error: invalid api key",
      "model stopped: error",
    ]) {
      const c = classifyError(msg, "model");
      expect(c.code).toBe(AgentErrorCodes.model_error);
      expect(c.module).toBe("model");
    }
  });

  it("maps network failures to network_error / phone-bridge", () => {
    for (const msg of ["fetch failed", "ECONNREFUSED 192.168.5.3:8130", "ECONNRESET", "ENOTFOUND bridge.local"]) {
      const c = classifyError(msg);
      expect(c.code).toBe(AgentErrorCodes.network_error);
      expect(c.module).toBe("phone-bridge");
    }
  });

  it("maps MCP protocol failures to mcp_call_error / mcp", () => {
    const c = classifyError("JSON-RPC -32602: invalid params (callTool phone_click)");
    expect(c.code).toBe(AgentErrorCodes.mcp_call_error);
    // A -32001 request-timeout is reported as a timeout, not a protocol error:
    const c2 = classifyError("McpError: -32001 Request timed out");
    expect(c2.code).toBe(AgentErrorCodes.operation_timeout);
    expect(c.code).toBe(AgentErrorCodes.mcp_call_error);
    expect(c.module).toBe("mcp");
  });

  it("maps missing Auto.js capabilities to action_unavailable / phone-action", () => {
    for (const msg of [
      "launch_unavailable: no app-launch API available (VERIFY#17: launchApp / launch 均不可用)",
      "back_unavailable: global back() not available (VERIFY#16)",
      "input_unavailable: no text-input API available (VERIFY#15)",
    ]) {
      const c = classifyError(msg);
      expect(c.code).toBe(AgentErrorCodes.action_unavailable);
      expect(c.module).toBe("phone-action");
    }
  });

  it("maps cancellation to task_cancelled / phone-bridge", () => {
    const c = classifyError("task was cancelled by operator");
    expect(c.code).toBe(AgentErrorCodes.task_cancelled);
    expect(c.module).toBe("phone-bridge");
  });

  it("falls back to unknown_error with a module hint; empty -> empty detail", () => {
    const c = classifyError("something odd happened in the zipper", "planner");
    expect(c.code).toBe(AgentErrorCodes.unknown_error);
    expect(c.module).toBe("planner");
    expect(c.detail).toContain("zipper");
    const empty = classifyError("", "mcp");
    expect(empty.code).toBe(AgentErrorCodes.unknown_error);
    expect(empty.module).toBe("mcp");
    expect(empty.detail).toBe("");
  });

  it("truncates long details but keeps the code stable", () => {
    const c = classifyError("ECONNREFUSED " + "x".repeat(2000));
    expect(c.code).toBe(AgentErrorCodes.network_error);
    expect(c.detail.length).toBeLessThan(510);
    expect(c.detail).toMatch(/\.\.\.$/);
  });

  it("exposes the full documented code table (12 codes, no dupes)", () => {
    const codes = ERROR_CODE_DEFS.map((d) => d.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toContain(AgentErrorCodes.unknown_error);
    for (const d of ERROR_CODE_DEFS) {
      expect(d.label).toBeTruthy();
      expect(d.description).toBeTruthy();
    }
  });
});