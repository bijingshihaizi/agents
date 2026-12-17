import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

/**
 * Integration tests: a real BridgeServer on an ephemeral port, driven by
 * fetch. No mocks — the tests exercise the actual HTTP code paths.
 */
describe("BridgeServer HTTP (subtask 04 endpoints)", () => {
  let server: BridgeServer;
  let base: string;

  beforeAll(async () => {
    server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      logger: createLogger("bridge-test", { level: "error" }),
    });
    const port = await server.start();
    base = `http://127.0.0.1:${port}`;
    await register(base, "it-device");
  });

  afterAll(async () => {
    await server.close();
  });

  it("GET /health returns the liveness snapshot with taskCounts", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe("mobile-agent-bridge");
    expect(typeof body.uptimeSec).toBe("number");
    expect(typeof body.deviceCount).toBe("number");
    expect(typeof body.pendingTaskCount).toBe("number");
    const counts = body.taskCounts as Record<string, number>;
    expect(counts).toHaveProperty("pending");
    expect(counts).toHaveProperty("succeeded");
    expect(counts).toHaveProperty("timeout");
    expect(counts).toHaveProperty("cancelled");
    expect(Array.isArray(body.onlineDeviceIds)).toBe(true);
  });

  it("POST /api/devices/register accepts a device and is idempotent", async () => {
    const res = await register(base, "it-device-2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.registered).toBe(true);
    const again = await register(base, "it-device-2");
    const againBody = (await again.json()) as Record<string, unknown>;
    expect(againBody.registered).toBe(false);
  });

  it("GET /api/devices/:id/status reports registration / online / queue", async () => {
    const res = await fetch(`${base}/api/devices/it-device/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.registered).toBe(true);
    expect(body.online).toBe(true);
  });

  it("GET /api/devices/unknown/status reports registered:false", async () => {
    const res = await fetch(`${base}/api/devices/ghost/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.registered).toBe(false);
    expect(body.online).toBe(false);
  });

  it("GET /api/tasks/next without a registered device -> 403", async () => {
    const res = await fetch(`${base}/api/tasks/next?deviceId=ghost`);
    expect(res.status).toBe(403);
  });

  it("full lifecycle: assign -> started -> result (succeeded) -> dedup", async () => {
    const task = server.createTask("it-device", "echo", { message: "ping" });
    expect(task.status).toBe("pending");

    const next = await fetch(`${base}/api/tasks/next?deviceId=it-device`);
    const nextBody = (await next.json()) as { task: Record<string, unknown> | null };
    expect(nextBody.task?.taskId).toBe(task.taskId);
    expect(nextBody.task?.status).toBe("assigned");
    expect(nextBody.task?.attempts).toBe(1);
    expect((nextBody.delivery as { redelivery: boolean })?.redelivery).toBe(false);

    // second poll re-delivers the same in-flight task (at-least-once)
    const next2 = (await (await fetch(`${base}/api/tasks/next?deviceId=it-device`)).json()) as {
      task: Record<string, unknown> | null;
      delivery: { redelivery: boolean; attempts: number };
    };
    expect(next2.task?.taskId).toBe(task.taskId);
    expect(next2.delivery.redelivery).toBe(true);
    expect(next2.delivery.attempts).toBe(2);

    // phone acks start
    const st = await post(base, `/api/tasks/${task.taskId}/started`, { taskId: task.taskId });
    expect(st.status).toBe(200);
    expect(((await st.json()) as Record<string, unknown>).ok).toBe(true);

    const res = await post(base, `/api/tasks/${task.taskId}/result`, {
      taskId: task.taskId,
      success: true,
      result: { echo: "pong" },
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body.accepted).toBe(true);
    expect(body.duplicate).toBe(false);
    expect(body.evidenceOnly).toBe(false);
    expect(body.status).toBe("succeeded");

    const dup = await post(base, `/api/tasks/${task.taskId}/result`, {
      taskId: task.taskId,
      success: true,
      startedAt: "x",
      finishedAt: "x",
    });
    const dupBody = (await dup.json()) as Record<string, unknown>;
    expect(dupBody.duplicate).toBe(true);
    expect(dupBody.evidenceOnly).toBe(true);
    expect(server.store.getTask(task.taskId)?.status).toBe("succeeded");
  });

  it("unknown task id -> 404 for started / result", async () => {
    const st = await post(base, "/api/tasks/does-not-exist/started", { taskId: "does-not-exist" });
    expect(st.status).toBe(404);
    const res = await post(base, "/api/tasks/does-not-exist/result", {
      taskId: "does-not-exist",
      success: true,
      startedAt: "x",
      finishedAt: "x",
    });
    expect(res.status).toBe(404);
  });

  it("POST /api/tasks/:id/cancel cancels a pending task immediately", async () => {
    const t = server.createTask("it-device", "echo", null);
    const res = await post(base, `/api/tasks/${t.taskId}/cancel`, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.cancelled).toBe(true);
    expect(body.status).toBe("cancelled");
    expect(server.store.getTask(t.taskId)?.status).toBe("cancelled");
  });

  it("POST /api/tasks/:id/cancel soft-cancels a running task, force cancels", async () => {
    const t = server.createTask("it-device", "echo", null);
    await fetch(`${base}/api/tasks/next?deviceId=it-device`); // assign
    await post(base, `/api/tasks/${t.taskId}/started`, { taskId: t.taskId }); // running
    const soft = await post(base, `/api/tasks/${t.taskId}/cancel`, {});
    const softBody = (await soft.json()) as Record<string, unknown>;
    expect(softBody.cancelled).toBe(true);
    expect(softBody.soft).toBe(true);
    expect(server.store.getTask(t.taskId)?.status).toBe("running");

    const force = await post(base, `/api/tasks/${t.taskId}/cancel`, { force: true });
    const forceBody = (await force.json()) as Record<string, unknown>;
    expect(forceBody.cancelled).toBe(true);
    expect(forceBody.soft).toBe(false);
    expect(server.store.getTask(t.taskId)?.status).toBe("cancelled");
  });

  it("result payload must carry matching taskId and timestamps (400 otherwise)", async () => {
    const t = server.createTask("it-device", "echo", null);
    const mismatch = await post(base, `/api/tasks/${t.taskId}/result`, {
      taskId: "other",
      success: true,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    expect(mismatch.status).toBe(400);
  });

  it("wrong method on a known route -> 405 with Allow header", async () => {
    const res = await fetch(`${base}/api/devices/register`, { method: "GET" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("unknown path -> 404", async () => {
    const res = await fetch(`${base}/api/nope`);
    expect(res.status).toBe(404);
  });

  it("heartbeat refreshes device liveness", async () => {
    const res = await post(base, "/api/devices/heartbeat", { deviceId: "it-device" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.deviceId).toBe("it-device");
    expect(body.online).toBe(true);
  });
});

describe("BridgeServer token auth", () => {
  it("rejects /api/* without the token and accepts it with the token", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      token: "s3cret",
      logger: createLogger("bridge-auth-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      const noTok = await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "d" }),
      });
      expect(noTok.status).toBe(401);

      const okTok = await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MA-Token": "s3cret" },
        body: JSON.stringify({ deviceId: "d" }),
      });
      expect(okTok.status).toBe(200);

      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("BridgeServer task timeout + uncertain sweep over HTTP", () => {
  it("marks a claimed-but-unanswered task as timeout; late result is evidence-only", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      taskTimeoutMs: 80,
      deviceOfflineMs: 10_000,
      logger: createLogger("bridge-timeout-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      await register(base, "t");
      const t = server.createTask("t", "sleep", { ms: 999999 });
      await fetch(`${base}/api/tasks/next?deviceId=t`); // assign
      await new Promise((r) => setTimeout(r, 130));
      const rec = server.store.getTask(t.taskId);
      expect(rec?.status).toBe("timeout");
      // a late result still arrives after the timeout: accepted but evidence-only
      const late = await post(base, `/api/tasks/${t.taskId}/result`, {
        taskId: t.taskId,
        success: true,
        result: { echo: "late" },
        startedAt: "x",
        finishedAt: "x",
      });
      const lb = (await late.json()) as Record<string, unknown>;
      expect(lb.duplicate).toBe(true);
      expect(lb.evidenceOnly).toBe(true);
      expect(server.store.getTask(t.taskId)?.status).toBe("timeout");
    } finally {
      await server.close();
    }
  });
});

// --- helpers -------------------------------------------------------------
async function register(base: string, deviceId: string) {
  return fetch(`${base}/api/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId }),
  });
}
async function post(base: string, path: string, body: unknown) {
  return fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
