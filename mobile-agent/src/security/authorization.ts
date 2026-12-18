/**
 * Authorization service (subtask 11 — 人工确认机制 / 高风险动作必须暂停等待授权).
 *
 * Enforces the subtask book's three hard rules:
 *   1. A high-risk action PAUSES and waits for an explicit human decision —
 *      it is never auto-approved on the model's reasoning that "the task is
 *      reasonable" (子任务书 §要求).
 *   2. The user can approve OR deny (decide(approved=true|false)).
 *   3. A grant is scoped to ONE specific task + ONE specific operation and
 *      is single-use by default; it can additionally carry an expiry. It
 *      NEVER authorizes all future operations indefinitely
 *      (授权必须关联具体任务和操作，不能无限期授权).
 *
 * Decisions are caller-supplied (interactive prompt in dev-task; a scripted
 * boolean in unit tests). This class only stores/enforces them; it never
 * invents a "yes" on its own.
 */
import { randomUUID } from "node:crypto";

export type AuthorizationStatus = "pending" | "approved" | "denied" | "expired";

/** A normalized identity for "the one operation" a grant applies to. */
export interface OperationRef {
  /** The owning agent task. */
  taskId: string;
  /** The phone tool name. */
  tool: string;
  /** Canonical signature of the call arguments. */
  argsSig: string;
}

export interface AuthorizationRequest extends OperationRef {
  requestId: string;
  /** High-risk categories that triggered this request. */
  riskCategories: string[];
  riskReasons: string[];
  requestedAt: number;
  status: AuthorizationStatus;
  /** Epoch ms the request expires at; null = no time expiry (still single-use). */
  expiresAt: number | null;
  decidedAt: number | null;
  decisionReason?: string;
}

export interface Grant extends OperationRef {
  /** A pre-authorized grant for one specific operation. */
  usesLeft: number | null;
  grantedAt: number;
  expiresAt: number | null;
}

export interface AuthorizationServiceOptions {
  /** Default expiry window for requests (ms). Omit for no time expiry. */
  defaultTtlMs?: number;
  /** Clock for deterministic tests. */
  now?: () => number;
  /** Id generator for deterministic tests. */
  newId?: () => string;
}

const now0 = (): number => Date.now();
const id0 = (): string => randomUUID();

/** Canonical, order-stable JSON of an args object (same semantics as the engine). */
export function canonicalArgs(args: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(args ?? {}).sort()) out[k] = (args ?? {})[k];
  return JSON.stringify(out);
}

export class AuthorizationService {
  private readonly requests = new Map<string, AuthorizationRequest>();
  private readonly grants: Grant[] = [];
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly defaultTtlMs: number | undefined;

  constructor(opts: AuthorizationServiceOptions = {}) {
    this.now = opts.now ?? now0;
    this.newId = opts.newId ?? id0;
    this.defaultTtlMs = opts.defaultTtlMs;
  }

  /** Open a pending authorization request for one specific operation. */
  request(ref: OperationRef, risk: { categories: string[]; reasons: string[] }): AuthorizationRequest {
    const ts = this.now();
    const req: AuthorizationRequest = {
      ...ref,
      requestId: this.newId(),
      riskCategories: risk.categories,
      riskReasons: risk.reasons,
      requestedAt: ts,
      status: "pending",
      expiresAt: this.defaultTtlMs !== undefined ? ts + this.defaultTtlMs : null,
      decidedAt: null,
    };
    this.requests.set(req.requestId, req);
    return req;
  }

  /** The human (or a pre-authorized operator) decides a pending request. */
  decide(requestId: string, approved: boolean, reason?: string): AuthorizationRequest | null {
    const req = this.requests.get(requestId);
    if (!req) return null;
    if (req.status !== "pending") {
      // A decision on an already-decided/expired request is ignored; the
      // original outcome stands (no late "approve" can rescue a denied call).
      return req;
    }
    req.status = approved ? "approved" : "denied";
    req.decidedAt = this.now();
    if (reason !== undefined) req.decisionReason = reason;
    return req;
  }

  /**
   * Pre-authorize ONE specific operation (the operator is present and has
   * explicitly consented to this exact task + tool + args). Single-use by
   * default; optionally time-bounded. This is NOT a blanket standing grant.
   */
  grant(ref: OperationRef, opts: { uses?: number; ttlMs?: number } = {}): Grant {
    const ts = this.now();
    const g: Grant = {
      ...ref,
      usesLeft: opts.uses ?? 1,
      grantedAt: ts,
      expiresAt: opts.ttlMs !== undefined ? ts + opts.ttlMs : null,
    };
    this.grants.push(g);
    return g;
  }

  private matchGrant(ref: OperationRef): Grant | undefined {
    const ts = this.now();
    for (const g of this.grants) {
      if (g.taskId !== ref.taskId) continue;
      if (g.tool !== ref.tool) continue;
      if (g.argsSig !== ref.argsSig) continue;
      if (g.usesLeft !== null && g.usesLeft <= 0) continue;
      if (g.expiresAt !== null && ts > g.expiresAt) continue;
      return g;
    }
    return undefined;
  }

  /**
   * Does a specific operation have valid authorization RIGHT NOW?
   * True when: an approved pending-decision covers it, OR a live grant
   * covers it. A pending (undecided) request NEVER authorizes on its own —
   * the action must pause until the human decides.
   */
  isAuthorized(ref: OperationRef): boolean {
    const ts = this.now();
    for (const req of this.requests.values()) {
      if (req.status !== "pending") {
        if (
          req.status === "approved" &&
          req.taskId === ref.taskId &&
          req.tool === ref.tool &&
          req.argsSig === ref.argsSig
        ) {
          // Approved once; treat the approval as the standing decision for
          // this exact operation while it has not expired.
          if (req.expiresAt === null || ts <= req.expiresAt) return true;
        }
        continue;
      }
      if (req.taskId === ref.taskId && req.tool === ref.tool && req.argsSig === ref.argsSig) {
        if (req.expiresAt !== null && ts > req.expiresAt) {
          req.status = "expired";
        }
        // pending: not authorized until decided.
      }
    }
    const g = this.matchGrant(ref);
    if (g) {
      if (g.usesLeft !== null) g.usesLeft -= 1;
      return true;
    }
    return false;
  }

  /** Count of requests still awaiting a human decision. */
  pendingCount(): number {
    return [...this.requests.values()].filter((r) => r.status === "pending").length;
  }

  get requestCount(): number {
    return this.requests.size;
  }

  all(): AuthorizationRequest[] {
    return [...this.requests.values()];
  }
}
