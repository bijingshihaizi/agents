/**
 * Markdown import/export for memories (subtask 08 — SQLite + Markdown).
 *
 * Each memory is one Markdown file with a simple `key: value` frontmatter
 * block followed by the human-readable content body. The `content` field in
 * the frontmatter mirrors the body; the body is the authoritative source.
 *
 *   ---
 *   id: <uuid>
 *   external_id: <optional stable user id>
 *   category: experience
 *   title: "..."
 *   tags: ["a","b"]
 *   confidence: verified
 *   source_kind: task-summary
 *   source: "task-123"
 *   version: 3
 *   ---
 *
 *   <content body>
 *
 * Import keys on `external_id` when present (update that record; insert
 * when absent). The secret guard still runs on every write path.
 */
import fs from "node:fs";
import path from "node:path";
import type { MemoryRecord } from "./types.js";
import { MemoryStore, MemorySecretDetectedError } from "./store.js";
import { detectSecrets } from "./secrets.js";

const DELIM = "---";

export interface ExportOptions {
  directory: string;
  category?: MemoryRecord["category"];
}

export interface ImportResult {
  imported: number;
  skipped: Array<{ file: string; reason: string }>;
  secretRejected: Array<{ file: string; patterns: string[] }>;
}

/** Render one memory as a Markdown document. */
export function memoryToMarkdown(rec: MemoryRecord): string {
  const lines: string[] = [DELIM];
  lines.push(`id: ${rec.id}`);
  if (rec.externalId) lines.push(`external_id: ${rec.externalId}`);
  lines.push(`category: ${rec.category}`);
  lines.push(`title: ${JSON.stringify(rec.title)}`);
  lines.push(`tags: ${JSON.stringify(rec.tags)}`);
  lines.push(`confidence: ${rec.confidence}`);
  lines.push(`source_kind: ${rec.sourceKind}`);
  lines.push(`source: ${JSON.stringify(rec.source)}`);
  lines.push(`version: ${rec.version}`);
  lines.push(`created_at: ${new Date(rec.createdAt).toISOString()}`);
  lines.push(`updated_at: ${new Date(rec.updatedAt).toISOString()}`);
  lines.push(DELIM, "");
  lines.push(rec.content, "");
  return lines.join("\n");
}

interface ParsedMemory {
  front: Record<string, string>;
  body: string;
}

function parseFrontmatter(text: string): ParsedMemory | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== DELIM) return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === DELIM) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const front: Record<string, string> = {};
  for (const raw of lines.slice(1, end)) {
    const m = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (m) front[m[1]] = m[2].trim();
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
  return { front, body };
}

function unquote(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  const v = raw.trim();
  if (v.startsWith("[")) {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      /* fall through */
    }
  }
  return v
    .split(",")
    .map((s) => s.trim().replace(/^['"\[]|['"\]]$/g, ""))
    .filter((s) => s.length > 0);
}

/**
 * Parse a Markdown memory document. Returns the reconstructed record.
 * Returns null when the document has no frontmatter block (not a memory file).
 * Throws MemorySecretDetectedError when the payload looks secret-bearing.
 */
export function markdownToMemory(text: string): MemoryRecord | null {
  const parsed = parseFrontmatter(text);
  if (!parsed) return null;
  const { front, body } = parsed;
  const rec: MemoryRecord = {
    id: front.id ?? "",
    externalId: unquote(front.external_id) ?? null,
    category: (front.category ?? "manual") as MemoryRecord["category"],
    title: unquote(front.title) ?? "",
    content: body,
    tags: parseTags(front.tags),
    confidence: (front.confidence ?? "unverified") as MemoryRecord["confidence"],
    sourceKind: (front.source_kind ?? "import") as MemoryRecord["sourceKind"],
    source: unquote(front.source) ?? "",
    version: Number(front.version ?? 1),
    createdAt: Date.parse(front.created_at ?? "") || Date.now(),
    updatedAt: Date.parse(front.updated_at ?? "") || Date.now(),
  };
  const hits = detectSecrets([rec.title, rec.content, ...rec.tags].join("\n"));
  if (hits.length > 0) throw new MemorySecretDetectedError("import-file", hits);
  return rec;
}

/** Export memories to `directory` (one .md file per record). */
export function exportToMarkdown(store: MemoryStore, options: ExportOptions): string[] {
  fs.mkdirSync(options.directory, { recursive: true });
  const written: string[] = [];
  const all = store.list({ category: options.category, limit: 1000 });
  for (const rec of all) {
    const safeName = (rec.externalId ?? rec.id).replace(/[^a-zA-Z0-9-_.]/g, "_");
    const file = path.join(options.directory, `${safeName}.md`);
    fs.writeFileSync(file, memoryToMarkdown(rec), "utf8");
    written.push(file);
  }
  return written;
}

/**
 * Import .md / .markdown files from `directory` into the store.
 * - Known `external_id` → update that record (idempotent).
 * - Absent `external_id` → insert a new memory.
 * - Secret payloads are rejected and recorded in `secretRejected`.
 * - Unparseable files are recorded in `skipped`.
 */
export function importFromMarkdown(
  store: MemoryStore,
  directory: string,
  options: { limit?: number } = {},
): ImportResult {
  fs.mkdirSync(directory, { recursive: true });
  const files = fs
    .readdirSync(directory)
    .filter((f) => f.endsWith(".md") || f.endsWith(".markdown"))
    .sort()
     .slice(0, options.limit ?? Number.MAX_SAFE_INTEGER);
  const result: ImportResult = { imported: 0, skipped: [], secretRejected: [] };
  for (const f of files) {
    const full = path.join(directory, f);
    let text: string;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch (e) {
      result.skipped.push({ file: f, reason: `read error: ${String(e)}` });
      continue;
    }
    let rec: MemoryRecord | null;
    try {
      rec = markdownToMemory(text);
    } catch (e) {
      if (e instanceof MemorySecretDetectedError) {
        result.secretRejected.push({ file: f, patterns: [...e.patterns] });
        continue;
      }
      result.skipped.push({ file: f, reason: `parse error: ${String(e)}` });
      continue;
    }
    if (!rec) {
      result.skipped.push({ file: f, reason: "no frontmatter block (not a memory file)" });
      continue;
    }
    try {
      const payload = {
        category: rec.category,
        title: rec.title,
        content: rec.content,
        tags: rec.tags,
        confidence: rec.confidence,
        sourceKind: rec.sourceKind,
        source: rec.source,
      };
      if (rec.externalId) {
        const existing = store.getByExternalId(rec.externalId);
        if (existing) {
          store.update(existing.id, { ...payload, externalId: rec.externalId });
        } else {
          store.add({ ...payload, externalId: rec.externalId });
        }
      } else {
        store.add(payload);
      }
      result.imported += 1;
    } catch (e) {
      if (e instanceof MemorySecretDetectedError) {
        result.secretRejected.push({ file: f, patterns: [...e.patterns] });
        continue;
      }
      result.skipped.push({ file: f, reason: `write error: ${String(e)}` });
    }
  }
  return result;
}
