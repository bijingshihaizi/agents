/**
 * SkillStore (subtask 09, work items 3–6: 加载 / 检索 / 按任务注入 / 执行过程记录).
 *
 * In-memory over the scanned skill files. Design notes:
 *
 *  - 约束 "不得一次性将所有 Skill 全部注入模型": `retrievalForTask()` and
 *    `renderSkillBlockForTask()` are BOUNDED and relevance-ranked; the full
 *    catalog is exposed via `list()` only for operator inspection, never
 *    auto-injected.
 *  - Skills never bypass MCP: the block is advisory text; execution still
 *    flows through the phone_* MCP tools and the authorization gate.
 *  - Unverified skills are labelled as such in the rendered block.
 */
import type {
  ScoredSkill,
  Skill,
  SkillExecutionRecord,
  SkillSearchOptions,
} from "./types.js";
import { parseSkill, scanSkillsDirectory, type ScanOptions, type ScanResult } from "./parser.js";

export interface SkillStoreOptions {
  /** Skills to hold in memory (pre-parsed or raw). Mutually exclusive with `directory`. */
  skills?: Skill[];
  /** Directory to scan (work item 1). When given, the store loads from disk. */
  directory?: string;
  /** Passed to the directory scanner. */
  scanOptions?: Omit<ScanOptions, "directory">;
}

export interface RetrievalResult {
  /** The task-relevant, bounded, ranked skills (empty when nothing matches). */
  skills: ScoredSkill[];
  /** The advisory block to append to a system prompt ("" when empty). */
  block: string;
}

export class SkillStore {
  private skills: Skill[];
  private directory?: string;
  private scanOptions: Omit<ScanOptions, "directory"> | undefined;
  private knownTools: readonly string[] | undefined;
  /** Execution-process records (work item 6). Bounded to the newest 200. */
  private executionLog: SkillExecutionRecord[] = [];

  constructor(options: SkillStoreOptions = {}) {
    if (options.directory) {
      this.directory = options.directory;
      this.scanOptions = options.scanOptions;
      this.knownTools = options.scanOptions?.knownTools;
      const result = this.reload();
      this.skills = result.skills;
    } else {
      this.knownTools = options.scanOptions?.knownTools;
      this.skills = [...(options.skills ?? [])];
    }
  }

  /** Re-scan the source directory (if any). Returns the fresh scan result. */
  reload(): ScanResult {
    if (!this.directory) {
      return { skills: [...this.skills], skipped: [], files: [] };
    }
    const result = scanSkillsDirectory({
      directory: this.directory,
      ...this.scanDefaults(),
      ...(this.knownTools ? { knownTools: this.knownTools } : {}),
    });
    this.skills = result.skills;
    return result;
  }

  private scanDefaults(): Partial<ScanOptions> {
    return {
      depth: this.scanOptions?.depth ?? 1,
      onlySkillFile: this.scanOptions?.onlySkillFile ?? true,
    };
  }

  /** All currently loaded skills (operator inspection; never auto-injected). */
  list(): Skill[] {
    return [...this.skills];
  }

  getById(id: string): Skill | undefined {
    return this.skills.find((s) => s.id === id);
  }

  count(): number {
    return this.skills.length;
  }

  /** True when at least one skill is loaded. */
  hasSkills(): boolean {
    return this.skills.length > 0;
  }

  /**
   * Work item 4/5: 按任务检索相关 Skill. Bounded + relevance-ranked.
   * Relevance = keyword overlap of `text` against skill name/description/
   * scenario/tags/tools/steps; a score of 0 (no overlap) is still returned
   * as low-relevance, but callers should cap what they inject.
   */
  retrievalForTask(options: SkillSearchOptions & { text?: string } = {}): ScoredSkill[] {
    const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
    const text = (options.text ?? "").toLowerCase();
    const textTokens = tokenize(text);

    const scored: ScoredSkill[] = this.skills
    .filter((skill) => !options.status?.length || options.status.includes(skill.status))
    .map((skill) => {
      const haystack = buildHaystack(skill);
      const hayTokens = new Set(tokenize(haystack));
      let score = 0;
      for (const tok of textTokens) {
        if (hayTokens.has(tok)) score += 1;
      }
      if (options.tools?.length) {
        const overlap = skill.tools.filter((t) => options.tools!.includes(t)).length;
        if (overlap === 0) score = Math.max(0, score - 1);
      }
      return { skill, score };
    });

    scored.sort((a, b) => b.score - a.score || (a.skill.id < b.skill.id ? -1 : 1));
    return scored.slice(0, limit);
  }

  /**
   * Work item 5: 按任务注入相关 Skill — a bounded, advisory system-prompt
   * block. Skills are labelled with their verified/unverified status. The
   * block explicitly says: do NOT bypass the MCP tools or authorization.
   * Returns "" when nothing relevant is loaded (no context pollution).
   */
  renderSkillBlockForTask(options: SkillSearchOptions & { text?: string } = {}): string {
    const scored = this.retrievalForTask({
      text: options.text,
      tools: options.tools,
      status: options.status,
      limit: options.limit,
    });
    const hits = scored.filter((s) => s.score > 0);
    if (hits.length === 0) return "";
    return renderSkillBlock(hits.map((s) => s.skill));
  }

  /**
   * Work item 6: Skill 执行过程记录. Appended after a task run that had
   * relevant skills injected; observes the real outcome (never assumed).
   */
  recordExecution(record: Omit<SkillExecutionRecord, "atMs">): void {
    this.executionLog.push({ ...record, atMs: Date.now() });
    if (this.executionLog.length > 200) this.executionLog.shift();
  }

  /** The bounded execution-process log (newest last). */
  executionRecords(): SkillExecutionRecord[] {
    return [...this.executionLog];
  }
}

// ---- rendering ----------------------------------------------------------------

/**
 * Render a bounded advisory block for the chosen skills. Format:
 *
 *   Relevant skills (advisory — use them via the phone_* MCP tools; they never
 *   bypass MCP or authorization; verify the outcome; unverified = not confirmed
 *   on a real device yet):
 *   1. [verified] Launch HUAWEI browser (tools: phone_launch_app)
 *      - scenario: ...
 *      - steps:
 *          <steps body>
 *      - success: ...
 *      - failure: ...
 *      - risk: ...
 *
 * Per-skill cap: 1500 chars (the steps body is the dominant consumer); the
 * whole block is capped at 6000 chars. Truncation is explicit.
 */
export function renderSkillBlock(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const perSkill = skills
    .map((s, i) => renderOneSkill(i + 1, s))
    .join("\n\n");
  const head = [
    "Relevant skills (ADVISORY — apply them only through the phone_* MCP tools; a skill never bypasses MCP or the authorization gate).",
    "Trust: [verified] = confirmed on a real device; [unverified] = author-written, not yet confirmed. Re-verify the outcome on the device.",
  ].join("\n");
  let body = [head, "", perSkill].join("\n");
  const CAP = 6000;
  if (body.length > CAP) {
    body = body.slice(0, CAP - "\n…(truncated)".length) + "\n…(truncated)";
  }
  return body;
}

function renderOneSkill(index: number, s: Skill): string {
  const tools = s.tools.length ? ` (tools: ${s.tools.join(", ")})` : "";
  const lines: string[] = [
    `${index}. [${s.status}] ${s.name}${tools}`,
    `   - description: ${s.description || "(unspecified)"}`,
    s.scenario ? `   - when to use: ${s.scenario}` : "",
    s.preconditions ? `   - preconditions: ${s.preconditions}` : "",
    `   - steps:`,
    indent(s.steps || "(no steps recorded)"),
    s.success ? `   - success: ${s.success}` : "",
    s.failure ? `   - failure: ${s.failure}` : "",
    s.risk ? `   - risk: ${s.risk}` : "",
  ];
  let block = lines.filter((l) => l !== "").join("\n");
  const PER_SKILL = 1500;
  if (block.length > PER_SKILL) block = block.slice(0, PER_SKILL - "…".length) + "…";
  return block;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `      ${l}`)
    .join("\n");
}

// ---- scoring helpers -------------------------------------------------------------

function tokenize(text: string): string[] {
  // Lowercase; keep CJK characters as single tokens (no word boundary in CJK);
  // split ASCII words on non-alphanumeric.
  const lower = text.toLowerCase();
  const cjk = lower.match(/[\u4e00-\u9fff]/g) ?? [];
  const ascii = lower.match(/[a-z0-9_]+/g) ?? [];
  return [...cjk, ...ascii];
}

function buildHaystack(s: Skill): string {
  return [
    s.name,
    s.description,
    s.scenario,
    s.preconditions,
    s.tools.join(" "),
    s.tags.join(" "),
    s.steps,
    s.success,
    s.failure,
    s.risk,
  ].join(" ");
}


/** Re-export the parser so callers can scan a single document. */
export { parseSkill };
