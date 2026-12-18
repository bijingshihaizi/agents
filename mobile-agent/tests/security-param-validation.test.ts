/**
 * Subtask 11 — request parameter validation tests (centralized rules).
 * Mirrors the subtask-04 bridge payload rules as one tested source of truth.
 */
import { describe, it, expect } from "vitest";
import {
  isTimestamp,
  isValidTaskId,
  validateRegisterPayload,
  validateHeartbeatPayload,
  validateTaskResultPayload,
  validateTaskStartPayload,
  validateTaskCancelPayload,
  validateQueryDeviceId,
} from "../src/security/param-validation.js";

describe("isTimestamp / isValidTaskId", () => {
  it("accepts ISO strings and finite epoch ms; rejects garbage", () => {
    expect(isTimestamp("2026-12-18T00:00:00Z")).toBe(true);
    expect(isTimestamp(Date.now())).toBe(true);
    expect(isTimestamp("")).toBe(false);
    expect(isTimestamp(NaN)).toBe(false);
    expect(isTimestamp(null)).toBe(false);
  });
  it("task id: non-empty string within cap, no NUL", () => {
    expect(isValidTaskId("abc-123")).toBe(true);
    expect(isValidTaskId("")).toBe(false);
    expect(isValidTaskId(5)).toBe(false);
  });
});

describe("register / heartbeat payloads", () => {
  it("requires a well-formed deviceId", () => {
    expect(validateRegisterPayload({ deviceId: "sea-al00" })).toEqual({ ok: true, deviceId: "sea-al00" });
    expect(validateRegisterPayload({}).ok).toBe(false);
    expect(validateRegisterPayload(null).ok).toBe(false);
    expect(validateHeartbeatPayload({ deviceId: "sea-al00" }).ok).toBe(true);
  });
});

describe("task result payload", () => {
  const base = { taskId: "T1", success: true, startedAt: 1, finishedAt: 2 };
  it("accepts a valid result", () => {
    const r = validateTaskResultPayload(base, "T1");
    expect(r.ok).toBe(true);
  });
  it("rejects a taskId that does not match the path", () => {
    expect(validateTaskResultPayload({ ...base, taskId: "OTHER" }, "T1")).toEqual({ ok: false, error: "task_id_mismatch" });
  });
  it("rejects a non-boolean success", () => {
    expect(validateTaskResultPayload({ ...base, success: "yes" }, "T1")).toEqual({ ok: false, error: "invalid_success" });
  });
  it("rejects missing timestamps", () => {
    const { startedAt, ...rest } = base;
    expect(validateTaskResultPayload(rest, "T1")).toEqual({ ok: false, error: "missing_timestamps" });
  });
});

describe("task start / cancel payloads", () => {
  it("start: empty body ok; mismatched echoed id rejected", () => {
    expect(validateTaskStartPayload(undefined, "T1").ok).toBe(true);
    expect(validateTaskStartPayload({ taskId: "T1" }, "T1").ok).toBe(true);
    expect(validateTaskStartPayload({ taskId: "X" }, "T1")).toEqual({ ok: false, error: "task_id_mismatch" });
    expect(validateTaskStartPayload("not-an-object", "T1")).toEqual({ ok: false, error: "invalid_payload" });
  });
  it("cancel: defaults to soft, validates force/reason shapes", () => {
    expect(validateTaskCancelPayload(undefined)).toEqual({ ok: true, force: false });
    expect(validateTaskCancelPayload({ force: true, reason: "user stop" })).toEqual({
      ok: true,
      force: true,
      reason: "user stop",
    });
    expect(validateTaskCancelPayload({ force: "yes" }).ok).toBe(false);
    expect(validateTaskCancelPayload({ reason: 42 }).ok).toBe(false);
  });
});

describe("query deviceId", () => {
  it("accepts a valid id, rejects null/invalid", () => {
    expect(validateQueryDeviceId("sea-al00")).toEqual({ ok: true, deviceId: "sea-al00" });
    expect(validateQueryDeviceId(null)).toEqual({ ok: false, error: "invalid_device_id" });
  });
});
