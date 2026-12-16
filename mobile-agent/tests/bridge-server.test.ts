import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";

/**
 * Integration tests: a real BridgeServer on an ephemeral port, driven by
 * fetch. No mocks — the tests exercise the actual HTTP code paths.
 */
describe("BridgeServer HTTP", () => {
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
  });

  afterAll(async () => {
    await server.close();
  });

  it("GET /health returns the liveness snapshot", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe("mobile-agent-bridge");
    expect(typeof body.uptimeSec).toBe("number");
    expect(typeof body.deviceCount).toBe("number");
    expect(typeof body.pendingTaskCount).toBe("number");
  });

  it("POST /api/devices/register accepts a device and is idempotent", async () => {
    const res = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "it-device" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.registered).toBe(true);

    const again = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "it-device" }),
    });
    const againBody = (await again.json()) as Record<string, unknown>;
    expect(againBody.ok).toBe(true);
    expect(againBody.registered).toBe(false);
  });

  it("rejects a register call with an invalid deviceId (400)", async () => {
    const res = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("GET /api/tasks/next without a registered device -> 403", async () => {
    const res = await fetch(`${base}/api/tasks/next?deviceId=ghost`);
    expect(res.status).toBe(403);
  });

  it("full task lifecycle: create -> claim -> result -> 404 on unknown id", async () => {
    const task = server.createTask("it-device", "echo", { message: "ping" });

    // no task? it is a brand-new one
    const next = await fetch(`${base}/api/tasks/next?deviceId=it-device`);
    expect(next.status).toBe(200);
    const nextBody = (await next.json()) as { task: { taskId: string } | null };
    expect(nextBody.task?.taskId).toBe(task.taskId);

    // second claim must be empty (dedup)
    const next2 = (await (await fetch(`${base}/api/tasks/next?deviceId=it-device`)).json()) as {
      task: unknown;
    };
    expect(next2.task).toBeNull();

    // result accepted
    const res = await fetch(`${base}/api/tasks/${task.taskId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: task.taskId,
        success: true,
        result: { echo: "pong" },
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.accepted).toBe(true);
    expect(body.duplicate).toBe(false);

    // duplicate result is flagged, not an error
    const dup = await fetch(`${base}/api/tasks/${task.taskId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: task.taskId,
        success: true,
        result: null,
        error: null,
        startedAt: "x",
        finishedAt: "x",
      }),
    });
    expect(dup.status).toBe(200);
    expect(((await dup.json()) as Record<string, unknown>).duplicate).toBe(true);

    // unknown task id -> 404
    const unknown = await fetch(`${base}/api/tasks/does-not-exist/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "does-not-exist",
        success: true,
        startedAt: "x",
        finishedAt: "x",
      }),
    });
    expect(unknown.status).toBe(404);

    // task is completed and the store reflects it
    const final = server.store.getTask(task.taskId);
    expect(final?.status).toBe("completed");
    expect(final?.result).toEqual({ echo: "pong" });
  });

  it("result payload must carry matching taskId and timestamps (400 otherwise)", async () => {
    const t = server.createTask("it-device", "echo", null);
    const mismatch = await fetch(`${base}/api/tasks/${t.taskId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "other",
        success: true,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      }),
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
    const res = await fetch(`${base}/api/devices/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "it-device" }),
    });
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

      const wrongTok = await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MA-Token": "bad" },
        body: JSON.stringify({ deviceId: "d" }),
      });
      expect(wrongTok.status).toBe(401);

      const okTok = await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MA-Token": "s3cret" },
        body: JSON.stringify({ deviceId: "d" }),
      });
      expect(okTok.status).toBe(200);

      // /health stays open even under token mode
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("BridgeServer task timeout sweep over HTTP", () => {
  it("marks a claimed-but-unanswered task as timed_out", async () => {
    const server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      taskTimeoutMs: 80,
      logger: createLogger("bridge-timeout-test", { level: "error" }),
    });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      await fetch(`${base}/api/devices/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "t" }),
      });
      const t = server.createTask("t", "sleep", { ms: 999999 });
      await fetch(`${base}/api/tasks/next?deviceId=t`); // claim it
      await new Promise((r) => setTimeout(r, 120));
      const res = await fetch(`${base}/api/tasks/next?deviceId=t`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { task: unknown };
      expect(body.task).toBeNull(); // nothing pending left
      const rec = server.store.getTask(t.taskId);
      expect(rec?.status).toBe("timed_out");
    } finally {
      await server.close();
    }
  });
});