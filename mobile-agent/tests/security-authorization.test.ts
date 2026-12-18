/**
 * Subtask 11 — scoped authorization service tests.
 *
 * 子任务书 §要求:
 *   - 高风险动作必须暂停执行并等待用户明确授权;
 *   - 不能因为模型判断任务合理,就自动跳过授权;
 *   - 授权必须关联具体任务和操作,不能无限期授权所有未来操作.
 *
 * The service never auto-approves: a pending request alone does not
 * authorize. Only an explicit human decision (decide) or a scoped,
 * single-use, expirable grant does.
 */
import { describe, it, expect } from "vitest";
import { AuthorizationService, canonicalArgs } from "../src/security/authorization.js";

function svc(clock: number, opts: Partial<Parameters<typeof newAuthorization>[1]> = {}) {
  let t = clock;
  let idc = 0;
  return new AuthorizationService({ now: () => t, newId: () => `req-${++idc}`, ...opts });
}
function newAuthorization(o?: { now?: () => number; newId?: () => string }) {
  return new AuthorizationService(o);
}

describe("canonicalArgs", () => {
  it("is order-stable and deterministic", () => {
    expect(canonicalArgs({ b: 2, a: 1 })).toBe(canonicalArgs({ a: 1, b: 2 }));
    expect(canonicalArgs({ x: 1 })).not.toBe(canonicalArgs({ x: 2 }));
  });
});

describe("AuthorizationService — pending request alone never authorizes", () => {
  it("a pending request is NOT a grant (the call must pause)", () => {
    const a = new AuthorizationService();
    const ref = { taskId: "t1", tool: "phone_input", argsSig: canonicalArgs({ text: "pay" }) };
    const req = a.request(ref, { categories: ["payment"], reasons: ["payment text"] });
    expect(req.status).toBe("pending");
    // Model reasoning that "it is reasonable" must NOT auto-approve:
    expect(a.isAuthorized(ref)).toBe(false);
  });

  it("a later approval authorizes exactly that task+operation", () => {
    const a = new AuthorizationService();
    const ref = { taskId: "t1", tool: "phone_input", argsSig: canonicalArgs({ text: "pay 100" }) };
    const req = a.request(ref, { categories: ["payment"], reasons: [] });
    expect(a.decide(req.requestId, true).status).toBe("approved");
    expect(a.isAuthorized(ref)).toBe(true);
    // A DIFFERENT operation (different args) is still NOT authorized:
    expect(a.isAuthorized({ taskId: "t1", tool: "phone_input", argsSig: canonicalArgs({ text: "other" }) })).toBe(false);
    // A DIFFERENT task is still NOT authorized:
    expect(a.isAuthorized({ taskId: "t2", tool: "phone_input", argsSig: ref.argsSig })).toBe(false);
  });

  it("a denial blocks the operation", () => {
    const a = new AuthorizationService();
    const ref = { taskId: "t1", tool: "phone_click", argsSig: canonicalArgs({ x: 1, y: 2 }) };
    const req = a.request(ref, { categories: ["legal_finance"], reasons: [] });
    a.decide(req.requestId, false, "user said no");
    expect(a.isAuthorized(ref)).toBe(false);
  });
});

describe("AuthorizationService — grants are scoped and single-use", () => {
  it("a single-use grant covers exactly one matching operation", () => {
    const a = new AuthorizationService();
    const ref = { taskId: "t1", tool: "phone_click", argsSig: canonicalArgs({ x: 5 }) };
    a.grant(ref);
    expect(a.isAuthorized(ref)).toBe(true);
    expect(a.isAuthorized(ref)).toBe(false); // consumed
  });

  it("a grant does NOT authorize a different task or tool or args", () => {
    const a = new AuthorizationService();
    const ref = { taskId: "t1", tool: "phone_click", argsSig: canonicalArgs({ x: 5 }) };
    a.grant(ref);
    expect(a.isAuthorized({ taskId: "t2", tool: "phone_click", argsSig: ref.argsSig })).toBe(false);
    expect(a.isAuthorized({ taskId: "t1", tool: "phone_back", argsSig: ref.argsSig })).toBe(false);
    expect(a.isAuthorized({ taskId: "t1", tool: "phone_click", argsSig: canonicalArgs({ x: 6 }) })).toBe(false);
  });
});

describe("AuthorizationService — time expiry", () => {
  it("a TTL-bound request expires and stops authorizing", () => {
    let t = 1_000_000;
    const a = new AuthorizationService({ now: () => t, defaultTtlMs: 1000 });
    const ref = { taskId: "t1", tool: "phone_input", argsSig: canonicalArgs({ text: "x" }) };
    const req = a.request(ref, { categories: [], reasons: [] });
    expect(req.expiresAt).toBe(1_000_000 + 1000);
    a.decide(req.requestId, true);
    expect(a.isAuthorized(ref)).toBe(true); // within TTL
    t = 1_000_000 + 2000; // past expiry
    expect(a.isAuthorized(ref)).toBe(false);
  });

  it("a pending request that times out becomes expired and never authorizes", () => {
    let t = 0;
    const a = new AuthorizationService({ now: () => t, defaultTtlMs: 100 });
    const ref = { taskId: "t1", tool: "phone_launch_app", argsSig: canonicalArgs({}) };
    a.request(ref, { categories: [], reasons: [] });
    t = 10_000; // far past
    expect(a.isAuthorized(ref)).toBe(false);
  });

  it("a time-bounded grant stops working after its window", () => {
    let t = 0;
    const a = new AuthorizationService({ now: () => t });
    const ref = { taskId: "t1", tool: "phone_click", argsSig: canonicalArgs({ x: 1 }) };
    a.grant(ref, { ttlMs: 500 });
    expect(a.isAuthorized(ref)).toBe(true);
    t = 10_000;
    expect(a.isAuthorized(ref)).toBe(false);
  });
});

describe("AuthorizationService — bookkeeping", () => {
  it("tracks pending count and total requests", () => {
    const a = new AuthorizationService();
    const r1 = a.request({ taskId: "t", tool: "a", argsSig: "1" }, { categories: [], reasons: [] });
    const r2 = a.request({ taskId: "t", tool: "b", argsSig: "2" }, { categories: [], reasons: [] });
    expect(a.pendingCount()).toBe(2);
    a.decide(r1.requestId, true);
    expect(a.pendingCount()).toBe(1);
    expect(a.requestCount).toBe(2);
    expect(a.all().map((x) => x.status)).toEqual(["approved", "pending"]);
  });

  it("ignores a late decision on an already-decided request (no rescue)", () => {
    const a = new AuthorizationService();
    const r = a.request({ taskId: "t", tool: "a", argsSig: "1" }, { categories: [], reasons: [] });
    a.decide(r.requestId, false);
    a.decide(r.requestId, true); // late "approve" must not flip the denial
    expect(a.all()[0].status).toBe("denied");
  });
});
