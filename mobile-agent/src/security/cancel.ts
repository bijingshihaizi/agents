/**
 * Task cancellation (subtask 11 — 任务取消 / 用户可以取消任务).
 *
 * Three coordinated layers, all already present as of subtask 04/07:
 *   - BRIDGE:  BridgeStore.cancelTask (pending/assigned immediate; running
 *     soft via cancelRequested; force) — the phone honours the flag.
 *   - ENGINE:  TaskEngine enforces step / time / loop limits and can be
 *     stopped between turns.
 *   - THIS:    an operator-facing CancellationToken that can STOP an
 *     in-flight engine run cleanly from outside (a human cancel), plus the
 *     audit hook that records WHO/WHEN a cancel was requested.
 *
 * The token is a simple cancel flag with listeners; the engine aborts the
 * Pi Agent loop, so an in-flight long tool call still runs to its own
 * timeout but the task stops immediately (subtask book: 支持停止当前任务).
 */

export interface CancellationRequest {
  cancelled: boolean;
  /** Operator reason, when given (audited; do not put secrets in it). */
  reason?: string;
  /** Epoch ms the cancellation was requested. */
  at: number;
}

export class CancellationToken {
  private readonly state: CancellationRequest = { cancelled: false, at: 0 };
  private readonly listeners = new Set<() => void>();

  /** Signal cancellation. Idempotent; only the first reason is kept. */
  requestCancel(reason?: string): void {
    if (this.state.cancelled) return;
    this.state.cancelled = true;
    this.state.at = Date.now();
    if (reason !== undefined && reason !== "") this.state.reason = reason;
    for (const l of [...this.listeners]) l();
  }

  /** Subscribe to the cancel signal. Returns an unsubscribe function. */
  onCancel(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.state.cancelled) listener(); // already cancelled: fire immediately
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** True once a human cancellation has been requested. */
  get isCancelled(): boolean {
    return this.state.cancelled;
  }

  /** Structured view for audit / tests. */
  get request(): CancellationRequest {
    return { ...this.state };
  }
}

/** Convenience factory. */
export function createCancellationToken(): CancellationToken {
  return new CancellationToken();
}
