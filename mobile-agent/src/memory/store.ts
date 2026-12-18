/**
 * MemoryStore — SQLite-backed long-term memory (subtask 08, 技术方案: SQLite + Markdown).
 *
 * Guarantees (task book):
 *   - persistence across restarts (the database file is the source of truth);
 *   - per-category / confidence / tag filtering and relevance search;
 *   - create / update / delete; explicit external ids for markdown import;
 *   - confidence + source recording on every record;
 *   - secrets are NEVER stored: every write path runs detectSecrets() first
 *     and throws MemorySecretDetectedError when a secret looks present.
 *
 * No vector database in v1: relevance = FTS5 rank, restricted to the newest
 * `scanLimit` rows so a growing store stays responsive.
 *
 * The FTS5 table is a contentless index kept in sync automatically by the
 * SQLite triggers defined in schema.ts — no manual FTS bookkeeping here.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SOURCE_KINDS,
  type MemoryCategory,
  type MemoryConfidence,
  type MemoryInput,
  type MemoryListFilters,
  type MemoryPatch,
  type MemoryRecord,
  type MemorySearchOptions,
  type MemorySourceKind,
} from "./types.js";
import { applySchema, SCHEMA_VERSION } from "./schema.js";
import { detectSecrets, MemorySecretDetectedError } from "./secrets.js";

export interface MemoryStoreOptions {
  /** Path of the SQLite database file (created on demand; parent dir is created too). */
  databaseFile: string;
  /** Injectable logger; only structured, secret-free fields. */
  log?: { info?: (msg: string, data?: unknown) => void; warn?: (msg: string, data?: unknown) => void };
}

interface MemoryRow {
  id: string;
  external_id: string | null;
  category: string;
  title: string;
  content: string;
  tags: string;
  confidence: string;
  source_kind: string;
  source: string;
  version: number;
  created_at: number;
  updated_at: number;
}

function assertString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`memory: "${field}" must be a non-empty string`);
  }
  return value;
}

function validateInput(input: MemoryInput): void {
  if (!MEMORY_CATEGORIES.includes(input.category)) {
    throw new TypeError(`memory: unknown category "${String(input.category)}"`);
  }
  if (input.confidence !== undefined && !MEMORY_CONFIDENCES.includes(input.confidence)) {
    throw new TypeError(`memory: unknown confidence "${String(input.confidence)}"`);
  }
  if (input.sourceKind !== undefined && !MEMORY_SOURCE_KINDS.includes(input.sourceKind)) {
    throw new TypeError(`memory: unknown source kind "${String(input.sourceKind)}"`);
  }
}

/** Secret guard: runs on every write path; throws MemorySecretDetectedError. */
function assertNoSecrets(input: { title: string; content: string; tags: string[] }): void {
  const text = [input.title, input.content, ...input.tags].join("\n");
  const hits = detectSecrets(text);
  if (hits.length > 0) {
    throw new MemorySecretDetectedError("title/content/tags", hits);
  }
}

function rowToRecord(row: MemoryRow, score?: number): MemoryRecord {
  return {
    id: row.id,
    externalId: row.external_id,
    category: row.category as MemoryCategory,
    title: row.title,
    content: row.content,
    tags: JSON.parse(row.tags || "[]") as string[],
    confidence: row.confidence as MemoryConfidence,
    sourceKind: row.source_kind as MemorySourceKind,
    source: row.source,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(score !== undefined ? { score } : {}),
  };
}

interface FilterSet {
  category?: MemoryCategory;
  categories?: MemoryCategory[];
  confidence?: MemoryConfidence;
  tag?: string;
  externalId?: string;
}

/**
 * Build a WHERE fragment + bound args for the memories table.
 * Tag filters expand the JSON `tags` column via json_each.
 */
function buildFilters(filters: FilterSet): { sql: string; args: SQLInputValue[] } {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (filters.category) {
    where.push("category = ?");
    args.push(filters.category);
  }
  if (filters.categories?.length) {
    where.push(`category IN (${filters.categories.map(() => "?").join(",")})`);
    args.push(...filters.categories);
  }
  if (filters.confidence) {
    where.push("confidence = ?");
    args.push(filters.confidence);
  }
  if (filters.externalId) {
    where.push("external_id = ?");
    args.push(filters.externalId);
  }
  if (filters.tag) {
    where.push(`rowid IN (SELECT m.rowid FROM memories AS m, json_each(m.tags) WHERE json_each.value = ?)`);
    args.push(filters.tag);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

export class MemoryStore {
  readonly db: DatabaseSync;
  private readonly databaseFile: string;
  private readonly log: MemoryStoreOptions["log"];
  private closed = false;

  constructor(options: MemoryStoreOptions) {
    this.databaseFile = options.databaseFile;
    this.log = options.log;
    fs.mkdirSync(path.dirname(this.databaseFile), { recursive: true });
    this.db = new DatabaseSync(this.databaseFile);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    applySchema(this.db);
  }

  /** The on-disk SQLite file that holds all memories. */
  get file(): string {
    return this.databaseFile;
  }

  /**
   * Insert one memory and return the created record.
   * Rejects when title/content/tags look like they contain secrets.
   */
  add(input: MemoryInput): MemoryRecord {
    this.assertOpen();
    validateInput(input);
    const tags = (input.tags ?? []).map((t) => assertString(t, "tag"));
    assertNoSecrets({ title: input.title, content: input.content, tags });
    const now = Date.now();
    const externalId = input.externalId?.trim() ? input.externalId.trim() : null;
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO memories (id, external_id, category, title, content, tags, confidence, source_kind, source, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        externalId,
        input.category,
        assertString(input.title, "title"),
        assertString(input.content, "content"),
        JSON.stringify(tags),
        input.confidence ?? "unverified",
        input.sourceKind ?? "manual",
        input.source ?? "",
        now,
        now,
      );
    this.log?.info?.("memory added", { id, category: input.category, confidence: input.confidence ?? "unverified" });
    return this.getById(id)!;
  }

  /** Update one memory (all fields optional); bumps version, records updatedAt. */
  update(id: string, patch: MemoryPatch): MemoryRecord {
    this.assertOpen();
    const current = this.requireById(id);
    const tags = patch.tags !== undefined ? patch.tags.map((t) => assertString(t, "tag")) : current.tags;
    const title = patch.title ?? current.title;
    const content = patch.content ?? current.content;
    assertNoSecrets({ title, content, tags });
    if (patch.category !== undefined && !MEMORY_CATEGORIES.includes(patch.category)) {
      throw new TypeError(`memory: unknown category "${String(patch.category)}"`);
    }
    if (patch.confidence !== undefined && !MEMORY_CONFIDENCES.includes(patch.confidence)) {
      throw new TypeError(`memory: unknown confidence "${String(patch.confidence)}"`);
    }
    if (patch.sourceKind !== undefined && !MEMORY_SOURCE_KINDS.includes(patch.sourceKind)) {
      throw new TypeError(`memory: unknown source kind "${String(patch.sourceKind)}"`);
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE memories SET external_id = ?, category = ?, title = ?, content = ?, tags = ?,
         confidence = ?, source_kind = ?, source = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.externalId !== undefined ? (patch.externalId?.trim() || null) : current.externalId,
        patch.category ?? current.category,
        title,
        content,
        JSON.stringify(tags),
        patch.confidence ?? current.confidence,
        patch.sourceKind ?? current.sourceKind,
        patch.source !== undefined ? patch.source : current.source,
        now,
        id,
      );
    this.log?.info?.("memory updated", { id, version: current.version + 1 });
    return this.requireById(id);
  }

  /** Delete one memory. Returns true when a row was removed. */
  delete(id: string): boolean {
    this.assertOpen();
    const res = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    const removed = Number(res.changes) > 0;
    if (removed) this.log?.info?.("memory deleted", { id });
    return removed;
  }

  getById(id: string): MemoryRecord | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getByExternalId(externalId: string): MemoryRecord | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM memories WHERE external_id = ?").get(externalId) as
      | MemoryRow
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  requireById(id: string): MemoryRecord {
    const rec = this.getById(id);
    if (!rec) throw new Error(`memory: id "${id}" not found`);
    return rec;
  }

  /** List memories with filtering (category / confidence / tag / external id / limit). */
  list(filters: MemoryListFilters = {}): MemoryRecord[] {
    this.assertOpen();
    const { sql, args } = buildFilters(filters);
    const limit = Math.max(1, Math.min(filters.limit ?? 100, 1000));
    const rows = this.db
      .prepare(`SELECT * FROM memories ${sql} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...args, limit) as unknown as MemoryRow[];
    return rows.map((r) => rowToRecord(r));
  }

  count(filters: Omit<MemoryListFilters, "limit"> = {}): number {
    this.assertOpen();
    const { sql, args } = buildFilters(filters);
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM memories ${sql}`).get(...args) as { c: number };
    return Number(row.c);
  }

  /**
   * Task-relevance search (子任务书 08: 必须按任务相关性检索).
   *
   * With `text`: FTS5 match over title/content/tags, restricted to the newest
   * `scanLimit` rows, ordered by FTS5 rank (most relevant first). Returned
   * records carry `score` = FTS rank (more-negative = more relevant).
   * Without `text`: bounded most-recently-updated view, `score` = 1..n position.
   *
   * When `options.tags` is provided, results are additionally restricted to
   * memories carrying at least one of those tags.
   */
  search(options: MemorySearchOptions = {}): MemoryRecord[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const scanLimit = Math.max(limit, Math.min(options.scanLimit ?? 1000, 20000));
    const text = options.text?.trim() ? options.text.trim() : "";

    if (text) {
      // Free text -> FTS5 query: quote each whitespace-separated term so the
      // input is safe; FTS5 ANDs the quoted terms by default.
      const terms = text
        .split(/\s+/)
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(" ");

      const catFilter = options.categories?.length
        ? { sql: `category IN (${options.categories.map(() => "?").join(",")})`, args: options.categories as SQLInputValue[] }
        : { sql: "1=1", args: [] as SQLInputValue[] };
      const tagFilter = options.tags?.length
        ? { sql: `rowid IN (SELECT m.rowid FROM memories AS m, json_each(m.tags) WHERE json_each.value IN (${options.tags.map(() => "?").join(",")}))`, args: options.tags as SQLInputValue[] }
        : null;

      // Restrict the FTS scan to the newest scanLimit rows (subquery); the
      // tag filter (if any) is an additional outer intersection on rowid.
      // ?-binding order (left to right): category args, scanLimit, terms, tag args, limit.
      const sql = `
        SELECT m.*, f.rank AS rank_val
        FROM memories_fts AS f
        JOIN memories AS m ON m.rowid = f.rowid
        WHERE m.rowid IN (SELECT rowid FROM memories WHERE ${catFilter.sql} ORDER BY updated_at DESC LIMIT ?)
          AND memories_fts MATCH ?
          ${tagFilter ? `AND ${tagFilter.sql}` : ""}
        ORDER BY f.rank
        LIMIT ?`;
      const args: SQLInputValue[] = [...catFilter.args, scanLimit, terms, ...(tagFilter?.args ?? []), limit];
      const rows = this.db.prepare(sql).all(...args) as unknown as Array<MemoryRow & { rank_val: number }>;
      return rows.map((r) => rowToRecord(r, Number(r.rank_val)));
    }

    // No query text: bounded most-recent view with positional scores.
    const { sql: whereSql, args: whereArgs } = buildFilters({
      categories: options.categories,
      tag: options.tags?.[0],
    });
    const rows = this.db
      .prepare(`SELECT * FROM memories ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...whereArgs, scanLimit) as unknown as MemoryRow[];
    return rows.map((r, i) => rowToRecord(r, i + 1)).slice(0, limit);
  }

  /**
   * Retrieve a bounded, task-relevant set of memories for context injection.
   * Each sub-query is searched independently; results are deduplicated (best
   * FTS rank kept) and the most relevant `limit` records win.
   */
  retrieveForContext(
    subQueries: string[],
    options: { categories?: MemoryCategory[]; limit?: number } = {},
  ): { records: MemoryRecord[]; block: string } {
    this.assertOpen();
    const limit = Math.max(1, Math.min(options.limit ?? 8, 50));
    const byId = new Map<string, MemoryRecord>();
    const queries = subQueries.map((q) => q.trim()).filter((q) => q.length > 0);
    for (const q of queries) {
      const hits = this.search({ text: q, categories: options.categories, limit });
      for (const rec of hits) {
        const prev = byId.get(rec.id);
        if (!prev || (rec.score ?? 0) < (prev.score ?? 0)) byId.set(rec.id, rec);
      }
    }
    const records = [...byId.values()].sort((a, b) => {
      const sa = a.score ?? 0;
      const sb = b.score ?? 0;
      if (sa !== sb) return sa - sb; // FTS rank: more negative = more relevant
      return b.updatedAt - a.updatedAt;
    });
    const chosen = records.slice(0, limit);
    return { records: chosen, block: chosen.length ? renderContextBlock(chosen) : "" };
  }

  /**
   * 对话上下文中的记忆检索注入 — the exact bounded block to append to a
   * system prompt. Relevance-ranked; unrelated memories are NOT poured in.
   */
  contextBlockFor(subQueries: string[], options: { categories?: MemoryCategory[]; limit?: number } = {}): string {
    this.assertOpen();
    return this.retrieveForContext(subQueries, options).block;
  }

  /** Total count of stored memories. */
  total(): number {
    this.assertOpen();
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM memories").get() as { c: number };
    return Number(row.c);
  }

  /** True when the on-disk database file currently exists (restart-persistence check). */
  exists(): boolean {
    return fs.existsSync(this.databaseFile);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.db.close();
    } finally {
      this.closed = true;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("MemoryStore is closed");
  }
}

/**
 * Render a bounded context block for prompt injection. Each memory line is
 * prefixed with category/trust level so the model can tell verified fact from
 * inference. Hard-capped: 500 chars per record, 4000 chars total — the block
 * can never swamp the conversation context.
 */
export function renderContextBlock(records: MemoryRecord[]): string {
  const lines = records.map((r) => {
    const body = `[${r.category}/${r.confidence}] ${r.title}: ${r.content}`;
    return body.length > 500 ? body.slice(0, 500) + "…" : body;
  });
  let text = ["Relevant memories (trust levels: verified > unverified > inferred):", ...lines].join("\n");
  const TRUNCATION_MARKER = "\n…(truncated)";
  if (text.length > 4000) text = text.slice(0, 4000 - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
  return text;
}
// ---- re-exports -----------------------------------------------------------------
export { SCHEMA_VERSION };
export { MemorySecretDetectedError, detectSecrets } from "./secrets.js";
export { MEMORY_CATEGORIES, MEMORY_CONFIDENCES, MEMORY_SOURCE_KINDS };
export type {
  MemoryCategory,
  MemoryConfidence,
  MemoryInput,
  MemoryListFilters,
  MemoryPatch,
  MemoryRecord,
  MemorySearchOptions,
  MemorySourceKind,
} from "./types.js";
