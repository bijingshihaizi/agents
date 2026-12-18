/**
 * Subtask 11 — token verification tests.
 *
 * 验收标准 "令牌错误请求被拒绝" + "敏感信息不出现在普通日志中":
 *   - wrong / missing / empty tokens are rejected with a clear result;
 *   - the result struct NEVER contains the token value itself;
 *   - comparison is constant-time.
 */
import { describe, it, expect } from "vitest";
import {
  verifyToken,
  timingSafeEqualStrings,
  generateAccessToken,
} from "../src/security/tokens.js";

describe("verifyToken", () => {
  it("returns notConfigured when no expected token is set", () => {
    expect(verifyToken(undefined, "whatever")).toEqual({ ok: false, notConfigured: true, missing: true });
    expect(verifyToken("", "whatever")).toEqual({ ok: false, notConfigured: true, missing: true });
  });

  it("rejects a missing supplied value for a configured token", () => {
    const r = verifyToken("s3cret-token", undefined);
    expect(r).toEqual({ ok: false, notConfigured: false, missing: true });
    expect(r.missing).toBe(true);
  });

  it("rejects a wrong token", () => {
    const r = verifyToken("correct-token", "wrong-token");
    expect(r.ok).toBe(false);
    expect(r.missing).toBe(false);
    // The result must not echo either token value.
    expect(JSON.stringify(r)).not.toContain("correct-token");
  });

  it("accepts the exact token", () => {
    expect(verifyToken("correct-token", "correct-token").ok).toBe(true);
  });

  it("rejects a non-string supplied value", () => {
    expect(verifyToken("correct-token", { x: 1 }).ok).toBe(false);
    expect(verifyToken("correct-token", null).ok).toBe(false);
  });
});

describe("timingSafeEqualStrings", () => {
  it("is true only for identical strings", () => {
    expect(timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(timingSafeEqualStrings("abc", "abd")).toBe(false);
    expect(timingSafeEqualStrings("abc", "ab")).toBe(false);
    expect(timingSafeEqualStrings("", "")).toBe(true);
  });
});

describe("generateAccessToken", () => {
  it("produces a base64url token of the expected byte length", () => {
    const t = generateAccessToken(32);
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    // 32 bytes base64url = 43 chars (no padding).
    expect(t.length).toBe(43);
  });

  it("is unpredictable (two calls differ)", () => {
    expect(generateAccessToken(32)).not.toBe(generateAccessToken(32));
  });
});
