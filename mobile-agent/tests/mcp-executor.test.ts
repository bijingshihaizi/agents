/**
 * Subtask 05 — BridgeTaskExecutor tests (fake backend, no phone needed).
 *
 * Proves the MCP-layer contract that matters for the acceptance criteria:
 *   - device not registered  -> clear "device_offline" error (约束 8);
 *   - real succeeded result  -> ok=true with the phone data (约束 5/10);
 *   - real failed result     -> ok=false with the phone error;
 *   - task never finalizes   -> MCP-layer timeout + force-cancel (约束 6);
 *   - isDeviceAvailable()    -> registered AND online.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { BridgeTaskExecutor, type TaskBackend, type TaskRecord } from "../src/mcp/executor.js";

class FakeStore implements TaskBackend {
  private tasks = new Map<string, TaskRecord>();
  private n = 0;
  online = true;
  registered = true;
  /** Number of poll cycles to keep the task non-terminal before finalizing. */
  cyclesBeforeFinalize = 1;
  final: { success: boolean; result?: unknown; error?: string | null } = { success: true };

  createTask(_deviceId: string, _action: string, _params: unknown) {
    const taskId = `task-${++this.n}`;
    const rec: TaskRecord = {
      taskId,
      status: "assigned",
      result: undefined,
      error: null,
      uncertain: false,
      cancelRequested: false,
    };
    this.tasks.set(taskId, rec);
    return { ...rec };
  }
  getTask(taskId: string): TaskRecord | null {
    const t = this.tasks.get(taskId);
    if (!t) return null;
    const terminal = ["succeeded", "failed", "timeout", "cancelled"].includes(t.status);
    if (!terminal && this.cyclesBeforeFinalize <= 0) {
      t.status = this.final.success ? "succeeded" : "failed";
      t.result = this.final.success ? (this.final.result ?? null) : null;
      t.error = this.final.success ? null : (this.final.error ?? "action failed");
      t.uncertain = false;
    }
    this.cyclesBeforeFinalize -= 1;
    return { ...t };
  }
  isRegistered(_d: string) {
    return this.registered;
  }
  isDeviceOnline(_d: string) {
    return this.online;
  }
  cancelTask(taskId: string, _o?: { force?: boolean }) {
    const t = this.tasks.get(taskId);
    if (t && !["succeeded", "failed", "timeout", "cancelled"].includes(t.status)) {
      t.status = "cancelled";
      t.cancelRequested = true;
    }
    return { cancelled: t !== undefined };
  }
}

describe("BridgeTaskExecutor", () => {
  let store: FakeStore;
  const exec = (o?: { toolTimeoutMs?: number }): BridgeTaskExecutor =>
    new BridgeTaskExecutor({
      backend: store,
      deviceId: "sea-al00",
      taskTimeoutMs: 500,
      pollIntervalMs: 5,
      toolTimeoutMs: o?.toolTimeoutMs,
    });

  beforeEach(() => {
    store = new FakeStore();
  });

  it("resolves ok with the phone data on a real succeeded result", async () => {
    store.cyclesBeforeFinalize = 2;
    store.final = { success: true, result: { waitedMs: 1000 } };
    const out = await exec().submit({ action: "wait", params: { ms: 1000 } });
    expect(out.ok).toBe(true);
    expect(out.status).toBe("succeeded");
    expect(out.data).toEqual({ waitedMs: 1000 });
    expect(out.error).toBeNull();
    expect(out.taskId).toMatch(/^task-/);
  });

  it("resolves ok=false with the phone error on a real failed result", async () => {
    store.cyclesBeforeFinalize = 1;
    store.final = { success: false, error: "swipe_unavailable: global swipe() not available" };
    const out = await exec().submit({ action: "swipe", params: { fromX: 1, fromY: 1, toX: 2, toY: 2 } });
    expect(out.ok).toBe(false);
    expect(out.status).toBe("failed");
    expect(out.error).toContain("swipe_unavailable");
    expect(out.data).toBeNull();
  });

  it("reports a clear device_offline error when the device is not registered", async () => {
    store.registered = false;
    const out = await exec().submit({ action: "back", params: {} });
    expect(out.ok).toBe(false);
    expect(out.status).toBe("offline");
    expect(out.error).toContain("device_offline");
    expect(out.error).toContain("sea-al00");
  });

  it("times out and force-cancels when the task never finalizes", async () => {
    store.cyclesBeforeFinalize = 1_000_000; // never finalizes inside the small budget
    const out = await exec({ toolTimeoutMs: 150 }).submit({ action: "wait", params: { ms: 60000 } });
    expect(out.ok).toBe(false);
    expect(out.status).toBe("cancelled"); // the forced cancel drives the terminal state
    expect(out.error).toContain("mcp_tool_timeout");
    expect(out.error).toContain("sea-al00");
  });

  it("isDeviceAvailable() reflects registered AND online", () => {
    expect(exec().isDeviceAvailable()).toBe(true);
    store.online = false;
    expect(exec().isDeviceAvailable()).toBe(false);
    store.online = true;
    store.registered = false;
    expect(exec().isDeviceAvailable()).toBe(false);
  });
});
