/**
 * Skills system — public API (subtask 09, 技术方案: Markdown Skills).
 *
 * 总体任务书 §8: Markdown files, managed as data, separate from the MCP
 * phone tools. A Skill is a validated, reusable operation flow; the Agent
 * core may inject a bounded, relevance-ranked block into the system prompt
 * for a task, but:
 *   - skills never bypass the MCP phone_* tools (约束: "Skill 不得直接绕过
 *     MCP 操作手机");
 *   - skills never replace the authorization gate (约束: "Skill 不能代替权限检查");
 *   - unverified skills are labelled as such, never read as facts (约束:
 *     "Skill 不得将未验证的经验写成确定事实");
 *   - the full catalog is never auto-injected: retrieval is bounded and
 *     relevance-ranked (约束: "不得一次性将所有 Skill 全部注入模型").
 */
import path from "node:path";
import type { MobileAgentConfig } from "../config/index.js";

export type {
  Skill,
  ParsedSkill,
  SkillExecutionRecord,
  ScoredSkill,
  SkillSearchOptions,
} from "./types.js";
export { SKILL_STATUSES } from "./types.js";
export type { SkillStatus } from "./types.js";
import { SkillStore } from "./store.js";

export { parseSkill, scanSkillsDirectory, listSkillFiles } from "./parser.js";
export type { ScanOptions, ScanResult } from "./parser.js";
export { SkillStore, renderSkillBlock } from "./store.js";
export type { SkillStoreOptions } from "./store.js";

/** Default skills directory: the project-level `skills/` folder. */
export function defaultSkillsDir(config: Pick<MobileAgentConfig, "skillsDir">): string {
  const explicit = config.skillsDir?.trim();
  if (explicit) return path.resolve(explicit);
  // Project root is config.workDir's parent-of-data, i.e. cwd at load time.
  // MobileAgentConfig carries dataDir under <root>; use its parent as root.
  return path.resolve("skills");
}

export interface OpenSkillStoreOptions extends Omit<import("./store.js").SkillStoreOptions, "directory"> {
  /** Directory to scan; defaults to <config>.skillsDir or ./skills. */
  directory?: string;
  /** Known phone tool names to validate `tools` against. */
  knownTools?: readonly string[];
}

/** Open (create on demand) the SkillStore behind the given config + tools. */
export function openSkillStore(
  config: Pick<MobileAgentConfig, "skillsDir">,
  options: OpenSkillStoreOptions = {},
): SkillStore {
  const { directory, knownTools, ...rest } = options;
  const resolved = directory?.trim() ? path.resolve(directory) : defaultSkillsDir(config);
  return new SkillStore({
    directory: resolved,
    scanOptions: { knownTools },
    ...rest,
  });
}
