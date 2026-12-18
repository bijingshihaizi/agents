
/**
 * Subtask 11 — Bridge security & audit wiring tests.
 *
 * A real BridgeServer on an ephemeral port (no mocks for the HTTP path):
 *   - a wrong/missing token is rejected (401) and written to the audit log
 *     as token.rejected — the token value itself is never persisted;
 *   - invalid parameter payloads are rejected (400) and audited as
 *     param.rejected;
 *   - device registration and task dispatch/cancel are audited;
 *   - unregistered devices cannot claim tasks (403).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BridgeServer } from "../src/bridge/server.js";
import { createLogger } from "../src/logger/index.js";
import { AuditRecorder } from "../src/security/audit.js";

describe("BridgeServer security + audit (subtask 11)", () => {
  let server: BridgeServer;
  let base: string;
  let dir: string;
  let audit: AuditRecorder;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "ma-sec-bridge-"));
    audit = new AuditRecorder({ file: path.join(dir, "bridge-audit.jsonl"), secrets: ["s3cret-token"] });
    server = new BridgeServer({
      host: "127.0.0.1",
      port: 0,
      token: "s3cret-token",
      logger: createLogger("bridge-sec-test", { level: "error" }),
      audit,
    });
    const port = await server.start();
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const authHeaders = { "Content-Type": "application/json", "X-MA-Token": "s3cret-token" };

  it("rejects a wrong token with 401 and audits token.rejected (never the value)", async () => {
    const wrong = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MA-Token": "not-the-token" },
      body: JSON.stringify({ deviceId: "d1" }),
    });
    expect(wrong.status).toBe(401);
    const noTok = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "d1" }),
    });
    expect(noTok.status).toBe(401);
    const events = AuditRecorder.loadFile(audit.filePath!);
    const rejected = events.filter((e) => e.kind === "token.rejected");
    expect(rejected.length).toBe(2);
    // The secret must not be persisted anywhere in the audit file.
    const raw = AuditRecorder.loadFile(audit.filePath!).map((e) => JSON.stringify(e)).join("\n");
    expect(raw).not.toContain("s3cret-token");
  });

  it("audits a valid device registration as device.registered", async () => {
    const res = await fetch(`${base}/api/devices/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceId: "d1" }),
    });
    expect(res.status).toBe(200);
    const events = AuditRecorder.loadFile(audit.filePath!).filter((e) => e.kind === "device.registered");
    expect(events.length).toBe(1);
    expect(events[0].detail?.deviceId).toBe("d1");
  });

  it("rejects malformed /api payloads and audits param.rejected", async () => {
    // (a) a known-but-terminal task + non-boolean success => 400 invalid_success
    const created = server.createTask("d1", "wait", { ms: 10 });
    // finish it so the late request is a real terminal-state case first:
    await fetch(`${base}/api/tasks/${created.taskId}/cancel`, { method: "POST", headers: authHeaders, body: JSON.stringify({ force: true }) });
    const badSuccess = await fetch(`${base}/api/tasks/${created.taskId}/result`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ taskId: created.taskId, success: "yes", startedAt: 1, finishedAt: 2 }),
    });
    // the store accepts a late result on a terminal task (evidence-only), but the
    // HTTP layer rejects a non-boolean success BEFORE touching the store:
    expect(badSuccess.status).toBe(400);
    const body = (await badSuccess.json()) as Record<string, unknown>;
    expect(body.error).toBe("invalid_success");
    const p1 = AuditRecorder.loadFile(audit.filePath!).filter((e) => e.kind === "param.rejected");
    expect(p1[p1.length - 1].detail?.error).toBe("invalid_success");

    // (b) a completely unknown task id => 404 unknown_task (store refuses it)
    const unknown = await fetch(`${base}/api/tasks/ghost-task/result`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ taskId: "ghost-task", success: true, startedAt: 1, finishedAt: 2 }),
    });
    expect(unknown.status).toBe(404);

    // (c) parameter rules are unit-tested centrally (tests/security-param-validation.ts);
    // the audit log must show at least one param.rejected record now.
    expect(p1.length).toBeGreaterThanOrEqual(1);
  });
  it("unregistered devices cannot claim tasks (403)", async () => {
    const res = await fetch(`${base}/api/tasks/next?deviceId=ghost`, { headers: authHeaders });
    expect(res.status).toBe(403);
  });

  it("audits task dispatch and cancellation", async () => {
    // d1 is registered (from the device.registered test). Create a task, claim it, cancel it.
    const baseline = AuditRecorder.loadFile(audit.filePath!);
    const beforeDispatch = baseline.filter((e) => e.kind === "task.dispatched").length;
    const beforeCancel = baseline.filter((e) => e.kind === "task.cancel_requested" || e.kind === "task.cancelled").length;
    const created = server.createTask("d1", "wait", { ms: 10 });
    const claimed = await fetch(`${base}/api/tasks/next?deviceId=d1`, { headers: authHeaders });
    expect(claimed.status).toBe(200);
    const cancel = await fetch(`${base}/api/tasks/${created.taskId}/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ force: false, reason: "operator stop" }),
    });
    expect(cancel.status).toBe(200);
    const events = AuditRecorder.loadFile(audit.filePath!);
    const dispatched = events.filter((e) => e.kind === "task.dispatched");
    expect(dispatched.length).toBe(beforeDispatch + 1);
    expect(dispatched[dispatched.length - 1].taskId).toBe(created.taskId);
    const cancelEvents = events.filter((e) => e.kind === "task.cancel_requested" || e.kind === "task.cancelled");
    expect(cancelEvents.length).toBe(beforeCancel + 1);
    expect(cancelEvents[cancelEvents.length - 1].detail?.reason).toBe("operator stop");
  });
});

