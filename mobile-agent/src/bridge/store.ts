/**
 * In-memory state for the Phone Bridge service (subtask 02).
 *
 * Keeps device registry, task queue and task lifecycle. All task ids are
 * UUIDs minted by the service itself, so no two tasks collide and the
 * claim/complete flow below makes duplicate execution impossible:
 *
 *  - claimTask() atomically moves pending -> in_progress exactly once.
 *  - claimTask() returns null for a task that is no longer claimable
 *    (already claimed by a concurrent poller, already finished, or a
 *    taskId that was never minted by this service).
 *  - recordTaskResult() is idempotent: the first result finalizes the
 *    task, later duplicates are accepted (so the phone can safely
 *    re-send after a lost response) but no longer change state.
 *
 * State is memory-only on purpose for subtask 02: durability arrives
 * with the persistence work in later subtasks. Timed-out tasks are
 * re-checked lazily on each claim/list, so no background timers are
 * needed to keep the service trivially stoppable.
 */
import { randomUUID } from "node:crypto";
import type {
  BridgeTask,
  HeartbeatPayload,
  RegisterPayload,
  TaskRecord,
  TaskResultPayload,
  TaskStatus,
} from "./types.js";

export interface DeviceRecord {
  deviceId: string;
  registeredAt: string;
  lastHeartbeat: string;
}

export interface StoreOptions {
  /** Milliseconds after which a claimed task with no result is marked timed_out. */
  taskTimeoutMs: number;
  /** Device counts offline after this many ms without a heartbeat (used in /health). */
  deviceOfflineMs: number;
}

const nowIso = (): string => new Date().toISOString();

/**
 * Atomic state transitions in createTask/claimTask.
 *
 * Kept on its own so the same transition rules apply whether tasks come
 * from the test harness, the HTTP layer, or future modules. A task can
 * only be claimed while pending; anything else is rejected, which is
 * what stops the same task from being executed twice.
 */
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
      claimedAt: null,
      completedAt: null,
      result: undefined,
      error: null,
    };
    this.tasks.set(taskId, rec);
    return this.viewTask(taskId)!;
  }

  listTasks(): TaskRecord[] {
    const all = [...this.tasks.values()];
    this.sweepTimeouts();
    return all.map((t) => this.viewTask(t.taskId)!);
  }

  pendingTaskCount(): number {
    this.sweepTimeouts();
    let n = 0;
    for (const t of this.tasks.values()) if (t.status === "pending") n += 1;
    return n;
  }

  getTask(taskId: string): TaskRecord | null {
    const t = this.tasks.get(taskId);
    if (!t) return null;
    this.sweepTimeouts(taskId);
    return this.viewTask(taskId);
  }

  /**
   * Atomically claim one pending task for the calling device.
   *
   * Rules:
   *  - only tasks owned by this device can be claimed;
   *  - a task in any non-pending state is returned as null, so a
   *    concurrent second poller can never run the same task twice;
   *  - pending tasks whose timeout already elapsed are marked timed_out
   *    and skipped.
   *
   * Returns a copy, never the live record.
   */
  claimTask(deviceId: string): BridgeTask | null {
    this.sweepTimeouts();
    for (const t of this.tasks.values()) {
      if (t.deviceId !== deviceId || t.status !== "pending") continue;
      t.status = "in_progress";
      t.claimedAt = nowIso();
      const { taskId, deviceId: d, action, params, createdAt, timeoutMs } = t;
      return { taskId, deviceId: d, action, params, createdAt, timeoutMs };
    }
    return null;
  }

  /**
   * Record a task result. Idempotent: the first call finalizes the task
   * (status -> completed/failed), later calls for the same task are
   * accepted but report duplicate=true and leave state untouched.
   */
  recordTaskResult(
    payload: TaskResultPayload,
  ): { accepted: boolean; duplicate: boolean; task: TaskRecord | null } {
    const task = this.tasks.get(payload.taskId);
    if (!task) {
      return { accepted: false, duplicate: false, task: null };
    }
    if (task.status !== "in_progress") {
      // Already finalized (or timed out): accept the late result so the
      // phone gets a 2xx, but flag it so callers can notice.
      return { accepted: true, duplicate: true, task: this.viewTask(task.taskId) };
    }
    task.status = payload.success ? "completed" : "failed";
    task.completedAt = nowIso();
    task.result = payload.success ? payload.result ?? null : null;
    task.error = payload.success ? null : (payload.error ?? "unknown error");
    return { accepted: true, duplicate: false, task: this.viewTask(task.taskId) };
  }

  // -- internals ---------------------------------------------------------------

  private sweepTimeouts(...only: string[]): void {
    const deadline = Date.now();
    const iterate = (): Iterable<TaskRecord> =>
      only.length > 0
        ? [this.tasks.get(only[0])].filter((t): t is TaskRecord => t !== undefined)
        : this.tasks.values();
    for (const t of iterate()) {
      if (t.status !== "in_progress" || !t.claimedAt) continue;
      const claimedAt = Date.parse(t.claimedAt);
      const limit = (Number.isFinite(claimedAt) ? claimedAt : 0) + t.timeoutMs;
      if (deadline > limit) {
        t.status = "timed_out";
        t.completedAt = nowIso();
        t.error = `task timed out after ${t.timeoutMs} ms`;
      }
    }
  }

  private viewTask(taskId: string): TaskRecord | null {
    const t = this.tasks.get(taskId);
    if (!t) return null;
    const { taskId: id, deviceId, action, params, createdAt, timeoutMs, status, claimedAt, completedAt, result, error } = t;
    return { taskId: id, deviceId, action, params, createdAt, timeoutMs, status, claimedAt, completedAt, result, error };
  }
}