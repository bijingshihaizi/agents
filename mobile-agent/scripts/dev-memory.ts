/**
 * Subtask 08 — Memory system demo / persistence proof (dev tooling).
 *
 *   npm run memory:demo
 *
 * Writes memories into the real data directory (<dataDir>/memory/memory.db),
 * reopens the database to prove restart persistence, runs relevance search
 * and bounded context retrieval, shows the Markdown export, and attempts a
 * secret write (which must be rejected).
 *
 * Exit codes: 0 = all steps OK, 1 = failure, 2 = unexpected secret accepted.
 */
import path from "node:path";
import fs from "node:fs";
import { config } from "../src/config/index.js";
import {
  MemoryStore,
  MemorySecretDetectedError,
  defaultMemoryDbPath,
  exportToMarkdown,
  importFromMarkdown,
} from "../src/memory/index.js";

const dbFile = defaultMemoryDbPath(config); // resolves <dataDir>/memory/memory.db (or MA_MEMORY_DB)
console.log(`[memory:demo] database: ${dbFile}`);

// 1. Open (or create) the store — this also proves reopening an existing DB.
const store = new MemoryStore({ databaseFile: dbFile });
console.log(`[memory:demo] existing memories: ${store.total()}`);

// 2. Write one verified experience memory + one profile memory (idempotent-ish:
//    only add when absent, so repeated runs do not grow the store).
if (!store.list({ tag: "demo" }).some((r) => r.title === "demo: HUAWEI browser launch")) {
  store.add({
    category: "experience",
    title: "demo: HUAWEI browser launch",
    content: "On HUAWEI SEA-AL00 (1080x2340), launch the browser via phone_launch_app name='浏览器'; Chrome package names do not resolve.",
    tags: ["demo", "browser", "huawei"],
    confidence: "verified",
    sourceKind: "manual",
    source: "memory:demo",
  });
  store.add({
    category: "profile",
    title: "demo: user language preference",
    content: "User communicates in Chinese; replies should default to Chinese unless asked otherwise.",
    tags: ["demo", "language"],
    confidence: "unverified",
    sourceKind: "manual",
    source: "memory:demo",
  });
}
console.log(`[memory:demo] after writes: ${store.total()} memories`);

// 3. Persistence proof: close, reopen, read back.
store.close();
const reopened = new MemoryStore({ databaseFile: dbFile });
const demo = reopened.list({ tag: "demo" });
console.log(`[memory:demo] after restart (close+reopen): ${demo.length} demo memories survived`);
if (demo.length < 2) {
  console.error("[memory:demo] FAIL: memories did not survive restart");
  process.exit(1);
}

// 4. Task-relevance search.
const hits = reopened.search({ text: "browser huawei launch", limit: 5 });
console.log(`[memory:demo] relevance search "browser huawei launch" -> ${hits.length} hit(s); top: ${hits[0]?.title ?? "(none)"}`);
if (hits.length === 0) {
  console.error("[memory:demo] FAIL: relevance search returned nothing for a known term");
  process.exit(1);
}

// 5. Bounded context block for a hypothetical task.
// One sub-query per concept; retrieveForContext searches each independently and
    // unions the results (FTS5 ANDs terms WITHIN one sub-query, so keep them split).
    // The block is populated because "browser"/"settings" occur in the demo memories.
    const block = reopened.contextBlockFor(["browser", "settings"], { limit: 4 });
console.log("[memory:demo] context block (" + block.length + " chars):");
console.log(block || "(empty store -> empty block)");

// 6. Markdown export (into <dataDir>/memory/export/) + re-import into a scratch DB.
const exportDir = path.join(path.dirname(dbFile), "export");
const files = exportToMarkdown(reopened, { directory: exportDir });
console.log(`[memory:demo] exported ${files.length} markdown file(s) to ${exportDir}`);
const scratchDir = path.join(path.dirname(dbFile), "scratch");
fs.rmSync(scratchDir, { recursive: true, force: true });
fs.mkdirSync(scratchDir, { recursive: true });
const scratch = new MemoryStore({ databaseFile: path.join(scratchDir, "scratch.db") });
const imported = importFromMarkdown(scratch, exportDir);
console.log(`[memory:demo] re-imported ${imported.imported} into scratch db (${imported.skipped.length} skipped, ${imported.secretRejected.length} secret-rejected)`);
scratch.close();

// 7. Secret guard must reject credential-like writes.
let secretRejected = false;
try {
  reopened.add({
    category: "profile",
    title: "demo: must-not-store credentials",
    content: "password: hunter2secret",
  });
} catch (e) {
  secretRejected = e instanceof MemorySecretDetectedError;
  console.log(`[memory:demo] secret write correctly rejected (${e instanceof MemorySecretDetectedError ? "MemorySecretDetectedError" : String(e)})`);
}
if (!secretRejected) {
  console.error("[memory:demo] FAIL: a secret-bearing memory was NOT rejected");
  reopened.close();
  process.exit(2);
}

reopened.close();
console.log("[memory:demo] ALL OK");
process.exit(0);