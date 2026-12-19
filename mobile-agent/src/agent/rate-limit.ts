/**
 * Model call pacing + 429 backoff (subtask 12 hardening, additive).
 *
 * The Agnes free tier rate-limits with 429; the local proxy swallows the 429 and
 * returns an EMPTY completion, so callers observe `""` instead of a 429 error.
 * This limiter (a) enforces a minimum gap between model calls so request density
 * stays inside the free-tier sliding window, and (b) grows a backoff wait when a
 * call is observed to be rate-limited (429 / empty completion), shrinking it
 * again after a successful call.
 *
 * It is a pure observation/pacing helper: it never changes WHAT is sent, only
 * WHEN. With minGapMs = 0 and no rate-limit signals it adds no waiting at all,
 * so existing behavior (and the faux-provider tests) is unchanged.
 */

export class ModelRateLimiter {
  private readonly minGapMs: number;
  private lastCallAt = 0;
  private backoffMs = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(minGapMs: number) {
    this.minGapMs = Math.max(0, Math.floor(minGapMs));
  }

  get effectiveMinGapMs(): number {
    return this.minGapMs;
  }

  /** Current backoff wait (0 unless a rate-limit signal is pending). */
  get pendingBackoffMs(): number {
    return this.backoffMs;
  }

  /**
   * Await before issuing the next model call. Serializes concurrent callers and
   * waits until (lastCall + minGap + pendingBackoff) has passed. Call
   * notifyRateLimited() when a call came back rate-limited (429/empty) and
   * clearRateLimited() when it succeeded.
   */
  wait(): Promise<void> {
    const step = (): Promise<void> =>
      new Promise((resolve) => {
        const now = Date.now();
        const gapWait = Math.max(0, this.lastCallAt + this.minGapMs - now);
        const target = Math.max(gapWait, this.backoffMs);
        this.lastCallAt = now + target;
        if (target <= 0) resolve();
        else setTimeout(resolve, target);
      });
    const p = this.chain.then(step);
    this.chain = p.then(() => undefined, () => undefined);
    return p;
  }

  /**
   * Record that a model call was rate-limited (Agnes 429 / swallowed empty
   * completion). Grows the backoff the NEXT call will observe: 30s, 60s, 120s,
   * capped at 5min — instead of hammering the free tier and getting more 429s.
   */
  notifyRateLimited(): void {
    // Ladder 30s -> 60s -> 120s -> 240s (cap 5min): the FIRST signal starts at 30s,
    // each subsequent signal doubles the pending backoff. This is the client-side
    // fallback for "no Retry-After header" (proxy swallows the 429 into an empty body).
    const stepped = this.backoffMs === 0 ? 30_000 : this.backoffMs * 2;
    this.backoffMs = Math.min(stepped, 300_000);
  }

  /** A call succeeded — drop the backoff so normal pacing resumes. */
  clearRateLimited(): void {
    this.backoffMs = 0;
  }
}

export const sleepMs = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
