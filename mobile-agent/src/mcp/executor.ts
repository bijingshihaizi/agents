/**
 * BridgeTaskExecutor — production PhoneExecutor (subtask 05).
 *
 * Wraps the Phone Bridge so an MCP tool call becomes:
 *   create task -> phone claims/executes -> await a REAL terminal result.
 *
 * It never touches Auto.js and never invents a success (约束 9 / 10). A
 * device that is not registered yields a clear, typed error instead of a
 * fabricated result (约束 8).
 *
 * The backend dependency is an interface so unit tests can supply a fake and
 * this can run against a live `BridgeStore` / `BridgeServer` (phone).
 */
import type { Logger } from "../logger/index.js";
import type {
  BridgeActionRequest,
  PhoneExecutor,
  PhoneTaskResult,
} from "./types.js";

/** Minimal surface the executor needs; both BridgeStore and BridgeServer fit. */
export interface TaskBackend {
  createTask(deviceId: string, action: string, params: unknown): TaskRecord;
  getTask(taskId: string): TaskRecord | null;
  isRegistered(deviceId: string): boolean;
  isDeviceOnline(deviceId: string): boolean;
  cancelTask(taskId: string, opts?: { force?: boolean }): { cancelled: boolean };
}

export interface TaskRecord {
  taskId: string;
  status: string;
  result: unknown;
  error: string | null;
  uncertain: boolean;
  cancelRequested: boolean;
}

export interface BridgeTaskExecutorOptions {
  backend: TaskBackend;
  /** Target Auto.js 6 device (the configured MA_DEVICE_ID). */
  deviceId: string;
  /** Bridge per-task timeout; the MCP poll waits a little longer than this. */
  taskTimeoutMs: number;
  /** Poll interval in ms. Defaults to 250. */
  pollIntervalMs?: number;
  /** Override the MCP-layer wait budget; defaults to taskTimeoutMs + 5000. */
  toolTimeoutMs?: number;
  logger?: Logger;
}

const TERMINAL = new Set(["succeeded", "failed", "timeout", "cancelled"]);

/** Coerce a bridge task status into the executor-facing outcome status. */
function outcomeStatus(bridgeStatus: string): PhoneTaskResult["status"] {
  if (bridgeStatus === "failed") return "failed";
  if (bridgeStatus === "timeout") return "timeout";
  if (bridgeStatus === "cancelled") return "cancelled";
  return "succeeded";
}

export class BridgeTaskExecutor implements PhoneExecutor {
  private readonly backend: TaskBackend;
  private readonly deviceId: string;
  private readonly taskTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly toolTimeoutMs: number;
  private readonly logger: Logger | undefined;

  constructor(opts: BridgeTaskExecutorOptions) {
    this.backend = opts.backend;
    this.deviceId = opts.deviceId;
    this.taskTimeoutMs = opts.taskTimeoutMs;
    this.pollIntervalMs = opts.pollIntervalMs ?? 250;
    this.toolTimeoutMs = opts.toolTimeoutMs ?? opts.taskTimeoutMs + 5000;
    this.logger = opts.logger;
  }

  /** True when the target device is registered AND online right now. */
  isDeviceAvailable(): boolean {
    return this.backend.isRegistered(this.deviceId) && this.backend.isDeviceOnline(this.deviceId);
  }

  async submit(req: BridgeActionRequest, opts?: { timeoutMs?: number }): Promise<PhoneTaskResult> {
    // 约束 8：设备未注册（离线）时返回明确错误，绝不虚报成功。
    if (!this.backend.isRegistered(this.deviceId)) {
      const out: PhoneTaskResult = {
        ok: false,
        status: "offline",
        taskId: "",
        data: null,
        error:
          `device_offline: device "${this.deviceId}" is not registered with the phone bridge; ` +
          "start the phone runtime (phone-runtime/bridge.js) and the bridge service, then retry.",
      };
      this.logger?.warn("mcp tool rejected: device not registered", {
        deviceId: this.deviceId,
        action: req.action,
      });
      return out;
    }

    const rec = this.backend.createTask(this.deviceId, req.action, req.params);
    const wasOnline = this.backend.isDeviceOnline(this.deviceId);
    this.logger?.info("mcp task created", {
      taskId: rec.taskId,
      action: req.action,
      params: req.params,
      deviceOnline: wasOnline,
    });

    // Registered-but-offline: still attempt — the device may reconnect and pick
    // up the task before the bridge marks it timed out. The budget below caps us.
    const waitMs = opts?.timeoutMs ?? this.toolTimeoutMs;
    const deadline = Date.now() + waitMs;

    for (;;) {
      const t = this.backend.getTask(rec.taskId);
      if (t && TERMINAL.has(t.status)) {
        const ok = t.status === "succeeded";
        this.logger?.info("mcp task terminal", {
          taskId: rec.taskId,
          status: t.status,
          ok,
          error: t.error,
        });
        return {
          ok,
          status: outcomeStatus(t.status),
          taskId: rec.taskId,
          data: ok ? t.result : null,
          error: ok ? null : t.error ?? `task_${t.status}`,
        };
      }

      if (Date.now() >= deadline) {
        // MCP-layer budget exhausted: force-cancel so the in-flight task does
        // not linger, then report a clear, typed timeout.
        this.backend.cancelTask(rec.taskId, { force: true });
        const final = this.backend.getTask(rec.taskId);
        const status = final && TERMINAL.has(final.status) ? final.status : "timeout";
        this.logger?.warn("mcp task timed out", {
          taskId: rec.taskId,
          action: req.action,
          status,
          waitMs,
        });
        return {
          ok: false,
          status: outcomeStatus(status),
          taskId: rec.taskId,
          data: null,
          error:
            `mcp_tool_timeout: waited ${waitMs} ms for device "${this.deviceId}" to complete ` +
            `"${req.action}" (final bridge status=${status}); the device may be offline or the action hung.`,
        };
      }

      await sleep(this.pollIntervalMs);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
