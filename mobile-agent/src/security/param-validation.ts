/**
 * Centralized request-parameter validation (subtask 11 — 请求参数校验).
 *
 * Subtask 04 already validates the bridge payloads inline in server.ts;
 * this module lifts those rules into one shared, unit-tested place so the
 * security layer has a single source of truth (the server keeps its own
 * helpers for byte compatibility, and new surfaces reuse these).
 *
 * Every validator is total: it accepts `unknown`, returns a typed result,
 * and never throws — malformed input is data, not a crash.
 */
import { isValidDeviceId } from "./device-identity.js";

export const TASK_ID_MAX = 128;

export type ParamValidationResult<T = Record<string, unknown>> =
  | { ok: true; value: T }
  | { ok: false; error: "invalid_payload" | "task_id_mismatch" | "invalid_success" | "missing_timestamps" };

/** A timestamp the protocol accepts: ISO-8601 string or finite epoch ms. */
export function isTimestamp(v: unknown): boolean {
  return (
    (typeof v === "string" && v.length > 0 && v.length < 64) ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

export function isValidTaskId(v: unknown, max = TASK_ID_MAX): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");
}

export function isValidNonEmptyString(v: unknown, max = 1024): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

/** RegisterPayload: { deviceId } with a well-formed device id. */
export function validateRegisterPayload(body: unknown): { ok: true; deviceId: string } | { ok: false; error: "invalid_device_id" } {
  const p = body as { deviceId?: unknown } | undefined;
  if (!p || !isValidDeviceId(p.deviceId)) return { ok: false, error: "invalid_device_id" };
  return { ok: true, deviceId: String(p.deviceId) };
}

/** HeartbeatPayload: { deviceId }. */
export function validateHeartbeatPayload(body: unknown): { ok: true; deviceId: string } | { ok: false; error: "invalid_device_id" } {
  const p = body as { deviceId?: unknown } | undefined;
  if (!p || !isValidDeviceId(p.deviceId)) return { ok: false, error: "invalid_device_id" };
  return { ok: true, deviceId: String(p.deviceId) };
}

/**
 * TaskResultPayload: taskId must equal the path id, success must be a
 * boolean, and both timestamps must be present.
 */
export function validateTaskResultPayload(body: unknown, pathTaskId: string): ParamValidationResult {
  const p = body as
    | { taskId?: unknown; success?: unknown; startedAt?: unknown; finishedAt?: unknown }
    | undefined;
  if (!p || typeof p !== "object") return { ok: false, error: "task_id_mismatch" };
  if (p.taskId !== pathTaskId) return { ok: false, error: "task_id_mismatch" };
  if (typeof p.success !== "boolean") return { ok: false, error: "invalid_success" };
  if (!isTimestamp(p.startedAt) || !isTimestamp(p.finishedAt)) {
    return { ok: false, error: "missing_timestamps" };
  }
  return { ok: true, value: p };
}

/** TaskStartPayload: optional body; when present its taskId (if any) must match. */
export function validateTaskStartPayload(body: unknown, pathTaskId: string): ParamValidationResult {
  if (body !== undefined && (body === null || typeof body !== "object")) {
    return { ok: false, error: "invalid_payload" };
  }
  const p = body as { taskId?: unknown };
  if (p && p.taskId !== undefined && p.taskId !== pathTaskId) {
    return { ok: false, error: "task_id_mismatch" };
  }
  if (!isValidTaskId(pathTaskId)) return { ok: false, error: "invalid_payload" };
  return { ok: true, value: (p ?? {}) as Record<string, unknown> };
}

/** TaskCancelPayload: optional { force?: boolean, reason?: string }. */
export function validateTaskCancelPayload(body: unknown): { ok: true; force: boolean; reason?: string } | { ok: false; error: "invalid_payload" } {
  if (body === undefined || body === null) return { ok: true, force: false };
  if (typeof body !== "object") return { ok: false, error: "invalid_payload" };
  const p = body as { force?: unknown; reason?: unknown };
  if (p.force !== undefined && typeof p.force !== "boolean") return { ok: false, error: "invalid_payload" };
  if (p.reason !== undefined && (typeof p.reason !== "string" || p.reason.length > 512)) {
    return { ok: false, error: "invalid_payload" };
  }
  return { ok: true, force: p.force === true, reason: p.reason };
}

/**
 * Query-string deviceId (GET /api/tasks/next?deviceId=...).
 */
export function validateQueryDeviceId(v: string | null): { ok: true; deviceId: string } | { ok: false; error: "invalid_device_id" } {
  if (v === null || !isValidDeviceId(v)) return { ok: false, error: "invalid_device_id" };
  return { ok: true, deviceId: v };
}
