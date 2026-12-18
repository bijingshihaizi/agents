/**
 * Subtask 11 — operation audit log tests.
 *
 * 验收标准 "敏感信息不出现在普通日志中": every persisted record is
 * recursively secret-masked; the audit is append-only JSONL and can be
 * read back for operator review.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditRecorder, maskSecrets, createAuditRecorder } from "../src/security/audit.js";

describe("maskSecrets", () => {
  const secrets = ["sk-supersecret123456", "ghp_abcdef1234567890abcd"];

  it("masks secrets in nested objects, arrays and strings", () => {
    const { value, redacted } = maskSecrets(
      { a: "key=" + "sk-supersecret123456", b: [{ c: "ghp_abcdef1234567890abcd" }], d: 7 },
      secrets,
    );
    expect(redacted).toBe(true);
    const flat = JSON.stringify(value);
    expect(flat).not.toContain("sk-supersecret123456");
    expect(flat).not.toContain("ghp_abcdef1234567890abcd");
    expect(flat).toContain("***");
    // non-secret data survives intact
    expect((value as { d: number }).d).toBe(7);
  });

  it("leaves clean values untouched", () => {
    const { value, redacted } = maskSecrets({ x: "hello" }, secrets);
    expect(redacted).toBe(false);
    expect(value).toEqual({ x: "hello" });
  });

  it("short secrets (<4 chars) are never masked (avoids mass redaction)", () => {
    const { value, redacted } = maskSecrets({ x: "ab" }, ["ab"]);
    expect(redacted).toBe(false);
    expect((value as { x: string }).x).toBe("ab");
  });
});

describe("AuditRecorder (persisted)", () => {
  let dir: string;
  let file: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ma-audit-"));
    file = path.join(dir, "audit.jsonl");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("appends masked JSONL records and reads them back", () => {
    const rec = new AuditRecorder({ file, secrets: ["tok-XYZ123456789"] });
    rec.record("token.rejected", { detail: { path: "/api/tasks/next", x: "tok-XYZ123456789" } });
    rec.record("task.cancel_requested", { taskId: "t-1", detail: { reason: "user stop" } });

    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);
    const [first, second] = lines.map((l) => JSON.parse(l)) as { kind: string; detail: Record<string, unknown>; redacted?: boolean }[];
    expect(first.kind).toBe("token.rejected");
    expect(first.detail.x).toBe("***"); // secret masked
    expect(first.redacted).toBe(true);
    expect(second.kind).toBe("task.cancel_requested");
    expect(second.detail.reason).toBe("user stop");
    expect(second.redacted).toBeUndefined(); // no secret present

    // read-back API
    const loaded = AuditRecorder.loadFile(file);
    expect(loaded.map((e) => e.kind)).toEqual(["token.rejected", "task.cancel_requested"]);
    // the raw file itself must not contain the secret
    expect(readFileSync(file, "utf8")).not.toContain("tok-XYZ123456789");
  });

  it("keeps memory bounded but the file complete", () => {
    const f2 = path.join(dir, "audit2.jsonl");
    const rec = new AuditRecorder({ file: f2, maxMemory: 5 });
    for (let i = 0; i < 50; i += 1) rec.record("auth.request", { detail: { i } });
    expect(rec.recent(5).length).toBe(5);
    expect(rec.recent(50).length).toBe(5); // memory cap
    expect(AuditRecorder.loadFile(f2).length).toBe(50); // file complete
  });
});

describe("createAuditRecorder factory", () => {
  it("defaults to <cwd>/logs/audit and supports in-memory mode", () => {
    const r = createAuditRecorder({ persistent: false });
    expect(r.filePath).toBeUndefined();
    expect(r.record("task.dispatched", { detail: {} }).kind).toBe("task.dispatched");
  });
});
