/**
 * Memory system data types (subtask 08 — Memory, SQLite + Markdown).
 *
 * Four memory classes (总体任务书 §7 / 子任务书 08):
 *   profile    — user's long-term preferences (用户长期偏好)
 *   project    — project context (项目上下文)
 *   experience — verified operation experience (已验证的操作经验)
 *   session    — task history and summaries (任务历史与摘要)
 *
 * 可信度标识 (confidence): every memory carries an explicit trust level —
 *   verified   — confirmed by the user or by real execution evidence
 *   inferred   — model inference, NOT yet verified (must never read as fact)
 *   unverified — recorded, no trust judgement made yet
 * Per the task book, unverified information must be marked as inferred —
 * model inference never becomes a high-confidence experience on its own.
 */

export type MemoryCategory = "profile" | "project" | "experience" | "session";
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = ["profile", "project", "experience", "session"];

export type MemoryConfidence = "verified" | "inferred" | "unverified";
export const MEMORY_CONFIDENCES: readonly MemoryConfidence[] = ["verified", "inferred", "unverified"];

/** Where a memory came from — 记忆来源记录. */
export type MemorySourceKind = "user" | "manual" | "model-inference" | "task-summary" | "import";
export const MEMORY_SOURCE_KINDS: readonly MemorySourceKind[] = [
  "user",
  "manual",
  "model-inference",
  "task-summary",
  "import",
];

export interface MemoryRecord {
  id: string;
  /** Stable id carried by Markdown import/export (frontmatter id/external_id). */
  externalId: string | null;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  confidence: MemoryConfidence;
  sourceKind: MemorySourceKind;
  /** Free-form origin reference (task id / run id / file name). */
  source: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  /** Relevance score; present only when the record came from search/retrieve. */
  score?: number;
}

export interface MemoryInput {
  category: MemoryCategory;
  title: string;
  content: string;
  tags?: string[];
  confidence?: MemoryConfidence;
  sourceKind?: MemorySourceKind;
  source?: string;
  externalId?: string;
}

export interface MemoryPatch {
  category?: MemoryCategory;
  title?: string;
  content?: string;
  tags?: string[];
  confidence?: MemoryConfidence;
  sourceKind?: MemorySourceKind;
  source?: string;
  /** `null` clears the external id. */
  externalId?: string | null;
}

export interface MemoryListFilters {
  category?: MemoryCategory;
  categories?: MemoryCategory[];
  confidence?: MemoryConfidence;
  tag?: string;
  externalId?: string;
  limit?: number;
}

export interface MemorySearchOptions {
  /** Relevance text; omit (or empty) for a pure most-recent listing. */
  text?: string;
  categories?: MemoryCategory[];
  /** Only memories carrying at least one of these tags. */
  tags?: string[];
  limit?: number;
  minScore?: number;
  /**
   * How many recent rows are examined for scoring (v1 relevance budget).
   * Default 1000 — raising it costs CPU, not accuracy on the scanned set.
   */
  scanLimit?: number;
}

export interface MemoryRetrieveOptions {
  categories?: MemoryCategory[];
  limit?: number;
}