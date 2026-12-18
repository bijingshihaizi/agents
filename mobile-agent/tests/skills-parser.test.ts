/**
 * Subtask 09 — Skills scanner/parser tests.
 *
 * Work items 1–2 (Skills 文件扫描 + 元数据读取):
 *   - scans the skills/ directory; parses every SKILL.md (frontmatter + steps);
 *   - reports non-skill files as skipped, not invented;
 *   - unknown tool names in frontmatter become warnings, not errors;
 *   - required fields (name/description) are enforced; optional ones stay "";
 *   - the 操作步骤 section is extracted when a dedicated heading exists;
 *   - unverified skills are NOT read as verified (the honest default).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSkill, scanSkillsDirectory, listSkillFiles } from "../src/skills/parser.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ma-skills-"));
}
function writeSkill(dir: string, rel: string, text: string): string {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
}

const KNOWN = [
  "phone_get_screen",
  "phone_get_ui_tree",
  "phone_click",
  "phone_long_press",
  "phone_swipe",
  "phone_input",
  "phone_launch_app",
  "phone_back",
  "phone_wait",
  "phone_get_app_state",
];

describe("parseSkill", () => {
  it("parses a full frontmatter skill and extracts the 操作步骤 section", () => {
    const text = [
      "---",
      "name: open-browser",
      "description: launch the browser",
      "scenario: when the user wants to browse",
      "preconditions: device online",
      "tools: phone_launch_app, phone_wait",
      "status: verified",
      "tags: browser, web",
      "---",
      "",
      "# open browser",
      "",
      "## 操作步骤",
      "1. launch",
      "2. wait",
      "",
      "## 成功判断",
      "browser foreground",
      "",
      "## 失败处理",
      "retry once",
      "",
      "## 风险说明",
      "low",
    ].join("\n");
    const p = parseSkill(text, { knownTools: KNOWN });
    expect(p).not.toBeNull();
    expect(p!.skill.name).toBe("open-browser");
    expect(p!.skill.description).toBe("launch the browser");
    expect(p!.skill.tools).toEqual(["phone_launch_app", "phone_wait"]);
    expect(p!.skill.status).toBe("verified");
    expect(p!.skill.tags).toEqual(["browser", "web"]);
    expect(p!.skill.unknownTools).toEqual([]);
    // The steps are ONLY the 操作步骤 section, not the whole body.
    expect(p!.skill.steps).toContain("1. launch");
    expect(p!.skill.steps).toContain("2. wait");
    expect(p!.skill.steps).not.toContain("browser foreground");
  });

  it("returns null for a file with no frontmatter (not a skill)", () => {
    expect(parseSkill("just a note\nno frontmatter\n")).toBeNull();
  });

  it("throws when a required field is missing", () => {
    const text = "---\ndescription: no name here\n---\nsteps";
    expect(() => parseSkill(text)).toThrow(/required field "name"/);
  });

  it("defaults status to unverified (the honest one) when absent or unknown", () => {
    expect(parseSkill("---\nname: a\ndescription: d\n---\ns")!.skill.status).toBe("unverified");
    const unknown = parseSkill("---\nname: a\ndescription: d\nstatus: bogus\n---\ns", { knownTools: KNOWN });
    expect(unknown!.skill.status).toBe("unverified");
    expect(unknown!.warnings.some((w) => w.includes("unknown status"))).toBe(true);
  });

  it("flags unknown tool names as warnings, not errors", () => {
    const p = parseSkill(
      "---\nname: a\ndescription: d\ntools: phone_launch_app, phone_not_a_real_tool\n---\ns",
      { knownTools: KNOWN },
    )!;
    expect(p.skill.tools).toContain("phone_launch_app");
    expect(p.skill.unknownTools).toEqual(["phone_not_a_real_tool"]);
  });

  it("keeps optional fields empty when absent (never fabricates them)", () => {
    const p = parseSkill("---\nname: a\ndescription: d\n---\n## 操作步骤\nstep")!;
    expect(p.skill.scenario).toBe("");
    expect(p.skill.risk).toBe("");
    expect(p.skill.preconditions).toBe("");
  });

  it("supports Chinese-key aliases (使用场景 / 前置条件 / 成功判断 / 失败处理 / 风险说明)", () => {
    const p = parseSkill(
      [
        "---",
        "name: a",
        "description: d",
        "使用场景: 场景",
        "前置条件: 前置",
        "成功判断: 成功",
        "失败处理: 失败",
        "风险说明: 风险",
        "---",
        "## 操作步骤",
        "s",
      ].join("\n"),
    )!;
    expect(p.skill.scenario).toBe("场景");
    expect(p.skill.preconditions).toBe("前置");
    expect(p.skill.success).toBe("成功");
    expect(p.skill.failure).toBe("失败");
    expect(p.skill.risk).toBe("风险");
  });
});

describe("scanSkillsDirectory", () => {
  it("scans nested SKILL.md files and skips non-skill markdown", () => {
    const dir = tmpDir();
    writeSkill(
      dir,
      "browser/SKILL.md",
      "---\nname: browser-skill\ndescription: d\n---\n## 操作步骤\n1",
    );
    writeSkill(dir, "notes/README.md", "a plain readme, not a skill\n");
    writeSkill(
      dir,
      "common/SKILL.md",
      "---\nname: common-skill\ndescription: d\n---\n## 操作步骤\n2",
    );
    const res = scanSkillsDirectory({ directory: dir, knownTools: KNOWN });
    expect(res.skills.map((s) => s.name).sort()).toEqual(["browser-skill", "common-skill"]);
    // README.md is named SKILL? No — it's README.md and onlySkillFile=true ignores it.
    expect(res.skills.every((s) => s.id !== "notes")).toBe(true);
    const skipped = res.skipped.map((s) => path.basename(s.file));
    expect(skipped).toEqual([]); // only SKILL.md files are considered; readme is not a SKILL.md
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("listSkillFiles only returns SKILL.md when onlySkillFile is true", () => {
    const dir = tmpDir();
    writeSkill(dir, "a/SKILL.md", "---\nname: a\ndescription: d\n---\n");
    writeSkill(dir, "a/other.md", "---\nname: other\ndescription: d\n---\n");
    writeSkill(dir, "b/SKILL.md", "---\nname: b\ndescription: d\n---\n");
    const files = listSkillFiles({ directory: dir, depth: 2 });
    expect(files.length).toBe(2);
    expect(files.every((f) => f.endsWith("SKILL.md"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
