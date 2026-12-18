/**
 * Subtask 11 — operator task cancellation tests.
 *
 * 验收标准 "用户可以取消任务": an in-flight run can be stopped from the
 * outside by a human; the cancellation is idempotent, carries a reason,
 * and late subscribers are fired immediately.
 */
import { describe, it, expect } from "vitest";
import { CancellationToken, createCancellationToken } from "../src/security/cancel.js";

describe("CancellationToken", () => {
  it("starts uncancelled", () => {
    const t = createCancellationToken();
    expect(t.isCancelled).toBe(false);
    expect(t.request.cancelled).toBe(false);
  });

  it("requests cancel once, keeps the first reason, stamps a time", () => {
    const t = new CancellationToken();
    t.requestCancel("user pressed stop");
    t.requestCancel("second call ignored");
    expect(t.isCancelled).toBe(true);
    expect(t.request.cancelled).toBe(true);
    expect(t.request.reason).toBe("user pressed stop"); // first reason wins
    expect(t.request.at).toBeGreaterThan(0);
  });

  it("notifies active listeners on cancel and fires late subscribers immediately", () => {
    const t = createCancellationToken();
    let active = 0;
    const unsub = t.onCancel(() => (active += 1));
    expect(active).toBe(0);
    t.requestCancel("go");
    expect(active).toBe(1);
    unsub();
    let late = 0;
    t.onCancel(() => (late += 1));
    expect(late).toBe(1); // already cancelled => immediate fire
  });

  it("the request view is a copy (mutating it does not affect the token)", () => {
    const t = createCancellationToken();
    const view = t.request;
    view.cancelled = true;
    expect(t.isCancelled).toBe(false);
  });
});
