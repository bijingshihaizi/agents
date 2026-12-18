/**
 * Skills system data types (subtask 09 — Markdown-managed Skills).
 *
 * 总体任务书 §8: Skills are Markdown files, kept SEPARATE from the MCP tools.
 * A Skill records a validated, reusable operation flow (name / description /
 * scenario / preconditions / tools / steps / success / failure / risk) so the
 * Agent can re-use proven flows without hardcoding them into the system
 * prompt (总体任务书 §6).
 *
 * Trust model (子任务书 09 constraint: "Skill 不得将未验证的经验写成确定事实"):
 *   every skill carries a status —
 *     verified   — confirmed on the real device (ties to a V# record);
 *     unverified — author-written, not yet confirmed on the device.
 * The rendered block always surfaces this status so the model never reads an
 * unverified flow as a fact. Skills are ADVISORY: they never bypass the MCP
 * phone tools, and they never replace the authorization gate.
 */

export type SkillStatus = "verified" | "unverified";
export const SKILL_STATUSES: readonly SkillStatus[] = ["verified", "unverified"];

/** One parsed skill: the structured metadata plus its Markdown step body. */
export interface Skill {
  /** Stable id — the skill's relative path minus extension (e.g. "browser"). */
  id: string;
  /** Absolute path of the source .md file (as scanned; informational). */
  sourcePath?: string;
  /** Frontmatter `name` (required, non-empty). */
  name: string;
  /** Frontmatter `description` (required, non-empty). */
  description: string;
  /** 使用场景 — when to apply this skill. */
  scenario: string;
  /** 前置条件 — what must be true before running the flow. */
  preconditions: string;
  /** 所需工具 — the phone_* tools this flow relies on (validated subset of TOOL_NAMES). */
  tools: string[];
  /** 操作步骤 — the authoritative Markdown body (ordered steps). */
  steps: string;
  /** 成功判断 — how to know the flow succeeded. */
  success: string;
  /** 失败处理 — what to do when a step fails. */
  failure: string;
  /** 风险说明 — side effects / hazards. */
  risk: string;
  /** Trust level (verified | unverified). */
  status: SkillStatus;
  /** Free-form retrieval keywords. */
  tags: string[];
  /** When the skill was last seen on disk (ms epoch). */
  mtimeMs?: number;
  /** Tools named in frontmatter but not present in the known tool set (warning, not an error). */
  unknownTools: string[];
}

/** Parsed result: the skill plus non-fatal warnings (e.g. unknown tool names). */
export interface ParsedSkill {
  skill: Skill;
  warnings: string[];
}

/** Execution-process record (子任务书 09 work item 6: Skill 执行过程记录). */
export interface SkillExecutionRecord {
  skillId: string;
  /** The task text the skill was injected for. */
  task: string;
  status: SkillStatus;
  /** Task outcome the run produced (success true/false) — observed, not assumed. */
  taskSuccess: boolean;
  stopReason: string;
  atMs: number;
}

/** Options for relevance retrieval. */
export interface SkillSearchOptions {
  /** Relevance text (task text + goal). Omit for a plain most-recent listing. */
  text?: string;
  /** Restrict to skills using at least one of these tools. */
  tools?: string[];
  /** Only these statuses. */
  status?: SkillStatus[];
  /** Max results (bounded — we never return the whole set to the model). */
  limit?: number;
}

/** A skill paired with its relevance score (present when it came from search). */
export interface ScoredSkill {
  skill: Skill;
  /** Relevance score (higher = more relevant). Present on search results. */
  score: number;
}
