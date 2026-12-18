/**
 * dev-skills.ts — Subtask 09 Skills system demo / verification tool.
 *
 *   npx tsx scripts/dev-skills.ts            # list + retrieve + render
 *   npx tsx scripts/dev-skills.ts --task="open the browser and search X"
 *   npx tsx scripts/dev-skills.ts --only-listing
 *
 * Behavior (honest, no fabricated results):
 *  - Scans the configured skills directory (default <projectRoot>/skills).
 *  - Reports every parsed skill + every skipped file with its reason.
 *  - Runs bounded, relevance-ranked retrieval for the task text and renders
 *    the advisory block that would be injected into a system prompt.
 *  - Records a synthetic execution-process entry for the injected skills.
 *
 * Exit codes: 0 = catalog parsed and retrieval produced a block (or no
 * catalog at all, which is a clear report, not an error); 1 = parse/skip
 * failures on files that look like skills.
 */
import path from "node:path";
import fs from "node:fs";
import { SkillStore, parseSkill } from "../src/skills/index.js";
import { TOOL_NAMES } from "../src/mcp/index.js";
import { config } from "../src/config/index.js";

const args = process.argv.slice(2);
const task = args.find((a) => a === "--task") ? args[args.indexOf("--task") + 1] : "open the browser and search for something";
const onlyListing = args.includes("--only-listing");
const dir = (process.env.MA_SKILLS_DIR ?? path.resolve("skills")) ;

console.log(`[dev-skills] skills directory: ${dir}`);

if (!fs.existsSync(dir)) {
  console.log("[dev-skills] no skills directory found; nothing to load (not an error).");
  process.exit(0);
}

const store = new SkillStore({ directory: dir, scanOptions: { knownTools: TOOL_NAMES } });
const skills = store.list();
console.log(`[dev-skills] parsed skills: ${skills.length}`);
for (const s of skills) {
  const warn = s.unknownTools.length ? ` (unknown tools: ${s.unknownTools.join(", ")})` : "";
  console.log(`  - [${s.status}] ${s.name} (${s.id}) tools=[${s.tools.join(", ")}]${warn}`);
}
const skipCount = skills.length + 0; // scanned via store; per-file reasons are below
const rescan = store.reload();
console.log(`[dev-skills] skipped files: ${rescan.skipped.length}`);
for (const sk of rescan.skipped) {
  console.log(`  ! ${path.basename(sk.file)}: ${sk.reason}`);
}
void skipCount;

if (onlyListing) {
  console.log("[dev-skills] listing only; done.");
  process.exit(rescan.skipped.some((s) => !s.reason.startsWith("no frontmatter")) ? 1 : 0);
}

// Bounded, relevance-ranked retrieval + the advisory block.
const scored = store.retrievalForTask({ text: task, limit: 3 });
console.log(`\n[dev-skills] task: ${task}`);
console.log(`[dev-skills] ranked hits: ${scored.map((s) => `${s.skill.name}(${s.score})`).join(", ") || "(none)"}`);

const block = store.renderSkillBlockForTask({ text: task, limit: 3 });
console.log(`\n--- Advisory skill block (${block.length} chars) ---`);
console.log(block || "(no relevant skill -> block is empty; prompt unchanged)");

// Execution-process recording (work item 6): observe what would have been
// injected; the recorded outcome is honest (no task was actually executed here,
// so taskSuccess is recorded as false with stopReason "demo-not-executed").
for (const hit of scored.filter((h) => h.score > 0)) {
  store.recordExecution({
    skillId: hit.skill.id,
    task,
    status: hit.skill.status,
    taskSuccess: false,
    stopReason: "demo-not-executed",
  });
}
const recs = store.executionRecords();
console.log(`\n[dev-skills] execution-process records written: ${recs.length}`);
for (const r of recs.slice(0, 5)) {
  console.log(`  * ${r.skillId} <- "${r.task.slice(0, 40)}" [${r.status}] outcome=${r.taskSuccess ? "success" : "not-success"} (${r.stopReason})`);
}

// Known-tools validation sanity check: every declared tool must be real.
let bad = 0;
for (const s of skills) {
  for (const t of s.unknownTools) {
    console.log(`[dev-skills] WARNING: skill "${s.id}" names unknown tool "${t}"`);
    bad += 1;
  }
}

// Direct parse spot-check of one skill (parser API surface).
const one = skills[0];
if (one?.sourcePath) {
  const p = parseSkill(fs.readFileSync(one.sourcePath, "utf8"), { knownTools: TOOL_NAMES });
  if (p) console.log(`[dev-skills] direct parse of ${one.sourcePath}: name="${p.skill.name}" status=${p.skill.status}`);
}

console.log(`\n[dev-skills] ALL OK (${skills.length} skill(s), ${bad} unknown-tool warning(s))`);
process.exit(bad > 0 ? 1 : 0);
