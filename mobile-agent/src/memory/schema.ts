/**
 * SQLite schema for the Memory system (subtask 08 — SQLite + Markdown).
 *
 * Tables:
 *   memories     — one row per memory (4 categories, confidence, source, tags JSON)
 *   memories_fts — contentless FTS5 index over title/content/tags, kept in sync
 *                  by SQLite triggers (verified working in this bundled build)
 *   memory_meta  — key/value (schema version, created stamp)
 *
 * Tags are stored as a JSON array in `memories.tags` and queried through
 * json_each (SQLite JSON1 is built into the bundled library — no extension
 * needed).
 *
 * WAL mode for concurrent read/write robustness.
 *
 * v1 has NO vector index (task book: 第一版不引入向量数据库); relevance is
 * FTS5-based and bounded by scanLimit.
 */
import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id          TEXT PRIMARY KEY,
  external_id TEXT,
  category    TEXT NOT NULL CHECK (category IN ('profile','project','experience','session')),
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',
  confidence  TEXT NOT NULL CHECK (confidence IN ('verified','inferred','unverified')),
  source_kind TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '',
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_external ON memories(external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  title,
  content,
  tags,
  content='',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, content, tags)
  VALUES (new.rowid, new.title, new.content, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags)
  VALUES ('delete', old.rowid, old.title, old.content, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags)
  VALUES ('delete', old.rowid, old.title, old.content, old.tags);
  INSERT INTO memories_fts(rowid, title, content, tags)
  VALUES (new.rowid, new.title, new.content, new.tags);
END;
`;

/** Initialise a database with the full schema (idempotent). */
export function applySchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
  upsertMeta(db, "schema_version", String(SCHEMA_VERSION));
  if (db.prepare("SELECT value FROM memory_meta WHERE key = 'created_at'").get() === undefined) {
    upsertMeta(db, "created_at", new Date().toISOString());
  }
}

function upsertMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    "INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}