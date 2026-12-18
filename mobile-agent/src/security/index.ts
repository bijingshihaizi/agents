/**
 * Security & authorization (subtask 11 — 安全与授权机制).
 *
 * Public surface of the security layer. Design principles (子任务书 11):
 *
 *   - 高风险动作必须暂停执行并等待用户明确授权; a model's judgment that a
 *     task is "reasonable" can NEVER auto-skip the gate.
 *   - 授权关联具体任务和操作 (taskId + tool + canonical args signature),
 *     single-use, optionally time-bounded — never an open-ended blanket grant.
 *   - 敏感信息不出现在普通日志中: every persisted security record is run
 *     through recursive secret masking; the access token is compared in
 *     constant time and never echoed.
 *
 * Modules:
 *   tokens.ts            — constant-time access-token verification
 *   device-identity.ts   — device identity + trusted-device rules
 *   param-validation.ts  — centralized request-parameter validation rules
 *   high-risk.ts         — high-risk action identification (candidate detector)
 *   authorization.ts     — scoped authorization requests / grants / expiry
 *   audit.ts             — append-only, masked JSONL operation audit log
 *   cancel.ts            — operator cancellation of the current task
 */
import { AuditRecorder } from "./audit.js";
import type { RiskContext, RiskFinding } from "./high-risk.js";
import type { AuthorizationService } from "./authorization.js";

export * from "./tokens.js";
export * from "./device-identity.js";
export * from "./param-validation.js";
export * from "./high-risk.js";
export * from "./authorization.js";
export * from "./audit.js";
export * from "./cancel.js";

/**
 * Opt-in security context for one TaskEngine run (subtask 11 work items 7/8/9).
 *
 * When set, the engine gate additionally flags CONTENT-based high-risk calls
 * (via the classifier) and scopes every approval to this task + the exact
 * operation. When omitted, the engine behaves exactly as of subtask 07
 * (name-set gating, per-run cache) — subtask 11 is strictly additive.
 */
export interface SecurityOptions {
  /** Scoped authorization store (approvals tied to task + operation, single-use). */
  authorization?: AuthorizationService;
  /** Operation audit recorder; events are masked before persistence. */
  audit?: AuditRecorder;
  /** Risk detector; defaults to the built-in `assessCallRisk` heuristics. */
  classifier?: (tool: string, args: Record<string, unknown>, ctx: RiskContext) => RiskFinding;
  /** Task id approvals are bound to (default: the trace's taskId, else generated). */
  taskId?: string;
  /** Extra tool names that always require authorization (unioned with detection). */
  highRiskTools?: string[];
}

