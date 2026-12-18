/**
 * Access-token verification (subtask 11 — security & authorization).
 *
 * The trusted-LAN phone-control interface authenticates with a shared
 * access token (MA_ACCESS_TOKEN). Two honest properties matter here:
 *
 *   - constant-time comparison: a plain `===` leaks how many leading
 *     characters match via timing;
 *   - a complete, explicit result: `verifyToken` reports the
 *     expected/actual state without ever echoing the token value
 *     itself (tokens must not appear in ordinary logs — 总体任务书 §9,
 *     子任务书 11 验收标准 "令牌错误请求被拒绝 / 敏感信息不出现在普通日志").
 *
 * Pure functions, no I/O: trivially unit-testable, reusable by the
 * BridgeServer, any future operator HTTP surface, and tests.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

export interface TokenVerifyResult {
  /** True only when a token is configured AND the supplied value matches it. */
  ok: boolean;
  /** The configured token is empty/absent: the interface is open on the trusted LAN. */
  notConfigured: boolean;
  /** The supplied value was missing/empty. */
  missing: boolean;
}

/**
 * Constant-time comparison of two strings. A length mismatch is returned as
 * non-equal (unavoidable; the length of the expected token is not itself a
 * classified secret in this deployment).
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Verify a supplied header value against the configured access token.
 * Never throws, never reveals the token in the result.
 */
export function verifyToken(expected: string | undefined, supplied: unknown): TokenVerifyResult {
  const configured = typeof expected === "string" && expected.length > 0;
  const present = typeof supplied === "string" && supplied.length > 0;
  if (!configured) return { ok: false, notConfigured: true, missing: true };
  if (!present) return { ok: false, notConfigured: false, missing: true };
  return { ok: timingSafeEqualStrings(expected, supplied), notConfigured: false, missing: false };
}

/** A fresh base64url access token for operator use (32 random bytes by default). */
export function generateAccessToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
