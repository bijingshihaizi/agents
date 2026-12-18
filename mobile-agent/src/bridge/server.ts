/**
 * Phone Bridge HTTP service (computer side) — subtask 04, evolution of 02.
 *
 * Plain `node:http`, zero new runtime dependencies. Endpoints:
 *
 *   GET  /health                          -> liveness + queue + status counts
 *   POST /api/devices/register            -> { deviceId }
 *   POST /api/devices/heartbeat           -> { deviceId }
 *   GET  /api/devices/:id/status          -> device online / queued-task view
 *   GET  /api/tasks/next?deviceId=...     -> { task | null, delivery }
 *   POST /api/tasks/:taskId/started       -> phone start acknowledgement
 *   POST /api/tasks/:taskId/cancel        -> operator/agent cancel
 *   POST /api/tasks/:taskId/result        -> { accepted, duplicate, status }
 *
 * Subtask 04 additions:
 *  - delivery payload on /api/tasks/next carries `attempts`, `status`,
 *    `uncertain`, `cancelRequested` so a reconnecting phone can apply
 *    idempotency (skip re-execution of a side-effectful action it already
 *    finished) and honour a soft cancel.
 *  - /api/tasks/:id/started drives the assigned -> running transition.
 *  - /api/tasks/:id/cancel drives cancellation (soft for running unless force).
 *  - /api/devices/:id/status and the /health `taskCounts` give operators an
 *    online/offline and queue view.
 *
 * Security / robustness rules from the subtask book (carried from 02):
 *   - bind host & port come from config (MA_BRIDGE_HOST / MA_BRIDGE_PORT),
 *     never hardcoded;
 *   - when MA_ACCESS_TOKEN is set, every /api/* request must carry the
 *     matching X-MA-Token header, else 401 (/health stays open);
 *   - request bodies are capped at 64 KiB, JSON-only;
 *   - wrong method -> 405 (with Allow), unknown path -> 404;
 *   - dedup + at-least-once delivery is enforced by the store (see store.ts),
 *    so a task is never executed twice.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createLogger, type Logger } from "../logger/index.js";
import { BridgeStore, type CancelResult } from "./store.js";
import type {
  DeviceStatusResponse,
  HeartbeatPayload,
  RegisterPayload,
  TaskRecord,
  TaskResultPayload,
  TaskStartPayload,
} from "./types.js";
import { isTaskStatus, type TaskStatus } from "./state-machine.js";
import { verifyToken } from "../security/tokens.js";
import type { AuditRecorder } from "../security/audit.js";

const MAX_BODY_BYTES = 64 * 1024;
const DEVICE_ID_MAX = 128;
const TASK_ID_MAX = 128;

export interface BridgeServerOptions {
  host: string;
  port: number;
  /** Optional shared token; when empty, /api/* is open on the trusted LAN. */
  token?: string;
  taskTimeoutMs?: number;
  deviceOfflineMs?: number;
  store?: BridgeStore;
  logger?: Logger;
  /**
   * Subtask 11: optional operation audit recorder. Events recorded:
   * token.rejected, param.rejected, device.registered, task.dispatched,
   * task.cancel_requested / task.cancelled. Secrets are masked in-file.
   */
  audit?: AuditRecorder;
}

interface RouteContext {
  store: BridgeStore;
  token: string;
  startedAt: number;
  logger: Logger;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(JSON.stringify(body));
  }
}

function isNonEmptyString(v: unknown, max = 1024): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

/** startedAt/finishedAt may be ISO-8601 strings or epoch milliseconds. */
function isTimestamp(v: unknown): boolean {
  return (
    (typeof v === "string" && v.length > 0 && v.length < 64) ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/**
 * Build the delivery payload handed to the phone. The phone needs more than
 * the protocol BridgeTask for idempotency: attempts (has it seen this task
 * before?) and cancelRequested (must it stop?).
 */
function buildDelivery(rec: TaskRecord): Record<string, unknown> {
  const {
    taskId,
    deviceId,
    action,
    params,
    createdAt,
    timeoutMs,
    status,
    uncertain,
    cancelRequested,
    attempts,
  } = rec;
  return {
    task: {
      taskId,
      deviceId,
      action,
      params,
      createdAt,
      timeoutMs,
      status,
      uncertain,
      cancelRequested,
      attempts,
    },
    delivery: {
      deliveredAt: new Date().toISOString(),
      attempts,
      /** true when this delivery is a re-delivery of an in-flight task. */
      redelivery: attempts > 1,
    },
  };
}

export class BridgeServer {
  readonly store: BridgeStore;
  private readonly opts: BridgeServerOptions;
  private readonly logger: Logger;
  private server: http.Server | null = null;
  private readonly startedAt = Date.now();

  constructor(opts: BridgeServerOptions) {
    this.opts = opts;
    this.store = opts.store ?? new BridgeStore({
      taskTimeoutMs: opts.taskTimeoutMs ?? 30_000,
      deviceOfflineMs: opts.deviceOfflineMs ?? 30_000,
    });
    this.logger = opts.logger ?? createBridgeLogger();
  }

  /** Start listening; resolves with the actual bound port (useful for tests). */
  async start(): Promise<number> {
    if (this.server) throw new Error("BridgeServer already started");
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, this.opts.host, () => {
        this.server!.removeListener("error", reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    this.logger.info("phone bridge listening", { host: this.opts.host, port: addr.port });
    return addr.port;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    this.logger.info("phone bridge closed");
  }

  /** Actual bound port once start() has resolved. */
  boundPort(): number | null {
    if (!this.server) return null;
    const a = this.server.address();
    return a ? (a as AddressInfo).port : null;
  }

  /** Service-side task creation hook; Agent/MCP layers create work through this. */
  createTask(deviceId: string, action: string, params: unknown) {
    return this.store.createTask(deviceId, action, params);
  }

  /** Operator/agent cancel hook. */
  cancelTask(taskId: string, opts?: { force?: boolean }): CancelResult {
    return this.store.cancelTask(taskId, opts);
  }

  private healthSnapshot() {
    const counts = this.store.countByStatus();
    return {
      ok: true,
      service: "mobile-agent-bridge",
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      deviceCount: this.store.deviceCount(),
      pendingTaskCount: this.store.pendingTaskCount(),
      taskCounts: {
        pending: counts.pending,
        assigned: counts.assigned,
        running: counts.running,
        succeeded: counts.succeeded,
        failed: counts.failed,
        timeout: counts.timeout,
        cancelled: counts.cancelled,
      } as Record<TaskStatus, number>,
      onlineDeviceIds: this.store.listDeviceIds().filter((id) => this.store.isDeviceOnline(id)),
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();
    const log = (finalStatus: number) => {
      this.logger.debug("request", {
        method,
        path: url.pathname,
        status: finalStatus,
        ms: Date.now() - started,
      });
    };

    try {
      const send = (code: number, body: unknown): void => {
        const payload = typeof body === "string" ? body : JSON.stringify(body);
        res.writeHead(code, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        });
        res.end(payload);
      };

      if (url.pathname === "/health" && method === "GET") {
        send(200, this.healthSnapshot());
        return log(200);
      }

      if (url.pathname.startsWith("/api/")) {
        const ctx = this.requireAuth(req, url.pathname);
        const route: (c: RouteContext, url: URL, body: unknown, params: Record<string, string>) => unknown | Promise<unknown> = this.resolveRoute(req, url);
        const params = this.extractParams(url);
        const body = method === "GET" ? undefined : await readJsonBody(req);
        const out = await route(this.ctx(ctx), url, body, params);
        if (out instanceof HttpError) throw out;
        send(200, out);
        return log(200);
      }

      if (url.pathname === "/health" && method === "POST") {
        throw new HttpError(405, { error: "method_not_allowed" });
      }
      throw new HttpError(404, { error: "not_found" });
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, { error: "internal_error" });
      if (e.status === 400 && url.pathname.startsWith("/api/")) {
        this.opts.audit?.record("param.rejected", { detail: { path: url.pathname, error: e.body.error } });
      }
      const headers: http.OutgoingHttpHeaders = { "Content-Type": "application/json" };
      if (e.status === 405) headers["Allow"] = this.allowFor(req, url.pathname);
      if (!res.headersSent) res.writeHead(e.status, headers);
      res.end(e.body ? JSON.stringify(e.body) : JSON.stringify({ error: "error" }));
      return log(e.status);
    }
  }

  /** Choose the route handler (or a 404/405 HttpError) for this request. */
  private resolveRoute(
    req: http.IncomingMessage,
    url: URL,
  ): (c: RouteContext, url: URL, body: unknown, params: Record<string, string>) => unknown | Promise<unknown> {
    const method = (req.method ?? "GET").toUpperCase();
    const p = url.pathname;

    if (p === "/api/devices/register" && method === "POST")
      return (c, _u, body) => this.routeRegister(c, body);
    if (p === "/api/devices/heartbeat" && method === "POST")
      return (c, _u, body) => this.routeHeartbeat(c, body);
    if (p === "/api/tasks/next" && method === "GET")
      return (c, u) => this.routeNextTask(c, u);

    const mStarted = p.match(/^\/api\/tasks\/([^/]+)\/started$/);
    if (mStarted && method === "POST")
      return (c, _u, body) => this.routeTaskStarted(c, mStarted[1]!, body);

    const mCancel = p.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (mCancel && method === "POST")
      return (c, _u, body) => this.routeTaskCancel(c, mCancel[1]!, body);

    const mResult = p.match(/^\/api\/tasks\/([^/]+)\/result$/);
    if (mResult && method === "POST")
      return (c, _u, body) => this.routeTaskResult(c, mResult[1]!, body);

    const mStatus = p.match(/^\/api\/devices\/([^/]+)\/status$/);
    if (mStatus && method === "GET")
      return (c, _u, _body, params) => this.routeDeviceStatus(c, params.deviceId!);

    // Known /api/ prefix but not a route: 405 (method mismatch) or 404.
    const knownPath =
      p === "/api/devices/register" ||
      p === "/api/devices/heartbeat" ||
      p === "/api/tasks/next" ||
      /^\/api\/tasks\/[^/]+\/(started|cancel|result)$/.test(p) ||
      /^\/api\/devices\/[^/]+\/status$/.test(p);
    if (knownPath) throw new HttpError(405, { error: "method_not_allowed" });
    throw new HttpError(404, { error: "not_found" });
  }

  private extractParams(url: URL): Record<string, string> {
    const out: Record<string, string> = {};
    const dev = url.pathname.match(/^\/api\/devices\/([^/]+)\/status$/);
    if (dev) out.deviceId = decodeURIComponent(dev[1]!);
    return out;
  }

  private allowFor(req: http.IncomingMessage, pathname: string): string {
    const m = pathname.match(/^\/api\/tasks\/[^/]+\/(result|started|cancel)$/);
    if (m) return "POST";
    if (/^\/api\/devices\/[^/]+\/status$/.test(pathname)) return "GET";
    if (pathname === "/api/devices/register" || pathname === "/api/devices/heartbeat") return "POST";
    if (pathname === "/api/tasks/next") return "GET";
    return "GET";
  }

  private ctx(base: Omit<RouteContext, "startedAt">): RouteContext {
    return { ...base, startedAt: this.startedAt };
  }

  private requireAuth(req: http.IncomingMessage, pathname: string): Omit<RouteContext, "startedAt"> {
    const token = this.opts.token ?? "";
    if (token !== "") {
      const supplied = req.headers["x-ma-token"];
      const check = verifyToken(token, supplied);
      if (!check.ok) {
        this.logger.warn("unauthorized api request", { path: pathname, tokenMissing: check.missing });
        this.opts.audit?.record("token.rejected", {
          detail: { path: pathname, missing: check.missing },
        });
        throw new HttpError(401, { error: "unauthorized" });
      }
    }
    return { store: this.store, token, logger: this.logger };
  }

  // -- route handlers ---------------------------------------------------------

  private routeRegister(_c: RouteContext, body: unknown): { ok: boolean; deviceId: string; registered: boolean } {
    const payload = body as RegisterPayload | undefined;
    if (!payload || !isNonEmptyString(payload.deviceId, DEVICE_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_device_id" });
    }
    const existed = this.store.isRegistered(payload.deviceId);
    const rec = this.store.registerDevice(payload);
    this.logger.info("device registered", { deviceId: rec.deviceId, reRegister: existed });
    this.opts.audit?.record("device.registered", { detail: { deviceId: rec.deviceId, reRegister: existed } });
    return { ok: true, deviceId: rec.deviceId, registered: !existed };
  }

  private routeHeartbeat(_c: RouteContext, body: unknown): { ok: boolean; deviceId: string; online: boolean } {
    const payload = body as HeartbeatPayload | undefined;
    if (!payload || !isNonEmptyString(payload.deviceId, DEVICE_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_device_id" });
    }
    const hb = this.store.heartbeat(payload);
    return { ok: true, ...hb };
  }

  private routeDeviceStatus(_c: RouteContext, deviceId: string): DeviceStatusResponse {
    if (!isNonEmptyString(deviceId, DEVICE_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_device_id" });
    }
    return this.store.deviceStatus(deviceId);
  }

  private routeNextTask(c: RouteContext, url: URL): Record<string, unknown> {
    const deviceId = url.searchParams.get("deviceId");
    if (!isNonEmptyString(deviceId, DEVICE_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_device_id" });
    }
    if (!c.store.isRegistered(deviceId!)) {
      throw new HttpError(403, { error: "device_not_registered" });
    }
    const rec = c.store.claimTask(deviceId!);
    if (rec) {
      this.logger.info("task delivered", {
        taskId: rec.taskId,
        deviceId,
        status: rec.status,
        attempts: rec.attempts,
      });
      this.opts.audit?.record("task.dispatched", {
        taskId: rec.taskId,
        detail: { deviceId, action: rec.action, attempts: rec.attempts },
      });
      return buildDelivery(rec);
    }
    return { task: null, delivery: null };
  }

  private routeTaskStarted(
    c: RouteContext,
    pathTaskId: string,
    body: unknown,
  ): { ok: boolean; status: TaskStatus; error?: string } {
    const payload = body as TaskStartPayload | undefined;
    if (!payload || typeof payload !== "object") {
      throw new HttpError(400, { error: "invalid_payload" });
    }
    // The phone may echo the taskId in the body; it must match the path.
    if (payload.taskId !== undefined && payload.taskId !== pathTaskId) {
      throw new HttpError(400, { error: "task_id_mismatch" });
    }
    if (!isNonEmptyString(pathTaskId, TASK_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_task_id" });
    }
    const out = c.store.markTaskStarted({ taskId: pathTaskId, startedAt: payload.startedAt });
    if (out.error === "unknown_task") {
      this.logger.warn("started for unknown task", { taskId: pathTaskId });
      throw new HttpError(404, { error: "unknown_task" });
    }
    if (!out.ok) {
      // Already terminal or other non-assignable state: report without 5xx so
      // the phone can move on.
      return { ok: false, status: out.status, error: out.error };
    }
    this.logger.info("task started", { taskId: pathTaskId, status: out.status });
    return { ok: true, status: out.status };
  }

  private routeTaskCancel(
    c: RouteContext,
    pathTaskId: string,
    body: unknown,
  ): { cancelled: boolean; soft: boolean; status: TaskStatus; error?: string } {
    if (!isNonEmptyString(pathTaskId, TASK_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_task_id" });
    }
    const payload = (body ?? {}) as { force?: boolean; reason?: string };
    const out = c.store.cancelTask(pathTaskId, { force: payload.force === true });
    if (out.error === "unknown_task") {
      throw new HttpError(404, { error: "unknown_task" });
    }
    this.logger.info("task cancel requested", {
      taskId: pathTaskId,
      soft: out.soft,
      reason: payload.reason ?? null,
    });
    this.opts.audit?.record(out.soft ? "task.cancel_requested" : "task.cancelled", {
      taskId: pathTaskId,
      detail: { soft: out.soft, status: out.status, reason: payload.reason ?? null },
    });
    return out;
  }

  private routeTaskResult(
    c: RouteContext,
    pathTaskId: string,
    body: unknown,
  ): { accepted: boolean; duplicate: boolean; evidenceOnly: boolean; status: TaskStatus | null; error?: string } {
    const payload = body as TaskResultPayload | undefined;
    if (!payload || typeof payload !== "object" || payload.taskId !== pathTaskId) {
      throw new HttpError(400, { error: "task_id_mismatch" });
    }
    if (typeof payload.success !== "boolean") {
      throw new HttpError(400, { error: "invalid_success" });
    }
    if (!isTimestamp(payload.startedAt) || !isTimestamp(payload.finishedAt)) {
      throw new HttpError(400, { error: "missing_timestamps" });
    }
    const outcome = c.store.recordTaskResult({
      taskId: pathTaskId,
      success: payload.success,
      result: payload.result,
      error: payload.error ?? null,
      startedAt: payload.startedAt!,
      finishedAt: payload.finishedAt!,
    });
    if (!outcome.accepted) {
      this.logger.warn("result for unknown task rejected", { taskId: pathTaskId });
      throw new HttpError(404, { error: "unknown_task" });
    }
    this.logger.info("task result recorded", {
      taskId: pathTaskId,
      success: payload.success,
      duplicate: outcome.duplicate,
      evidenceOnly: outcome.evidenceOnly,
      status: outcome.status,
    });
    return {
      accepted: true,
      duplicate: outcome.duplicate,
      evidenceOnly: outcome.evidenceOnly,
      status: outcome.status,
    };
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, { error: "payload_too_large" });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, { error: "invalid_json" });
  }
}

/** Minimal logger for standalone usage; callers normally inject the app logger. */
function createBridgeLogger(): Logger {
  return createLogger("bridge", { level: "info" });
}

export type { RegisterPayload, HeartbeatPayload, TaskResultPayload, TaskStartPayload } from "./types.js";
export { isTaskStatus };

