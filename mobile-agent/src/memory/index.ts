/**
 * Memory system — public API (subtask 08, 技术方案: SQLite + Markdown).
 *
 * 总体任务书 §7: 用户信息 / 项目上下文 / 操作经验 / 历史任务摘要,
 * SQLite 持久化, 支持 写入/查询/更新/删除/按类别检索/来源记录/可信度记录.
 *
 * First version deliberately has NO vector database (子任务书 08);
 * task-relevance retrieval is FTS5 full-text search over title/content/tags,
 * restricted to a bounded scan window.
 */
import path from "node:path";
import type { MobileAgentConfig } from "../config/index.js";
import { MemoryStore, type MemoryStoreOptions } from "./store.js";

export {
  MemoryStore,
  renderContextBlock,
  SCHEMA_VERSION,
  MemorySecretDetectedError,
  detectSecrets,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SOURCE_KINDS,
} from "./store.js";
export type { MemoryStoreOptions } from "./store.js";
export type {
  MemoryCategory,
  MemoryConfidence,
  MemoryInput,
  MemoryListFilters,
  MemoryPatch,
  MemoryRecord,
  MemorySearchOptions,
  MemoryRetrieveOptions,
  MemorySourceKind,
} from "./types.js";
export {
  memoryToMarkdown,
  markdownToMemory,
  exportToMarkdown,
  importFromMarkdown,
} from "./markdown.js";
export type { ExportOptions, ImportResult } from "./markdown.js";

/** Default SQLite database location: <dataDir>/memory/memory.db */
export function defaultMemoryDbPath(config: Pick<MobileAgentConfig, "dataDir" | "memoryDb">): string {
  // Priority: explicit config.memoryDb (MA_MEMORY_DB) > <dataDir>/memory/memory.db.
  const explicit = config.memoryDb?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(config.dataDir, "memory", "memory.db");
}

export interface OpenMemoryStoreOptions extends Omit<MemoryStoreOptions, "databaseFile"> {
  /** Explicit database path; defaults to <dataDir>/memory/memory.db. */
  databaseFile?: string;
}

/** Open (creating on demand) the MemoryStore behind the given config. */
export function openMemoryStore(
  config: Pick<MobileAgentConfig, "dataDir" | "memoryDb">,
  options: OpenMemoryStoreOptions = {},
): MemoryStore {
  const { databaseFile, ...rest } = options;
  // An explicit options.databaseFile wins over config.memoryDb.
  const resolved = databaseFile?.trim() ? path.resolve(databaseFile) : defaultMemoryDbPath(config);
  return new MemoryStore({ databaseFile: resolved, ...rest });
}