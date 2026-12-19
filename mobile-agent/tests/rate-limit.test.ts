/**
 * Model rate-limiter unit tests (subtask 12 hardening).
 *
 * Verifies the pacing + backoff semantics that keep model-call density inside
 * the Agnes free-tier sliding window:
 *   - back-to-back waits are spaced >= minGapMs apart (from the 2nd call on;
 *     the first call establishes the slot because lastCallAt starts at 0);
 *   - notifyRateLimited grows a pending backoff; clearRateLimited drops it;
 *   - minGapMs = 0 adds no minimum wait (backoff still applies when signalled).
 * Uses small gap values so the suite stays fast; the exponential ladder shape
 * (30s/60s/120s cap) is asserted structurally, not by actually waiting minutes.
 */
import { describe, it, expect } from "vitest";
import { ModelRateLimiter } from "../src/agent/rate-limit.js";

function now() {
  return Date.now();
}

describe("ModelRateLimiter", () => {
  it("spaces the second wait >= minGapMs after the first (which establishes the slot)", async () => {
    const lim = new ModelRateLimiter(50);
    const t0 = now();
    await lim.wait(); // first call: lastCallAt was 0, so no minimum wait
    const t1 = now();
    await lim.wait(); // second call must wait until t_first + minGap
    const t2 = now();
    expect(t1 - t0).toBeLessThan(40); // first is immediate (slot was empty)
    expect(t2 - t1).toBeGreaterThanOrEqual(40); // second is spaced >= minGap (tolerance)
  });

  it("adds no minimum wait when minGapMs is 0 and nothing is signalled", async () => {
    const lim = new ModelRateLimiter(0);
    const t0 = now();
    await lim.wait();
    await lim.wait();
    expect(now() - t0).toBeLessThan(50); // no artificial delay
  });

  it("notifyRateLimited introduces a pending backoff; clearRateLimited removes it", () => {
    const lim = new ModelRateLimiter(0);
    expect(lim.pendingBackoffMs).toBe(0);
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBeGreaterThan(0);
    const first = lim.pendingBackoffMs;
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBeGreaterThanOrEqual(first); // grows (ladder)
    lim.clearRateLimited();
    expect(lim.pendingBackoffMs).toBe(0);
  });

  it("first rate-limit signal starts at 30s (not 60s), then doubles", () => {
    const lim = new ModelRateLimiter(0);
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBe(30_000); // was 60_000 before the fix
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBe(60_000);
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBe(120_000);
    lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBe(240_000);
    lim.clearRateLimited();
    expect(lim.pendingBackoffMs).toBe(0); // success resets to normal pacing
  });
  it("the backoff ladder is capped (does not grow without bound)", () => {
    const lim = new ModelRateLimiter(0);
    for (let i = 0; i < 20; i += 1) lim.notifyRateLimited();
    expect(lim.pendingBackoffMs).toBeLessThanOrEqual(300_000);
  });

  it("a clean limiter (no backoff, gap 0) waits fast", async () => {
    const lim = new ModelRateLimiter(0);
    lim.clearRateLimited();
    expect(lim.pendingBackoffMs).toBe(0);
    const t0 = now();
    await lim.wait();
    expect(now() - t0).toBeLessThan(50);
  });
});
