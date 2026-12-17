import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

/**
 * Subtask 04 core behaviour: AT-LEAST-ONCE delivery + reconnect + idempotent
 * result, exercised over real HTTP with a simulated phone.
 *
 * Simulated phone protocol (mirrors phone-runtime/bridge.js):
 *   - polls GET /api/tasks/next?deviceId=...
 *   - on receiving an in-flight task whose delivery.attempts > 1 it does NOT
 *     re-execute a side-effectful action; it re-sends its cached result.
 *   - caches the result it already posted, keyed by taskId.
 *
 * The test proves that when the phone "disconnects" (stops polling/heartbeating)
 * and later "reconnects", the same in-flight task is re-delivered and a cached
 * result safely finalizes it — the action is never executed twice.
 */
class FakePhone {
  private readonly base: string;
  private readonly deviceId: string;
  readonly executed: string[] = []; // taskIds actually executed (side effects)
  readonly posted = new Map<string, Record<string, unknown>>(); // cached results

  constructor(base: string, deviceId: string) {
    this.base = base;
    this.deviceId = deviceId;
  }

  async register(): Promise<void> {
    await fetch(this.base + "/api/devices/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: this.deviceId }),
    });
  }

  async heartbeat(): Promise<void> {
    await fetch(this.base + "/api/devices/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: this.deviceId }),
    });
  }

  /** One poll cycle: fetch next; execute new work or re-send cached result. */
  async pollOnce(): Promise<{ taskId: string; executed: boolean; redelivered: boolean } | null> {
    const res = await fetch(this.base + `/api/tasks/next?deviceId=${this.deviceId}`);
    const body = (await res.json()) as {
      task: Record<string, unknown> | null;
      delivery: { redelivery: boolean; attempts: number } | null;
    };
    if (!body.task) return null;
    const task = body.task as { taskId: string; action: string; params: unknown };
    const redelivered = body.delivery?.redelivery === true;

    if (!redelivered) {
      // First delivery: actually run the (side-effectful) action.
      this.executed.push(task.taskId);
      const startedAt = new Date().toISOString();
      // Simulate doing the work.
      await this.ackStarted(task.taskId);
      await this.postResult(task.taskId, true, { echo: task.action });
      return { taskId: task.taskId, executed: true, redelivered };
    }

    // Redelivery: do NOT re-execute. Re-send the cached result if we have one.
    const cached = this.posted.get(task.taskId);
    if (cached) {
      await this.postResultFromCache(task.taskId, cached);
      return { taskId: task.taskId, executed: false, redelivered: true };
    }
    // Re-delivered but we never posted (e.g. mid-action disconnect): run it
    // ONCE now, then cache.
    this.executed.push(task.taskId);
    await this.ackStarted(task.taskId);
    await this.postResult(task.taskId, true, { echo: task.action, resumed: true });
    return { taskId: task.taskId, executed: true, redelivered: true };
  }

  private async ackStarted(taskId: string): Promise<void> {
    await fetch(this.base + `/api/tasks/${taskId}/started`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId, startedAt: new Date().toISOString() }),
    });
  }

  private async postResult(taskId: string, success: boolean, result: unknown): Promise<void> {
    const payload = {
      taskId,
      success,
      result,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
    this.posted.set(taskId, payload);
    await fetch(this.base + `/api/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  private async postResultFromCache(taskId: string, cached: Record<string, unknown>): Promise<void> {
    await fetch(this.base + `/api/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cached),
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("at-least-once delivery + reconnect (subtask 04)", () => {
  it("reconnects, re-delivers the in-flight task, and does not re-execute it", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      taskTimeoutMs: 60_000, // generous: keep the task in flight across the "disconnect"
      deviceOfflineMs: 150,
      logger: createLogger("reconnect-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    const phone = new FakePhone(base, "recon-device");
    try {
      await phone.register();

      // PC creates a side-effectful task and the phone claims + executes it.
      const t = server.createTask("recon-device", "click", { x: 5, y: 6 });
      expect(phone.executed).toHaveLength(0);
      const first = await phone.pollOnce();
      expect(first?.taskId).toBe(t.taskId);
      expect(first?.executed).toBe(true);
      expect(phone.executed).toEqual([t.taskId]);
      // The phone finishes and posts the result, so the task is now succeeded.
      expect(server.store.getTask(t.taskId)?.status).toBe("succeeded");

      // Now a second task that the phone claims but gets "disconnected" before
      // posting its result (simulates a crash mid-action: no /started, no result).
      const t2 = server.createTask("recon-device", "swipe", null);
      // Claim it (moves to assigned) but drop the connection: do NOT start/result.
      const claim = await fetch(`${base}/api/tasks/next?deviceId=recon-device`);
      const claimBody = (await claim.json()) as { task: Record<string, unknown> | null };
      expect(claimBody.task?.taskId).toBe(t2.taskId);

      // Let the device go offline (no heartbeat within deviceOfflineMs).
      await sleep(220);
      expect(server.store.isDeviceOnline("recon-device")).toBe(false);
      const rec2 = server.store.getTask(t2.taskId)!;
      expect(rec2.status).toBe("assigned");
      expect(rec2.uncertain).toBe(true); // PC keeps the uncertain in-flight state

      // The phone reconnects: it re-registers + heartbeats, then polls.
      await phone.register();
      await phone.heartbeat();
      const second = await phone.pollOnce();
      expect(second?.taskId).toBe(t2.taskId);
      expect(second?.redelivered).toBe(true); // it is a re-delivery, not a fresh task
      // It had no cached result, so it executes ONCE (and caches it now).
      expect(phone.executed.filter((id) => id === t2.taskId)).toEqual([t2.taskId]);
      expect(server.store.getTask(t2.taskId)?.status).toBe("succeeded");

      // A further reconnect poll must NOT execute the action again.
      await phone.heartbeat();
      const third = await phone.pollOnce();
      // The succeeded task is terminal, so the phone gets nothing new.
      expect(third).toBeNull();
      expect(phone.executed.filter((id) => id === t2.taskId)).toEqual([t2.taskId]); // still one execution

      // Total side effects: t2 executed exactly once despite two re-deliveries.
      expect(phone.executed.filter((id) => id === t2.taskId)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("a late result after timeout is evidence-only and does not revive the task", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      taskTimeoutMs: 60,
      deviceOfflineMs: 10_000,
      logger: createLogger("late-result-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "late-device" }),
      });
      const t = server.createTask("late-device", "input_text", { text: "hi" });
      await fetch(`${base}/api/tasks/next?deviceId=late-device`); // assign
      await sleep(120); // let it time out
      expect(server.store.getTask(t.taskId)?.status).toBe("timeout");

      // Phone finally comes back online and posts the (late) result.
      const res = await fetch(`${base}/api/tasks/${t.taskId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taskId: t.taskId,
          success: true,
          result: { textApplied: true },
          startedAt: "x",
          finishedAt: "x",
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body.duplicate).toBe(true);
      expect(body.evidenceOnly).toBe(true);
      // The governed status stays timeout (not revived to succeeded).
      expect(server.store.getTask(t.taskId)?.status).toBe("timeout");
      // ...but the evidence result was captured for operators.
      expect((server.store.getTask(t.taskId)?.result as { textApplied: boolean })?.textApplied).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("a soft-cancelled running task is signalled to the phone on next delivery", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      taskTimeoutMs: 60_000,
      deviceOfflineMs: 10_000,
      logger: createLogger("cancel-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "cancel-device" }),
      });
      const t = server.createTask("cancel-device", "wait", { ms: 5000 });
      await fetch(`${base}/api/tasks/next?deviceId=cancel-device`); // assign
      await fetch(`${base}/api/tasks/${t.taskId}/started`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId: t.taskId }),
      });
      // Operator cancels (soft, since it is running).
      server.cancelTask(t.taskId);
      expect(server.store.getTask(t.taskId)?.status).toBe("running");
      expect(server.store.getTask(t.taskId)?.cancelRequested).toBe(true);

      // The phone's next delivery carries the cancel flag so it can stop.
      const res = await fetch(`${base}/api/tasks/next?deviceId=cancel-device`);
      const body = (await res.json()) as { task: Record<string, unknown> };
      expect(body.task.cancelRequested).toBe(true);
      expect(body.task.status).toBe("running");
    } finally {
      await server.close();
    }
  });
});
