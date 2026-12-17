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

describe("BridgeStore state machine (subtask 04 statuses)", () => {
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
    expect(t.assignedAt).toBeNull();
    expect(t.attempts).toBe(0);
    expect(t.uncertain).toBe(false);
    expect(t.cancelRequested).toBe(false);
  });

  it("claims a task atomically: pending -> assigned, refuses a second new claim", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", null);
    const claim1 = s.claimTask("d1");
    expect(claim1?.taskId).toBe(t.taskId);
    expect(claim1?.status).toBe("assigned");
    expect(claim1?.attempts).toBe(1);
    // The in-flight task is re-delivered (at-least-once), not a new one.
    const claim2 = s.claimTask("d1");
    expect(claim2?.taskId).toBe(t.taskId);
    expect(claim2?.attempts).toBe(2);
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("assigned");
    expect(after?.assignedAt).toBeTruthy();
  });

  it("markTaskStarted drives assigned -> running", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", null);
    s.claimTask("d1");
    const out = s.markTaskStarted({ taskId: t.taskId });
    expect(out.ok).toBe(true);
    expect(out.status).toBe("running");
    const rec = s.getTask(t.taskId);
    expect(rec?.status).toBe("running");
    expect(rec?.startedAt).toBeTruthy();
  });

  it("results: success -> succeeded, failure -> failed, duplicates are idempotent", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    const first = s.recordTaskResult(resultFor(t.taskId, { success: true, result: { echo: "hi" } }));
    expect(first.accepted).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.evidenceOnly).toBe(false);
    expect(first.status).toBe("succeeded");
    const after1 = s.getTask(t.taskId);
    expect(after1?.status).toBe("succeeded");
    expect(after1?.result).toEqual({ echo: "hi" });
    expect(after1?.error).toBeNull();

    const dup = s.recordTaskResult(resultFor(t.taskId, { success: false, error: "late" }));
    expect(dup.accepted).toBe(true);
    expect(dup.duplicate).toBe(true);
    expect(dup.evidenceOnly).toBe(true);
    const after2 = s.getTask(t.taskId);
    expect(after2?.status).toBe("succeeded");
    expect(after2?.result).toEqual({ echo: "hi" });
  });

  it("records a failed execution with its error message", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "unknown_action", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    const out = s.recordTaskResult(resultFor(t.taskId, { success: false, error: "unknown_action: bogus" }));
    expect(out.duplicate).toBe(false);
    expect(out.status).toBe("failed");
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("failed");
    expect(after?.error).toBe("unknown_action: bogus");
  });

  it("a result while still assigned promotes to running then finalizes", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", null);
    s.claimTask("d1");
    // no /started call; result arrives directly (phone executed without ack).
    const out = s.recordTaskResult(resultFor(t.taskId, { success: true }));
    expect(out.status).toBe("succeeded");
    expect(out.duplicate).toBe(false);
  });

  it("rejects results for unknown task ids", () => {
    const s = freshStore();
    const out = s.recordTaskResult(resultFor("nope", {}));
    expect(out.accepted).toBe(false);
    expect(out.duplicate).toBe(false);
    expect(out.evidenceOnly).toBe(false);
    expect(out.status).toBeNull();
    expect(out.task).toBeNull();
  });

  it("marks an in-flight task timeout lazily when its timeout elapses", async () => {
    const s = freshStore(60, 5000);
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "sleep", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    await new Promise((r) => setTimeout(r, 90));
    const after = s.getTask(t.taskId);
    expect(after?.status).toBe("timeout");
    expect(after?.completedAt).toBeTruthy();
    expect(after?.error).toContain("timed out");
    // a timed-out task is terminal: re-claim re-delivers nothing new, result
    // is evidence-only.
    const re = s.claimTask("d1");
    expect(re).toBeNull();
    const dup = s.recordTaskResult(resultFor(t.taskId, { success: true }));
    expect(dup.duplicate).toBe(true);
    expect(dup.evidenceOnly).toBe(true);
    expect(s.getTask(t.taskId)?.status).toBe("timeout");
  });

  it("cancels pending and assigned tasks immediately", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t1 = s.createTask("d1", "echo", null);
    s.registerDevice({ deviceId: "d2" });
    const t2 = s.createTask("d2", "echo", null);
    s.claimTask("d2");
    const r1 = s.cancelTask(t1.taskId);
    expect(r1.cancelled).toBe(true);
    expect(r1.soft).toBe(false);
    expect(r1.status).toBe("cancelled");
    const r2 = s.cancelTask(t2.taskId);
    expect(r2.cancelled).toBe(true);
    expect(r2.soft).toBe(false);
    expect(r2.status).toBe("cancelled");
    expect(s.getTask(t1.taskId)?.status).toBe("cancelled");
    // terminal: a second cancel is a no-op
    const again = s.cancelTask(t1.taskId);
    expect(again.cancelled).toBe(false);
    expect(again.status).toBe("cancelled");
    // a cancelled task is no longer claimable
    expect(s.claimTask("d1")).toBeNull();
  });

  it("soft-cancels a running task; force cancels it", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "echo", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    const soft = s.cancelTask(t.taskId);
    expect(soft.cancelled).toBe(true);
    expect(soft.soft).toBe(true);
    // status stays running until forced; cancelRequested is set for the phone
    expect(s.getTask(t.taskId)?.status).toBe("running");
    expect(s.getTask(t.taskId)?.cancelRequested).toBe(true);
    const force = s.cancelTask(t.taskId, { force: true });
    expect(force.cancelled).toBe(true);
    expect(force.soft).toBe(false);
    expect(s.getTask(t.taskId)?.status).toBe("cancelled");
  });

  it("re-delivers an in-flight task after the device reconnects (at-least-once)", async () => {
    const s = freshStore(10_000, 50);
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "click", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    // let the device go offline (no heartbeat within deviceOfflineMs=50)
    await new Promise((r) => setTimeout(r, 70));
    expect(s.isDeviceOnline("d1")).toBe(false);
    // task is still in flight (not timed out) but flagged uncertain
    expect(s.getTask(t.taskId)?.status).toBe("running");
    expect(s.getTask(t.taskId)?.uncertain).toBe(true);
    // the phone reconnects and polls again: its in-flight task is re-delivered
    s.heartbeat({ deviceId: "d1" });
    const redeliver = s.claimTask("d1");
    expect(redeliver?.taskId).toBe(t.taskId);
    expect(redeliver?.attempts).toBe(2);
    expect(redeliver?.status).toBe("running");
    // reconnect cleared the uncertainty on the next successful sweep-with-heartbeat?
    // (uncertain only clears on a final result, not on heartbeat, so it stays true
    // until the result lands.)
  });

  it("flags an in-flight task uncertain when its device goes offline", () => {
    const s = freshStore(10_000, 40);
    s.registerDevice({ deviceId: "d1" });
    const t = s.createTask("d1", "click", null);
    s.claimTask("d1");
    s.markTaskStarted({ taskId: t.taskId });
    expect(s.getTask(t.taskId)?.uncertain).toBe(false);
    // let the device go offline, then read -> sweep flags uncertain
    return new Promise<void>((resolve) => setTimeout(() => {
      const rec = s.getTask(t.taskId)!;
      expect(rec.status).toBe("running");
      expect(rec.uncertain).toBe(true);
      resolve();
    }, 70));
  });

  it("reports pending counts, status counts and offline devices", async () => {
    const s = freshStore(60_000, 80);
    s.registerDevice({ deviceId: "d1" });
    s.createTask("d1", "echo", null);
    expect(s.pendingTaskCount()).toBe(1);
    expect(s.isDeviceOnline("d1")).toBe(true);
    const counts = s.countByStatus();
    expect(counts.pending).toBe(1);
    expect(counts.succeeded).toBe(0);
    await new Promise((r) => setTimeout(r, 110));
    expect(s.isDeviceOnline("d1")).toBe(false);
    expect(s.isDeviceOnline("ghost")).toBe(false);
  });

  it("listTasks filters by status and device", () => {
    const s = freshStore();
    s.registerDevice({ deviceId: "d1" });
    s.registerDevice({ deviceId: "d2" });
    const a = s.createTask("d1", "echo", null);
    const b = s.createTask("d2", "echo", null);
    s.claimTask("d1");
    s.claimTask("d2");
    s.markTaskStarted({ taskId: a.taskId });
    s.markTaskStarted({ taskId: b.taskId });
    s.recordTaskResult(resultFor(a.taskId, { success: true }));
    const byStatus = s.listTasks({ status: "succeeded" });
    expect(byStatus.map((t) => t.taskId)).toEqual([a.taskId]);
    const byDevice = s.listTasks({ deviceId: "d2" });
    expect(byDevice.map((t) => t.taskId)).toEqual([b.taskId]);
    expect(byDevice[0]!.status).toBe("running");
  });
});


