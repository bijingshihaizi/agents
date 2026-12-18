/**
 * Subtask 08 — MemoryStore unit tests.
 *
 * Uses a temp-directory SQLite file for every test so there is zero
 * contamination. Covers all 5 acceptance criteria from the task book:
 *   1. 重启程序后记忆仍然存在（close + reopen）
 *   2. 能查询指定类别记忆（list({category})）
 *   3. 能修改和删除记忆（update / delete）
 *   4. Agent 能读取与当前任务相关的记忆（search / retrieveForContext）
 *   5. 不相关记忆不会大量污染上下文（contextBlockFor bounded）
 * Plus:
 *   - secret blocking (密码/Token 不写入)
 *   - Markdown import/export round-trip
 *   - confidence / source recording
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  MemoryStore,
  MemorySecretDetectedError,
  detectSecrets,
  MEMORY_CATEGORIES,
} from "../src/memory/store.js";
import {
  memoryToMarkdown,
  markdownToMemory,
  exportToMarkdown,
  importFromMarkdown,
} from "../src/memory/markdown.js";

let dir: string;
let store: MemoryStore;

function dbPath(name = "mem.db"): string {
  return path.join(dir, name);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-mem-"));
  store = new MemoryStore({ databaseFile: dbPath() });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 验收 1: 重启程序后记忆仍然存在 ----------------------------------------------

describe("restart persistence (验收 1)", () => {
  it("memories survive close + reopen of the same database file", () => {
    const rec = store.add({
      category: "experience",
      title: "Launch settings",
      content: "phone_launch_app with com.android.settings works on HUAWEI SEA-AL00",
      tags: ["settings", "huawei"],
      confidence: "verified",
      sourceKind: "task-summary",
      source: "task-abc-123",
    });
    const id = rec.id;
    store.close();

    const reopened = new MemoryStore({ databaseFile: dbPath() });
    const found = reopened.getById(id);
    expect(found).not.toBeNull();
    expect(found!.title).toBe("Launch settings");
    expect(found!.confidence).toBe("verified");
    expect(found!.sourceKind).toBe("task-summary");
    expect(found!.source).toBe("task-abc-123");
    expect(reopened.total()).toBe(1);
    reopened.close();
  });

  it("database file is created on disk and exists() reports true", () => {
    expect(store.exists()).toBe(true);
    expect(fs.existsSync(dbPath())).toBe(true);
  });
});

// ---- 验收 2: 能查询指定类别记忆 ---------------------------------------------------

describe("query by category (验收 2)", () => {
  beforeEach(() => {
    store.add({ category: "profile", title: "pref", content: "likes dark mode" });
    store.add({ category: "profile", title: "pref2", content: "prefers Chinese" });
    store.add({ category: "project", title: "proj", content: "mobile agent" });
    store.add({ category: "experience", title: "exp", content: "launch app" });
    store.add({ category: "session", title: "sess", content: "task history" });
  });

  it("list by single category returns only that category", () => {
    const profiles = store.list({ category: "profile" });
    expect(profiles).toHaveLength(2);
    for (const r of profiles) expect(r.category).toBe("profile");
  });

  it("list by multiple categories returns only those", () => {
    const multi = store.list({ categories: ["project", "session"] });
    expect(multi).toHaveLength(2);
    const cats = new Set(multi.map((r) => r.category));
    expect(cats.has("project")).toBe(true);
    expect(cats.has("session")).toBe(true);
    expect(cats.has("profile")).toBe(false);
  });

  it("count by category", () => {
    expect(store.count({ category: "profile" })).toBe(2);
    expect(store.count({ category: "experience" })).toBe(1);
  });

  it("list all returns all 5 by default", () => {
    expect(store.list()).toHaveLength(5);
  });
});

// ---- 验收 3: 能修改和删除记忆 ------------------------------------------------------

describe("update and delete (验收 3)", () => {
  it("update changes content, bumps version, keeps id", () => {
    const rec = store.add({
      category: "experience",
      title: "exp",
      content: "old text",
      confidence: "inferred",
    });
    const updated = store.update(rec.id, { content: "new text", confidence: "verified" });
    expect(updated.id).toBe(rec.id);
    expect(updated.content).toBe("new text");
    expect(updated.confidence).toBe("verified");
    expect(updated.version).toBe(2);
    expect(updated.createdAt).toBe(rec.createdAt);
    expect(updated.updatedAt).toBeGreaterThanOrEqual(rec.updatedAt);
  });

  it("update with externalId set", () => {
    const rec = store.add({ category: "project", title: "p", content: "c", externalId: "proj-1" });
    const found = store.getByExternalId("proj-1");
    expect(found?.id).toBe(rec.id);
  });

  it("delete removes the record", () => {
    const rec = store.add({ category: "session", title: "s", content: "c" });
    expect(store.delete(rec.id)).toBe(true);
    expect(store.getById(rec.id)).toBeNull();
    expect(store.delete(rec.id)).toBe(false); // second delete is a no-op
  });

  it("unknown category throws TypeError", () => {
    expect(() => store.add({ category: "bogus" as never, title: "x", content: "y" })).toThrow(
      /unknown category/,
    );
  });

  it("unknown confidence throws TypeError", () => {
    expect(() =>
      store.add({ category: "project", title: "x", content: "y", confidence: "certain" as never }),
    ).toThrow(/unknown confidence/);
  });
});

// ---- 验收 4: Agent 能读取与当前任务相关的记忆 ---------------------------------------

describe("task-relevance search (验收 4)", () => {
  beforeEach(() => {
    store.add({
      category: "experience",
      title: "Launch Chrome on HUAWEI",
      content: "Use phone_launch_app with name 浏览器 not com.android.chrome on HUAWEI SEA-AL00",
      tags: ["chrome", "huawei", "browser"],
      confidence: "verified",
      sourceKind: "task-summary",
      source: "task-chrome-1",
    });
    store.add({
      category: "experience",
      title: "Open settings",
      content: "phone_launch_app com.android.settings works reliably",
      tags: ["settings"],
      confidence: "verified",
      sourceKind: "task-summary",
      source: "task-settings-1",
    });
    store.add({
      category: "profile",
      title: "User prefers dark mode",
      content: "User always keeps the phone in dark mode",
      tags: ["dark", "pref"],
      confidence: "unverified",
      sourceKind: "user",
    });
  });

  it("search returns the most relevant memory first for a Chrome query", () => {
    const hits = store.search({ text: "chrome huawei browser", limit: 5 });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const top = hits[0];
    expect(top.title).toContain("Chrome");
    expect(top.confidence).toBe("verified");
  });

  it("search with a settings query returns the settings memory", () => {
    const hits = store.search({ text: "settings com.android", limit: 5 });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const ids = new Set(hits.map((h) => h.id));
    const settingsRec = store.list({ category: "experience" }).find((r) =>
      r.content.includes("com.android.settings"),
    );
    expect(ids.has(settingsRec!.id)).toBe(true);
  });

  it("search restricted to one category", () => {
    const hits = store.search({ text: "settings", categories: ["experience"], limit: 10 });
    for (const r of hits) expect(r.category).toBe("experience");
  });

  it("retrieveForContext deduplicates and returns a bounded block", () => {
    const { records, block } = store.retrieveForContext(["chrome huawei", "settings"], { limit: 5 });
    // Two relevant memories max in this small store
    expect(records.length).toBeLessThanOrEqual(5);
    // All records have a score
    for (const r of records) expect(r.score).toBeDefined();
    // Block is non-empty when records exist
    expect(block.length).toBeGreaterThan(0);
    // Block is capped at 4000 chars
    expect(block.length).toBeLessThanOrEqual(4000);
  });

  it("retrieveForContext returns empty block when no memories match", () => {
    const { records, block } = store.retrieveForContext(["zzzz_nonexistent"], { limit: 5 });
    expect(records).toHaveLength(0);
    expect(block).toBe("");
  });

  it("contextBlockFor is empty on a fresh empty store", () => {
    const empty = new MemoryStore({ databaseFile: dbPath("empty.db") });
    expect(empty.contextBlockFor(["anything"])).toBe("");
    empty.close();
  });
});

// ---- 验收 5: 不相关记忆不会大量污染上下文 ------------------------------------------

describe("context block bounded (验收 5)", () => {
  it("100 memories → context block stays under 4000 chars", () => {
    for (let i = 0; i < 100; i++) {
      store.add({
        category: "session",
        title: `Task ${i}`,
        content: `x`.repeat(200),
        tags: [`t${i % 10}`],
      });
    }
    const { block } = store.retrieveForContext(["task"], { limit: 20 });
    expect(block.length).toBeLessThanOrEqual(4000);
    expect(block).toContain("Task");
    // Only up to 20 records make it into the block
    const count = block.split("\n").filter((l) => l.startsWith("[session/")).length;
    expect(count).toBeLessThanOrEqual(20);
  });
});

// ---- 秘密拦截 ----------------------------------------------------------------------

describe("secret detection (密码/Token 不写入)", () => {
  it("detectSecrets catches a password assignment", () => {
    expect(detectSecrets("password: hunter2secret")).toContain("password-assignment");
  });

  it("detectSecrets catches a bearer token", () => {
    expect(detectSecrets("Authorization: Bearer sk-abc123def456ghij7890klmn")).toContain(
      "bearer-token",
    );
  });

  it("detectSecrets catches a high-entropy random string", () => {
    const high = "aB3fGhJkLmNoPqRsTuVwXy0z123456789";
    expect(detectSecrets(`token ${high}`)).toContain("high-entropy-token");
  });

  it("detectSecrets does NOT flag a normal sentence", () => {
    const hits = detectSecrets("The user wants to open the settings app and confirm it is in the foreground");
    expect(hits).toHaveLength(0);
  });

  it("MemoryStore.add rejects a memory that looks like it contains a secret", () => {
    expect(() =>
      store.add({
        category: "profile",
        title: "my credentials",
        content: "password: hunter2secret",
      }),
    ).toThrow(MemorySecretDetectedError);
  });

  it("MemoryStore.update rejects a patch that introduces a secret", () => {
    const rec = store.add({ category: "project", title: "ok", content: "clean" });
    expect(() => store.update(rec.id, { content: "api_key=abc123def456ghi" })).toThrow(
      MemorySecretDetectedError,
    );
  });

  it("secret-bearing markdown import is rejected, not written", () => {
    const file = path.join(dir, "secret.md");
    fs.writeFileSync(
      file,
      `---\ncategory: profile\ntitle: "creds"\nconfidence: unverified\nsource_kind: user\n---\npassword: hunter2secret\n`,
      "utf8",
    );
    const res = importFromMarkdown(store, dir);
    expect(res.secretRejected.length).toBe(1);
    expect(res.imported).toBe(0);
    expect(store.total()).toBe(0);
  });
});

// ---- 可信度标识 --------------------------------------------------------------------

describe("confidence recording", () => {
  it("unverified model inference is recorded with the right sourceKind", () => {
    const rec = store.add({
      category: "experience",
      title: "inferred",
      content: "Model guessed this",
      confidence: "inferred",
      sourceKind: "model-inference",
      source: "model:agnes-3.0-flash",
    });
    expect(rec.confidence).toBe("inferred");
    expect(rec.sourceKind).toBe("model-inference");
    expect(rec.source).toContain("model:");
  });

  it("verified user-stated preference", () => {
    const rec = store.add({
      category: "profile",
      title: "user likes dark mode",
      content: "User explicitly stated preference for dark mode",
      confidence: "verified",
      sourceKind: "user",
    });
    expect(rec.confidence).toBe("verified");
    expect(rec.sourceKind).toBe("user");
  });
});

// ---- Markdown 导入/导出 -------------------------------------------------------------

describe("markdown import/export", () => {
  it("export → import round-trip preserves title/content/confidence", () => {
    store.add({
      category: "experience",
      title: "Launch settings",
      content: "com.android.settings works on HUAWEI SEA-AL00",
      tags: ["settings", "huawei"],
      confidence: "verified",
      sourceKind: "task-summary",
      source: "task-1",
      externalId: "exp-settings",
    });
    const outDir = path.join(dir, "export");
    const files = exportToMarkdown(store, { directory: outDir });
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(files[0], "utf8")).toContain("Launch settings");

    // Import into a fresh store
    const freshDir = path.join(dir, "fresh");
    fs.mkdirSync(freshDir, { recursive: true });
    const freshStore = new MemoryStore({ databaseFile: path.join(freshDir, "mem.db") });
    const res = importFromMarkdown(freshStore, outDir);
    expect(res.imported).toBe(1);
    const rec = freshStore.getByExternalId("exp-settings");
    expect(rec).not.toBeNull();
    expect(rec!.title).toBe("Launch settings");
    expect(rec!.content).toBe("com.android.settings works on HUAWEI SEA-AL00");
    expect(rec!.confidence).toBe("verified");
    freshStore.close();
  });

  it("markdownToMemory returns null for a file without frontmatter", () => {
    expect(markdownToMemory("just some text no frontmatter")).toBeNull();
  });

  it("memoryToMarkdown produces parseable output", () => {
    store.add({
      category: "project",
      title: "proj title",
      content: "multi\nline\nbody",
      tags: ["a", "b"],
      confidence: "unverified",
    });
    const rec = store.list()[0];
    const md = memoryToMarkdown(rec);
    const reparsed = markdownToMemory(md);
    expect(reparsed).not.toBeNull();
    expect(reparsed!.title).toBe("proj title");
    expect(reparsed!.content).toContain("multi");
    expect(reparsed!.tags).toEqual(["a", "b"]);
  });
});

// ---- 列表与计数 ----------------------------------------------------------------------

describe("list and count", () => {
  it("list with limit caps results", () => {
    for (let i = 0; i < 5; i++) store.add({ category: "session", title: `s${i}`, content: `c${i}` });
    expect(store.list({ limit: 3 })).toHaveLength(3);
    expect(store.list()).toHaveLength(5);
  });

  it("list filtered by tag", () => {
    store.add({ category: "experience", title: "a", content: "x", tags: ["foo"] });
    store.add({ category: "experience", title: "b", content: "y", tags: ["bar"] });
    store.add({ category: "experience", title: "c", content: "z", tags: ["foo", "baz"] });
    const byTag = store.list({ tag: "foo" });
    expect(byTag).toHaveLength(2);
  });

  it("list filtered by confidence", () => {
    store.add({ category: "project", title: "v", content: "c", confidence: "verified" });
    store.add({ category: "project", title: "i", content: "c", confidence: "inferred" });
    expect(store.list({ confidence: "verified" })).toHaveLength(1);
    expect(store.list({ confidence: "inferred" })).toHaveLength(1);
  });
});