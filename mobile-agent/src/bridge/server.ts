/**
 * Phone Bridge HTTP service (computer side) — subtask 02.
 *
 * Plain `node:http`, zero new runtime dependencies. Endpoints:
 *
 *   GET  /health                        -> liveness + queue counters
 *   POST /api/devices/register          -> { deviceId }
 *   POST /api/devices/heartbeat         -> { deviceId }
 *   GET  /api/tasks/next?deviceId=...   -> { task | null }
 *   POST /api/tasks/:taskId/result      -> { accepted, duplicate, taskStatus }
 *
 * Security / robustness rules from the subtask book:
 *   - bind host & port come from config (MA_BRIDGE_HOST / MA_BRIDGE_PORT),
 *     never hardcoded;
 *   - when MA_ACCESS_TOKEN is set, every /api/* request must carry the
 *     matching X-MA-Token header, else 401 (/health stays open);
 *   - request bodies are capped at 64 KiB, JSON-only;
 *   - wrong method -> 405 (with Allow), unknown path -> 404;
 *   - task dedup is enforced by the store's atomic claim + idempotent
 *     result handling (see store.ts), so a task can never run twice.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createLogger, type Logger } from "../logger/index.js";
import { BridgeStore } from "./store.js";
import type {
  BridgeTask,
  BridgeHealth,
  HeartbeatPayload,
  RegisterPayload,
  TaskResultPayload,
} from "./types.js";

const MAX_BODY_BYTES = 64 * 1024;
const DEVICE_ID_MAX = 128;
const ACTION_MAX = 128;

export interface BridgeServerOptions {
  host: string;
  port: number;
  /** Optional shared token; when empty, /api/* is open on the trusted LAN. */
  token?: string;
  taskTimeoutMs?: number;
  deviceOfflineMs?: number;
  store?: BridgeStore;
  logger?: Logger;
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
  return (typeof v === "string" && v.length > 0 && v.length < 64) || (typeof v === "number" && Number.isFinite(v));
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
        // handle() never throws after the first byte check; this is a last-resort guard.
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

  private healthSnapshot(): BridgeHealth {
    return {
      ok: true,
      service: "mobile-agent-bridge",
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      deviceCount: this.store.deviceCount(),
      pendingTaskCount: this.store.pendingTaskCount(),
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
        res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
        res.end(payload);
      };

      // ---- routing table -------------------------------------------------
      if (url.pathname === "/health" && method === "GET") {
        send(200, this.healthSnapshot());
        return log(200);
      }

      if (url.pathname.startsWith("/api/")) {
        const ctx = this.requireAuth(req, url.pathname);
        let route: (c: RouteContext, url: URL, body: unknown) => unknown;

        if (url.pathname === "/api/devices/register" && method === "POST") {
          route = (c, _u, body) => this.routeRegister(c, body);
        } else if (url.pathname === "/api/devices/heartbeat" && method === "POST") {
          route = (c, _u, body) => this.routeHeartbeat(c, body);
        } else if (url.pathname === "/api/tasks/next" && method === "GET") {
          route = (c) => this.routeNextTask(c, url);
        } else {
          const m = url.pathname.match(/^\/api\/tasks\/([^/]+)\/result$/);
          if (m && method === "POST") {
            route = (c, _u, body) => this.routeTaskResult(c, m[1]!, body);
          } else {
            // Known /api/ prefix but not a route: 404 or 405 as appropriate.
            const anyMatch =
              url.pathname === "/api/devices/register" ||
              url.pathname === "/api/devices/heartbeat" ||
              url.pathname === "/api/tasks/next";
            if (anyMatch) throw new HttpError(405, { error: "method_not_allowed" });
            throw new HttpError(404, { error: "not_found" });
          }
        }

        const body = method === "GET" ? undefined : await readJsonBody(req);
        const out = route(this.ctx(ctx), url, body);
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
      const headers: http.OutgoingHttpHeaders = { "Content-Type": "application/json" };
      if (e.status === 405) headers["Allow"] = this.allowFor(req, url.pathname);
      if (!res.headersSent) res.writeHead(e.status, headers);
      res.end(e.body ? JSON.stringify(e.body) : JSON.stringify({ error: "error" }));
      return log(e.status);
    }
  }

  private allowFor(req: http.IncomingMessage, pathname: string): string {
    const m = pathname.match(/^\/api\/tasks\/[^/]+\/result$/);
    if (m) return "POST";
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
      const ok = typeof supplied === "string" && supplied.length > 0 && supplied === token;
      if (!ok) {
        this.logger.warn("unauthorized api request", { path: pathname });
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

  private routeNextTask(c: RouteContext, url: URL): { task: BridgeTask | null } {
    const deviceId = url.searchParams.get("deviceId");
    if (!isNonEmptyString(deviceId, DEVICE_ID_MAX)) {
      throw new HttpError(400, { error: "invalid_device_id" });
    }
    if (!c.store.isRegistered(deviceId!)) {
      throw new HttpError(403, { error: "device_not_registered" });
    }
    const task = c.store.claimTask(deviceId!);
    if (task) this.logger.info("task claimed", { taskId: task.taskId, deviceId });
    return { task };
  }

  private routeTaskResult(c: RouteContext, taskId: string, body: unknown): { accepted: boolean; duplicate: boolean; taskStatus: string } {
    const payload = body as TaskResultPayload | undefined;
    if (!payload || typeof payload !== "object" || payload.taskId !== taskId) {
      throw new HttpError(400, { error: "task_id_mismatch" });
    }
    if (typeof payload.success !== "boolean") {
      throw new HttpError(400, { error: "invalid_success" });
    }
    if (!isTimestamp(payload.startedAt) || !isTimestamp(payload.finishedAt)) {
      throw new HttpError(400, { error: "missing_timestamps" });
    }
    const outcome = c.store.recordTaskResult({
      taskId,
      success: payload.success,
      result: payload.result,
      error: payload.error ?? null,
      startedAt: payload.startedAt!,
      finishedAt: payload.finishedAt!,
    });
    if (!outcome.accepted) {
      this.logger.warn("result for unknown task rejected", { taskId });
      throw new HttpError(404, { error: "unknown_task" });
    }
    this.logger.info("task result recorded", {
      taskId,
      success: payload.success,
      duplicate: outcome.duplicate,
    });
    return { accepted: true, duplicate: outcome.duplicate, taskStatus: outcome.task?.status ?? "unknown" };
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      // Drain a bit then reject; the socket is closed by the caller via 413.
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
  // Lazy import to avoid a cycle when this module is used from src/index.ts.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  // createLogger is imported at module top; used for standalone logger fallback.
  return createLogger("bridge", { level: "info" });
}

export type { RegisterPayload, HeartbeatPayload, TaskResultPayload } from "./types.js";