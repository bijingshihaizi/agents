/**
 * In-memory state for the Phone Bridge service (subtask 04, evolution of 02).
 *
 * Keeps device registry, task queue and task lifecycle. All task ids are
 * UUIDs minted by the service itself, so no two tasks collide.
 *
 * Subtask 04 additions over 02:
 *  - The task state machine (state-machine.ts) is the single source of truth
 *    for status changes; every transition goes through assertTransition().
 *  - AT-LEAST-ONCE delivery: claimTask() first re-offers this device's own
 *    in-flight (assigned/running) tasks before pulling a new pending one. A
 *    phone that drops off and reconnects therefore still gets the task it was
 *    in the middle of, so work is never lost. Each delivery bumps `attempts`.
 *  - Uncertain state: when the owning device stops heartbeating (offline per
 *    deviceOfflineMs) while a task is in flight, the bridge does NOT assume
 *    the task failed or succeeded — it keeps the in-flight status and sets
 *    `uncertain=true`. A late result (after reconnect) can still finalize it.
 *  - Cancellation: cancelTask() immediately cancels pending/assigned tasks;
 *    for running tasks it is a soft request (cancelRequested) unless force.
 *  - Idempotent results: the first result finalizes the task; duplicates /
 *    late results are accepted but do not change state.
 *
 * State is memory-only (persistence is a later subtask), so a service restart
 * loses the in-memory queue.
 */
import { randomUUID } from "node:crypto";
import type {
  DeviceStatusResponse,
  HeartbeatPayload,
  RegisterPayload,
  TaskRecord,
  TaskResultPayload,
  TaskStartPayload,
  TaskStatus,
} from "./types.js";
import {
  ALL_TASK_STATUSES,
  assertTransition,
  isTerminal,
} from "./state-machine.js";

export interface DeviceRecord {
  deviceId: string;
  registeredAt: string;
  lastHeartbeat: string;
}

export interface StoreOptions {
  /** Milliseconds after which an in-flight task with no result is marked timeout. */
  taskTimeoutMs: number;
  /** Device counts offline after this many ms without a heartbeat. */
  deviceOfflineMs: number;
}

export interface MarkStartedResult {
  ok: boolean;
  status: TaskStatus;
  error?: string;
}

export interface CancelResult {
  cancelled: boolean;
  /** True when the cancel was soft (in-flight task asked to stop, not forced). */
  soft: boolean;
  status: TaskStatus;
  error?: string;
}

export interface ResultOutcome {
  accepted: boolean;
  duplicate: boolean;
  /** Set when a result was recorded as evidence on an already-final task. */
  evidenceOnly: boolean;
  /** The task's current status after this call (null if unknown task). */
  status: TaskStatus | null;
  task: TaskRecord | null;
}

const nowIso = (): string => new Date().toISOString();

function toTimestamp(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export class BridgeStore {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly devices = new Map<string, DeviceRecord>();
  private readonly opts: StoreOptions;

  constructor(opts: StoreOptions) {
    this.opts = opts;
  }

  // -- devices ----------------------------------------------------------------

  registerDevice(payload: RegisterPayload): DeviceRecord {
    const deviceId = payload.deviceId;
    const ts = nowIso();
    const existing = this.devices.get(deviceId);
    const rec: DeviceRecord = {
      deviceId,
      registeredAt: existing?.registeredAt ?? ts,
      lastHeartbeat: ts,
    };
    this.devices.set(deviceId, rec);
    return { ...rec };
  }

  heartbeat(payload: HeartbeatPayload): { deviceId: string; online: boolean } {
    const existing = this.devices.get(payload.deviceId);
    const online = existing !== undefined;
    const rec: DeviceRecord = {
      deviceId: payload.deviceId,
      registeredAt: existing?.registeredAt ?? nowIso(),
      lastHeartbeat: nowIso(),
    };
    this.devices.set(payload.deviceId, rec);
    return { deviceId: payload.deviceId, online };
  }

  isRegistered(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  deviceCount(): number {
    return this.devices.size;
  }

  isDeviceOnline(deviceId: string): boolean {
    const rec = this.devices.get(deviceId);
    if (!rec) return false;
    return Date.now() - Date.parse(rec.lastHeartbeat) <= this.opts.deviceOfflineMs;
  }

  listDeviceIds(): string[] {
    return [...this.devices.keys()];
  }

  /** Last heartbeat timestamp (epoch ms) for a device, or null if unknown. */
  deviceLastHeartbeat(deviceId: string): number | null {
    const rec = this.devices.get(deviceId);
    if (!rec) return null;
    const t = Date.parse(rec.lastHeartbeat);
    return Number.isFinite(t) ? t : null;
  }

  /** Aggregate per-status counts across all tasks. */
  countByStatus(): Readonly<Record<TaskStatus, number>> {
    const counts = {} as Record<TaskStatus, number>;
    for (const s of ALL_TASK_STATUSES) counts[s] = 0;
    for (const t of this.tasks.values()) counts[t.status] += 1;
    return counts;
  }

  /** GET /api/devices/:id/status helper. */
  deviceStatus(deviceId: string): DeviceStatusResponse {
    const registered = this.isRegistered(deviceId);
    const online = this.isDeviceOnline(deviceId);
    let pendingTaskCount = 0;
    for (const t of this.tasks.values()) {
      if (t.deviceId !== deviceId) continue;
      if (t.status === "pending" || t.status === "assigned" || t.status === "running") pendingTaskCount += 1;
    }
    const lastHeartbeatMs = this.deviceLastHeartbeat(deviceId);
    return {
      ok: true,
      deviceId,
      registered,
      online,
      lastHeartbeat: lastHeartbeatMs !== null ? new Date(lastHeartbeatMs).toISOString() : null,
      pendingTaskCount,
    };
  }

  // -- tasks ------------------------------------------------------------------

  createTask(deviceId: string, action: string, params: unknown): TaskRecord {
    const taskId = randomUUID();
    const rec: TaskRecord = {
      taskId,
      deviceId,
      action,
      params,
      createdAt: nowIso(),
      timeoutMs: this.opts.taskTimeoutMs,
      status: "pending",
      assignedAt: null,
      startedAt: null,
      completedAt: null,
      result: undefined,
      error: null,
      uncertain: false,
      cancelRequested: false,
      cancelledAt: null,
      attempts: 0,
    };
    this.tasks.set(taskId, rec);
    return this.viewTask(taskId)!;
  }

  /**
   * List tasks, optionally filtered by status and/or device. Runs a sweep
   * first so observed statuses are current.
   */
  listTasks(filter?: { status?: TaskStatus; deviceId?: string }): TaskRecord[] {
    this.sweep();
    let all = [...this.tasks.values()];
    if (filter) {
      if (filter.status !== undefined) all = all.filter((t) => t.status === filter.status);
      if (filter.deviceId !== undefined) all = all.filter((t) => t.deviceId === filter.deviceId);
    }
    return all.map((t) => this.viewTask(t.taskId)!);
  }

  pendingTaskCount(): number {
    this.sweep();
    let n = 0;
    for (const t of this.tasks.values()) if (t.status === "pending") n += 1;
    return n;
  }

  getTask(taskId: string): TaskRecord | null {
    this.sweep(taskId);
    return this.viewTask(taskId);
  }

  /**
   * Atomically hand the calling device one task (AT-LEAST-ONCE).
   *
   *   1. sweep timeouts / offline-uncertainty;
   *   2. if this device has an in-flight (assigned/running) task that is not
   *      finished, re-deliver the earliest one (recovery after a phone
   *      reconnect); `attempts` is bumped on every delivery;
   *   3. otherwise pull the oldest pending task for this device and assign it.
   *
   * A task leaves `pending` exactly once, so two concurrent pollers can never
   * both claim the *same new* task. Re-delivery of an in-flight task is the
   * intended, phone-side-idempotent behaviour, not a double execution.
   */
  claimTask(deviceId: string): TaskRecord | null {
    this.sweep();
    for (const t of this.tasks.values()) {
      if (t.deviceId !== deviceId) continue;
      if (t.status === "assigned" || t.status === "running") {
        t.attempts += 1;
        return this.viewTask(t.taskId)!;
      }
    }
    for (const t of this.tasks.values()) {
      if (t.deviceId !== deviceId || t.status !== "pending") continue;
      this.moveTo(t, "assigned");
      t.assignedAt = nowIso();
      t.attempts = 1;
      return this.viewTask(t.taskId)!;
    }
    return null;
  }

  /**
   * Phone says it has started executing (assigned -> running). Calling it on
   * an already-running task is a no-op success; on a final task it reports
   * the final status without mutation.
   */
  markTaskStarted(payload: TaskStartPayload): MarkStartedResult {
    const t = this.tasks.get(payload.taskId);
    if (!t) return { ok: false, status: "pending", error: "unknown_task" };
    if (isTerminal(t.status)) {
      return { ok: false, status: t.status, error: "task_final" };
    }
    if (t.status === "assigned") {
      this.moveTo(t, "running");
      const ts = toTimestamp(payload.startedAt);
      t.startedAt = ts !== null ? new Date(ts).toISOString() : nowIso();
      return { ok: true, status: t.status };
    }
    return { ok: true, status: t.status };
  }

  /**
   * Cancel a task.
   *  - pending / assigned -> immediate status -> cancelled.
   *  - running -> soft request (cancelRequested=true) unless opts.force, which
   *    forces running -> cancelled. The phone is told via the re-delivered
   *    task's cancelRequested flag and stops its action.
   *  - terminal -> no-op.
   */
  cancelTask(taskId: string, opts?: { force?: boolean }): CancelResult {
    const t = this.tasks.get(taskId);
    if (!t) return { cancelled: false, soft: false, status: "pending", error: "unknown_task" };
    if (isTerminal(t.status)) {
      return { cancelled: false, soft: false, status: t.status, error: "task_final" };
    }
    t.cancelRequested = true;
    t.cancelledAt = nowIso();
    if (t.status === "pending" || t.status === "assigned") {
      this.moveTo(t, "cancelled");
      return { cancelled: true, soft: false, status: t.status };
    }
    // running
    if (opts?.force) {
      this.moveTo(t, "cancelled");
      return { cancelled: true, soft: false, status: t.status };
    }
    return { cancelled: true, soft: true, status: t.status };
  }

  /**
   * Record a phone result. Idempotent:
   *  - running / assigned -> succeeded / failed (assigned is promoted first).
   *  - already final (timeout/cancelled/succeeded/failed) -> accepted but
   *    recorded as EVIDENCE ONLY; status and outcome are unchanged.
   */
  recordTaskResult(payload: TaskResultPayload): ResultOutcome {
    const t = this.tasks.get(payload.taskId);
    if (!t) {
      return { accepted: false, duplicate: false, evidenceOnly: false, status: null, task: null };
    }

    // Already final: capture evidence but do not mutate the governed status.
    if (isTerminal(t.status)) {
      if (t.result === undefined || t.result === null) t.result = payload.result ?? t.result;
      if (!payload.success && payload.error && t.error === null) t.error = payload.error;
      return {
        accepted: true,
        duplicate: true,
        evidenceOnly: true,
        status: t.status,
        task: this.viewTask(t.taskId),
      };
    }

    // A result arriving while still "assigned" means the phone executed
    // without (or with a lost) /started call: promote assigned -> running,
    // then finalize. Both steps are legal transitions.
    if (t.status === "assigned") {
      this.moveTo(t, "running");
      const ts = toTimestamp(payload.startedAt);
      if (ts !== null && t.startedAt === null) t.startedAt = new Date(ts).toISOString();
    }

    t.uncertain = false;
    const target: TaskStatus = payload.success ? "succeeded" : "failed";
    this.moveTo(t, target);
    t.completedAt = nowIso();
    t.result = payload.success ? payload.result ?? null : null;
    t.error = payload.success ? null : payload.error ?? "unknown error";
    return {
      accepted: true,
      duplicate: false,
      evidenceOnly: false,
      status: t.status,
      task: this.viewTask(t.taskId),
    };
  }

  // -- internals ---------------------------------------------------------------

  /** Apply a legal transition, throwing (InvalidTransitionError) if illegal. */
  private moveTo(t: TaskRecord, to: TaskStatus): void {
    assertTransition(t.status, to);
    t.status = to;
  }

  /**
   * Lazy sweep: move overdue in-flight tasks to `timeout` and flag in-flight
   * tasks whose device has gone offline as `uncertain`. Runs on every
   * read/claim so no background timers are needed (service stays stoppable).
   */
  private sweep(...only: string[]): void {
    const now = Date.now();
    const iterate = (): Iterable<TaskRecord> =>
      only.length > 0
        ? [this.tasks.get(only[0])].filter((t): t is TaskRecord => t !== undefined)
        : this.tasks.values();

    for (const t of iterate()) {
      if (t.status === "assigned" || t.status === "running") {
        const offline = !this.isDeviceOnline(t.deviceId);
        if (offline) t.uncertain = true;
        const baseTs = Math.max(toTimestamp(t.assignedAt) ?? 0, toTimestamp(t.startedAt) ?? 0);
        const limit = baseTs + t.timeoutMs;
        if (now > limit) {
          this.moveTo(t, "timeout");
          t.completedAt = nowIso();
          t.error =
            "task timed out after " +
            t.timeoutMs +
            " ms" +
            (offline ? " (device offline)" : "");
        }
      }
    }
  }

  private viewTask(taskId: string): TaskRecord | null {
    const t = this.tasks.get(taskId);
    if (!t) return null;
    const {
      taskId: id,
      deviceId,
      action,
      params,
      createdAt,
      timeoutMs,
      status,
      assignedAt,
      startedAt,
      completedAt,
      result,
      error,
      uncertain,
      cancelRequested,
      cancelledAt,
      attempts,
    } = t;
    return {
      taskId: id,
      deviceId,
      action,
      params,
      createdAt,
      timeoutMs,
      status,
      assignedAt,
      startedAt,
      completedAt,
      result,
      error,
      uncertain,
      cancelRequested,
      cancelledAt,
      attempts,
    };
  }
}

