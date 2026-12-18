/**
 * Skills scanner & parser (subtask 09, work items 1–2: Skills 文件扫描 + 元数据读取).
 *
 * A skill is one Markdown file with a `key: value` frontmatter block (like the
 * memory Markdown import) plus a human-readable body. The body holds the
 * operation steps; all the required metadata fields live in the frontmatter
 * (see types.ts). Parsing is tolerant:
 *   - unknown frontmatter keys are ignored (no hard failure);
 *   - `tools` / `tags` accept JSON arrays OR comma-separated strings;
 *   - a tool name not in the known set is a WARNING, not an error (the skill
 *     still loads; the caller sees `unknownTools`).
 * Files with no frontmatter block are NOT skills — they are reported as
 * skipped, not invented.
 */
import fs from "node:fs";
import path from "node:path";
import { SKILL_STATUSES, type ParsedSkill, type Skill, type SkillStatus } from "./types.js";

const DELIM = "---";

export interface ScanOptions {
  /** Directory to scan (non-recursive for one level; nested dirs allowed via depth). */
  directory: string;
  /** Max recursion depth (0 = only the top dir). Default 1 (top + one level). */
  depth?: number;
  /** Only treat files named exactly SKILL.md (default) — set false to take any *.md. */
  onlySkillFile?: boolean;
  /** Known phone tool names; frontmatter `tools` not in this set => unknownTools warning. */
  knownTools?: readonly string[];
}

export interface ScanResult {
  /** Successfully parsed skills, sorted by id (deterministic). */
  skills: Skill[];
  /** Files that existed but could not be parsed as a skill (with reason). */
  skipped: Array<{ file: string; reason: string }>;
  /** Absolute paths of the parsed skill files. */
  files: string[];
}

/** List the skill files under a directory (non-recursive when depth=0). */
export function listSkillFiles(options: ScanOptions): string[] {
  const only = options.onlySkillFile ?? true;
  const depth = options.depth ?? 1;
  const out: string[] = [];
  const walk = (dir: string, level: number): void => {
    if (!fs.existsSync(dir) || level > depth) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return; // unreadable dir: contributes no files, not an error
    }
    for (const name of entries.sort()) {
      const full = path.join(dir, name);
      let isDir = false;
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        walk(full, level + 1);
        continue;
      }
      const isMd = name.toLowerCase().endsWith(".md") || name.toLowerCase().endsWith(".markdown");
      if (!isMd) continue;
      if (only && name !== "SKILL.md") continue;
      out.push(full);
    }
  };
  walk(options.directory, 0);
  return out.sort();
}

/**
 * Scan a skills directory and parse every skill file.
 * The `skills/` files are DATA, not code: they are read as text and parsed.
 * Nothing here executes a skill; it only recovers their metadata + steps.
 */
export function scanSkillsDirectory(options: ScanOptions): ScanResult {
  const files = listSkillFiles(options);
  const known = options.knownTools;
  const skills: Skill[] = [];
  const skipped: ScanResult["skipped"] = [];
  const seen: string[] = [];
  for (const full of files) {
    let text: string;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch (e) {
      skipped.push({ file: full, reason: `read error: ${String(e)}` });
      continue;
    }
    try {
      const parsed = parseSkill(text, { sourcePath: full, knownTools: known });
      if (!parsed) {
        skipped.push({ file: full, reason: "no frontmatter block (not a skill file)" });
        continue;
      }
      skills.push(parsed.skill);
      seen.push(full);
    } catch (e) {
      skipped.push({ file: full, reason: `parse error: ${String(e)}` });
    }
  }
  skills.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { skills, skipped, files: seen };
}

export interface ParseOptions {
  /** Absolute source path recorded on the skill (informational). */
  sourcePath?: string;
  /** Known tool names; frontmatter `tools` outside this set are flagged. */
  knownTools?: readonly string[];
}

/** Parse one skill Markdown document. Returns null when it is not a skill (no frontmatter). */
export function parseSkill(text: string, opts: ParseOptions = {}): ParsedSkill | null {
  const warnings: string[] = [];
  const front = readFrontmatter(text);
  if (front === null) return null;

  const body = extractSteps(text);
  const id = opts.sourcePath ? path.basename(path.dirname(opts.sourcePath)) : "skill";
  const name = req(front.name, "name");
  const status = normalizeStatus(front.status, warnings, name);

  const toolsRaw = parseList(front.tools, warnings, name);
  const tagsRaw = parseList(front.tags, warnings, name);
  const unknownTools: string[] = [];
  if (opts.knownTools && opts.knownTools.length > 0) {
    for (const t of toolsRaw) {
      if (!opts.knownTools.includes(t)) unknownTools.push(t);
    }
  }

  const mtimeMs = opts.sourcePath ? safeMtime(opts.sourcePath) : undefined;
  const skill: Skill = {
    id,
    sourcePath: opts.sourcePath,
    name,
    description: optStr(front.description, name),
    scenario: optStr(front["scenario"] ?? front["使用场景"], name),
    preconditions: optStr(front["preconditions"] ?? front["前置条件"], name),
    tools: toolsRaw,
    steps: body,
    success: optStr(front["success"] ?? front["成功判断"], name),
    failure: optStr(front["failure"] ?? front["失败处理"], name),
    risk: optStr(front["risk"] ?? front["风险说明"], name),
    status,
    tags: tagsRaw,
    mtimeMs,
    unknownTools,
  };
  return { skill, warnings };
}

// ---- frontmatter -----------------------------------------------------------------

function readFrontmatter(text: string): Record<string, string> | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== DELIM) return null;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === DELIM) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const front: Record<string, string> = {};
  for (const raw of lines.slice(1, end)) {
    const m = raw.match(/^([A-Za-z\u4e00-\u9fff_][A-Za-z0-9_\u4e00-\u9fff]*)\s*:\s*(.*)$/);
    if (m) front[m[1]] = m[2].trim();
  }
  return front;
}

/**
 * The 操作步骤 section: the body after the frontmatter. When a dedicated
 * `## 操作步骤` heading exists, use only that section's content; otherwise
 * use the whole body after the frontmatter.
 */
function extractSteps(text: string): string {
  const lines = text.split(/\r?\n/);
  let start = 0;
  let found = false;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === DELIM) {
      start = i + 1;
      found = true;
      break;
    }
  }
  if (!found) return "";
  const body = lines.slice(start).join("\n").trim();
  const m = body.match(/^##\s*(?:操作步骤|Steps)\s*$/mi);
  if (m && m.index !== undefined) {
    const after = body.slice(m.index + m[0].length);
    const nextHeading = after.search(/\r?\n\s*#{1,6}\s/);
    const section = nextHeading >= 0 ? after.slice(0, nextHeading) : after;
    return section.trim();
  }
  return body;
}

// ---- helpers -------------------------------------------------------------------------

function normalizeStatus(raw: string | undefined, warnings: string[], name: string): SkillStatus {
  if (!raw) {
    // Default is the HONEST one: unverified. A skill is not verified just by existing.
    return "unverified";
  }
  const v = stripQuotes(raw.trim()).toLowerCase();
  if (SKILL_STATUSES.includes(v as SkillStatus)) return v as SkillStatus;
  warnings.push(`skill "${name}": unknown status "${raw}"; treated as unverified`);
  return "unverified";
}

function req(v: string | undefined, key: string): string {
  const t = v === undefined ? "" : stripQuotes(v.trim());
  if (t === "") {
    throw new Error(`skill frontmatter is missing required field "${key}"`);
  }
  return t;
}

function optStr(v: string | undefined, _name: string): string {
  return stripQuotes((v ?? "").trim());
}

/** Strip one matched pair of surrounding single or double quotes. */
function stripQuotes(v: string): string {
  const t = v.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return t.slice(1, -1);
    }
  }
  return t;
}

function parseList(raw: string | undefined, warnings: string[], name: string): string[] {
  if (!raw || raw.trim() === "") return [];
  const v = raw.trim();
  if (v.startsWith("[")) {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String).filter((s) => s.length > 0);
      warnings.push(`skill "${name}": ${v} is not a JSON array; ignored`);
      return [];
    } catch {
      /* fall through to comma split */
    }
  }
  return v
    .split(",")
    .map((s) => s.trim().replace(/^['"\[]|['"\]]$/g, ""))
    .filter((s) => s.length > 0);
}

function safeMtime(p: string): number | undefined {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
}
