/**
 * Subtask 09 — SkillStore tests (work items 3–6: 加载 / 检索 / 按任务注入 / 执行过程记录).
 *
 * Verifies the four constraints from the subtask book:
 *   - 不得一次性将所有 Skill 全部注入模型   -> retrievalForTask/renderSkillBlockForTask are bounded
 *   - Skill 不能代替权限检查               -> the block text carries the "never bypass MCP/authorization" note
 *   - Skill 不得将未验证的经验写成确定事实    -> unverified skills are labelled [unverified]
 *   - Skill 不得直接绕过 MCP 操作手机        -> execution still flows through the MCP tools (asserted by the agent tests)
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SkillStore } from "../src/skills/store.js";
import type { Skill } from "../src/skills/types.js";

function makeSkill(over: Partial<Skill> = {}): Skill {
  return {
    id: "test",
    name: "test-skill",
    description: "a test skill",
    scenario: "test scenario",
    preconditions: "device online",
    tools: ["phone_launch_app"],
    steps: "launch the app",
    success: "app foreground",
    failure: "retry once",
    risk: "low",
    status: "verified",
    tags: ["test"],
    unknownTools: [],
    ...over,
  };
}

describe("SkillStore: bounded retrieval (work item 4)", () => {
  it("returns a bounded, relevance-ranked result set", () => {
    const skills = [
      makeSkill({ id: "browser", name: "open browser", description: "open the browser", tools: ["phone_launch_app"], tags: ["browser", "web"] }),
      makeSkill({ id: "settings", name: "open settings", description: "open settings app", tools: ["phone_launch_app"], tags: ["settings"] }),
      makeSkill({ id: "common", name: "inspect screen", description: "inspect the screen", tools: ["phone_get_screen"], tags: ["methodology"] }),
    ];
    const store = new SkillStore({ skills });
    // "browser" should rank the browser skill first
    const hits = store.retrievalForTask({ text: "open the browser", limit: 2 });
    expect(hits[0].skill.id).toBe("browser");
    // "inspect the screen" should rank the common skill first
    const hits2 = store.retrievalForTask({ text: "inspect the screen", limit: 2 });
    expect(hits2[0].skill.id).toBe("common");
  });

  it("honours the limit (never returns more than limit skills)", () => {
    const skills = Array.from({ length: 10 }, (_, i) =>
      makeSkill({ id: `s${i}`, name: `skill ${i}`, description: `desc ${i}`, tags: ["same"] }),
    );
    const store = new SkillStore({ skills });
    const hits = store.retrievalForTask({ text: "same", limit: 3 });
    expect(hits.length).toBe(3);
  });

  it("filters by status", () => {
    const skills = [
      makeSkill({ id: "v", name: "verified one", status: "verified", description: "a" }),
      makeSkill({ id: "u", name: "unverified one", status: "unverified", description: "a" }),
    ];
    const store = new SkillStore({ skills });
    expect(store.retrievalForTask({ text: "a", status: ["verified"], limit: 5 }).map((h) => h.skill.id)).toEqual(["v"]);
    expect(store.retrievalForTask({ text: "a", status: ["unverified"], limit: 5 }).map((h) => h.skill.id)).toEqual(["u"]);
  });

  it("demotes a skill that shares none of the requested tools", () => {
    const skills = [
      makeSkill({ id: "click", name: "click things", tools: ["phone_click"], description: "click" }),
      makeSkill({ id: "launch", name: "launch apps", tools: ["phone_launch_app"], description: "launch click" }),
    ];
    const store = new SkillStore({ skills });
    const hits = store.retrievalForTask({ text: "click launch", tools: ["phone_launch_app"], limit: 5 });
    // Both mention "click"; launch also shares the requested tool. launch should not be ranked BELOW click because of the tool demotion alone.
    expect(hits[0].skill.id).toBe("launch");
  });
});

describe("SkillStore: advisory block rendering (work item 5)", () => {
  it("renders an advisory block only when there is a relevant hit", () => {
    const store = new SkillStore({ skills: [makeSkill({ id: "x", name: "open browser", description: "open the browser" })] });
    const withHit = store.renderSkillBlockForTask({ text: "open the browser", limit: 3 });
    expect(withHit).toContain("open browser");
    expect(withHit).toContain("ADVISORY");
    expect(withHit).toContain("never bypasses MCP");
    const noHit = store.renderSkillBlockForTask({ text: "completely unrelated words that do not match", limit: 3 });
    expect(noHit).toBe("");
  });

  it("marks unverified skills as unverified in the block (honest trust labelling)", () => {
    const store = new SkillStore({
      skills: [makeSkill({ id: "u", name: "browser flow", description: "open browser", status: "unverified" })],
    });
    const block = store.renderSkillBlockForTask({ text: "open browser", limit: 3 });
    expect(block).toContain("[unverified] browser flow");
  });

  it("marks verified skills as verified in the block", () => {
    const store = new SkillStore({
      skills: [makeSkill({ id: "v", name: "settings flow", description: "open settings", status: "verified" })],
    });
    const block = store.renderSkillBlockForTask({ text: "open settings", limit: 3 });
    expect(block).toContain("[verified] settings flow");
  });

  it("caps the block at 6000 chars (never dumps the whole catalog)", () => {
    const big = Array.from({ length: 20 }, (_, i) =>
      makeSkill({ id: `big${i}`, name: `skill ${i}`, description: "browser", steps: "x".repeat(500) }),
    );
    const store = new SkillStore({ skills: big });
    const block = store.renderSkillBlockForTask({ text: "browser", limit: 20 });
    expect(block.length).toBeLessThanOrEqual(6000);
  });
});

describe("SkillStore: execution-process recording (work item 6)", () => {
  it("records a bounded execution log (newest last, capped at 200)", () => {
    const store = new SkillStore({ skills: [makeSkill({ id: "a", name: "a" })] });
    for (let i = 0; i < 210; i += 1) {
      store.recordExecution({
        skillId: "a",
        task: `task ${i}`,
        status: "verified",
        taskSuccess: i % 2 === 0,
        stopReason: "completed",
      });
    }
    const recs = store.executionRecords();
    expect(recs.length).toBe(200);
    expect(recs[0].task).toBe("task 10");
    expect(recs[recs.length - 1].task).toBe("task 209");
  });
});

describe("SkillStore: directory load (work item 3)", () => {
  it("loads skills from a directory and reloads after a file change", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-skills-store-"));
    fs.mkdirSync(path.join(dir, "browser"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "browser", "SKILL.md"),
      "---\nname: browser-v1\ndescription: v1\n---\n## 操作步骤\n1",
      "utf8",
    );
    const store = new SkillStore({ directory: dir, scanOptions: { knownTools: ["phone_launch_app"] } });
    expect(store.count()).toBe(1);
    expect(store.list()[0].name).toBe("browser-v1");
    // Change the file on disk; reload picks up the new name.
    fs.writeFileSync(
      path.join(dir, "browser", "SKILL.md"),
      "---\nname: browser-v2\ndescription: v2\n---\n## 操作步骤\n1",
      "utf8",
    );
    store.reload();
    expect(store.list()[0].name).toBe("browser-v2");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reload() on a directory-less store is a no-op that returns the current list", () => {
    const store = new SkillStore({ skills: [makeSkill({ id: "x", name: "x" })] });
    const r = store.reload();
    expect(r.skills.map((s) => s.id)).toEqual(["x"]);
    expect(r.skipped).toEqual([]);
    expect(r.files).toEqual([]);
  });
});
