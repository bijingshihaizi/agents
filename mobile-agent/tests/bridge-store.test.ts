import { describe, it, expect } from "vitest";
import { BridgeStore } from "../src/bridge/store.js";
import type { TaskResultPayload } from "../src/bridge/types.js";

function freshStore(taskTimeoutMs = 100, deviceOfflineMs = 5000): BridgeStore {
  return new BridgeStore({ taskTimeoutMs, deviceOfflineMs });
}

function resultFor(taskId: string, over: Partial<TaskResultPayload> = {}): TaskResultPayload {
  return {
    taskId,
    success: true,
    result: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    ...over,
  };
}

describe("BridgeStore state machine", () => {
  it("registers devices and tracks heartbeats", () => {
    const s = freshStore();
    const rec = s.registerDevice({ deviceId: "d1" });
    expect(rec.deviceId).toBe("d1");
    expect(rec.registeredAt).toBeTruthy();
    expect(s.isRegistered("d1")).toBe(true);
    expect(s.isDeviceOnline("d1")).toBe(true);
    expect(s.heartbeat({ deviceId: "d1" }).online).toBe(true);
    expect(s.deviceCount()).toBe(1);
  });

  it("creates a pending task with the protocol's required fields", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", { message: "hi" });
    expect(t.taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(t.deviceId).toBe("d1");
    expect(t.action).toBe("echo");
    expect(t.params).toEqual({ message: "hi" });
    expect(t.createdAt).toBeTruthy();
    expect(t.timeoutMs).toBe(100);
    expect(t.status).toBe("pending");
  });

  it("claims a task atomically and refuses a second claim (dedup)", () => {
    const s = freshStore();
    const t = s.createTask("d1", "echo", null);
    const claim1 = s.claimTask("d1");
    const claim2 = s.claimTask("d1");
    expect(claim1?.taskId).toBe(t.taskId);
    expect(claim2).toBeNull();
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("in_progress");
    expect(after?.claimedAt).toBeTruthy();
  });

  it("never leaks one device's tasks into another device's claim", () => {
    const s = freshStore();
    const forA = s.createTask("a", "echo", null);
    const forB = s.createTask("b", "echo", null);
    const claimA = s.claimTask("a");
    expect(claimA?.taskId).toBe(forA.taskId);
    const claimB = s.claimTask("b");
    expect(claimB?.taskId).toBe(forB.taskId);
    // a's task is now in_progress; b's claim must only ever return b's task
    expect(s.getTask(claimA!.taskId)?.status).toBe("in_progress");
    expect(s.claimTask("a")).toBeNull();
  });

  it("records results: success completes, failure records the error, duplicates are idempotent", () => {
    const s = freshStore();
    const t = s.createTask("d1", "echo", null);
    s.claimTask("d1");
    const first = s.recordTaskResult(resultFor(t.taskId, { success: true, result: { echo: "hi" } }));
    expect(first.accepted).toBe(true);
    expect(first.duplicate).toBe(false);
    const after1 = s.getTask(t.taskId);
    expect(after1?.status).toBe("completed");
    expect(after1?.completedAt).toBeTruthy();
    expect(after1?.result).toEqual({ echo: "hi" });
    expect(after1?.error).toBeNull();

    const dup = s.recordTaskResult(resultFor(t.taskId, { success: false, error: "late" }));
    expect(dup.accepted).toBe(true);
    expect(dup.duplicate).toBe(true);
    const after2 = s.getTask(t.taskId);
    expect(after2?.status).toBe("completed");
    expect(after2?.result).toEqual({ echo: "hi" });
  });

  it("records a failed execution with its error message", () => {
    const s = freshStore();
    const t = s.createTask("d1", "unknown_action", null);
    s.claimTask("d1");
    const out = s.recordTaskResult(resultFor(t.taskId, { success: false, error: "unknown_action: bogus" }));
    expect(out.duplicate).toBe(false);
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("failed");
    expect(after?.error).toBe("unknown_action: bogus");
  });

  it("rejects results for unknown task ids", () => {
    const s = freshStore();
    const out = s.recordTaskResult(resultFor("nope", {}));
    expect(out.accepted).toBe(false);
    expect(out.duplicate).toBe(false);
    expect(out.task).toBeNull();
  });

  it("marks a claimed task timed_out lazily when its timeout elapses", async () => {
    const s = freshStore(60);
    const t = s.createTask("d1", "sleep", null);
    s.claimTask("d1");
    await new Promise((r) => setTimeout(r, 80));
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("timed_out");
    expect(after?.completedAt).toBeTruthy();
    expect(after?.error).toContain("timed out");
    // a timed-out task must not be claimable or completable
    expect(s.claimTask("d1")).toBeNull();
    const dup = s.recordTaskResult(resultFor(t.taskId, { success: true }));
    expect(dup.duplicate).toBe(true);
  });

  it("reports pending counts and offline devices", async () => {
    const s = freshStore(60_000, 80);
    s.registerDevice({ deviceId: "d1" });
    s.createTask("d1", "echo", null);
    expect(s.pendingTaskCount()).toBe(1);
    expect(s.isDeviceOnline("d1")).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(s.isDeviceOnline("d1")).toBe(false);
    expect(s.isDeviceOnline("ghost")).toBe(false);
  });
});