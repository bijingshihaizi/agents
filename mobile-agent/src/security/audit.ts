/**
 * Operation audit log (subtask 11 — 操作审计日志 + 敏感信息不出现在普通日志中).
 *
 * An audit is a security record: it must be append-only, durable (JSONL),
 * and COMPLETE about decisions — but it must NEVER carry secret material
 * (access tokens, model API keys) in clear. Two layers:
 *
 *   1. every record is run through `maskSecrets` (recursive redaction of
 *      configured secret values, mirroring the subtask-10 deep-mask fix);
 *   2. the raw audit file lives outside the ordinary app log (default
 *      <logDir>/audit/audit.jsonl; MA_AUDIT_DIR overrides). The app
 *      logger (logs/mobile-agent.log) already masks secrets; this module
 *      guarantees the same for audit lines even when written directly.
 *
 * The audit answers the subtask book's operator questions: who asked the
 * user to approve what (auth.request), what they decided (auth.decision),
 * which token requests were rejected (token.rejected), which parameter
 * requests were rejected (param.rejected), and which task was cancelled
 * by whom (task.cancel_requested / task.cancelled).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type AuditEventKind =
  | "auth.request"
  | "auth.decision"
  | "token.rejected"
  | "param.rejected"
  | "task.cancel_requested"
  | "task.cancelled"
  | "device.registered"
  | "task.dispatched";

export interface AuditEvent {
  /** Unix epoch milliseconds (stable ordering key). */
  ts: number;
  /** Human-readable ISO-8601 timestamp. */
  iso: string;
  kind: AuditEventKind;
  /** Owning agent task, when one is in scope. */
  taskId?: string;
  /** The tool the event is about (auth.* / task.dispatched). */
  tool?: string;
  /** Masked, bounded argument summary (full args would bloat the audit). */
  args?: Record<string, unknown>;
  /** Which authorization was referenced (approval grants are scoped, §audit). */
  approvalRef?: string;
  /** Decision outcome fields (auth.decision / token.rejected / ...). */
  detail?: Record<string, unknown>;
  /** True when any secret value was masked in this record. */
  redacted?: boolean;
}

export interface AuditRecorderOptions {
  /** JSONL file to append to. When set, records are persisted. */
  file?: string;
  /** Values masked everywhere they appear (tokens, API keys...). */
  secrets?: readonly string[];
  /** In-memory retention cap (the file stays complete; memory is bounded). */
  maxMemory?: number;
}

/**
 * Deep-mask every occurrence of a configured secret inside any JSON value.
 * Mirrors TaskTrace's deepMask (subtask 10 fix): nested objects, arrays and
 * strings are all covered; the returned structure shares no secret text.
 */
export function maskSecrets(value: unknown, secrets: readonly string[]): { value: unknown; redacted: boolean } {
  let redacted = false;
  const maskString = (s: string): string => {
    let out = s;
    for (const sec of secrets) {
      if (sec && sec.length >= 4 && out.includes(sec)) {
        out = out.split(sec).join("***");
        redacted = true;
      }
    }
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return maskString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  const result = walk(value);
  return { value: result, redacted };
}

const MAX_ARGS_PREVIEW_CHARS = 500;

export class AuditRecorder {
  private readonly file: string | undefined;
  private readonly secrets: readonly string[];
  private readonly maxMemory: number;
  private readonly events: AuditEvent[] = [];

  constructor(opts: AuditRecorderOptions = {}) {
    this.file = opts.file;
    this.secrets = opts.secrets ?? [];
    this.maxMemory = opts.maxMemory ?? 1000;
    if (this.file) {
      const dir = path.dirname(this.file);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
  }

  /** The path of the persisted audit file (null when in-memory only). */
  get filePath(): string | undefined {
    return this.file;
  }

  /**
   * Append one audit event. `ts` defaults to now; secrets in `detail`/`args`
   * are masked; the memory ring is bounded while the file stays complete.
   * Returns the stored event (with masked fields).
   */
  record(kind: AuditEventKind, event: Omit<AuditEvent, "ts" | "iso" | "kind">): AuditEvent {
    const ts = Date.now();
    const full: Record<string, unknown> = { ...event };
    if (full.args !== undefined) full.args = maskSecrets(full.args, this.secrets).value as Record<string, unknown>;
    if (full.detail !== undefined) {
      const d = maskSecrets(full.detail, this.secrets);
      full.detail = d.value as Record<string, unknown>;
      full.redacted = (full.redacted === true ? full.redacted : undefined) ?? (d.redacted ? true : undefined);
    }
    const rec: AuditEvent = {
      ts,
      iso: new Date(ts).toISOString(),
      kind,
      ...(full as Record<string, unknown>),
    } as AuditEvent;

    this.events.push(rec);
    if (this.events.length > this.maxMemory) this.events.shift();
    if (this.file) {
      appendFileSync(this.file, JSON.stringify(rec) + "\n", "utf8");
    }
    return rec;
  }

  /** Bounded, newest-first view of retained in-memory events. */
  recent(limit = 50): AuditEvent[] {
    return this.events.slice(-limit).reverse();
  }

  /** Read back a persisted audit file (for operator review / testing). */
  static loadFile(file: string, limit = 1000): AuditEvent[] {
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "");
    const out: AuditEvent[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as AuditEvent);
      } catch {
        /* a partially-written tail line is not audited evidence; skip it */
      }
    }
    return out;
  }
}

export interface CreateAuditRecorderOptions {
  /** Directory for the JSONL audit file. Default: <cwd>/logs/audit. */
  dir?: string;
  /** File name inside dir. Default: audit.jsonl. */
  fileName?: string;
  /** Values recursively masked in every record (access token, model keys...). */
  secrets?: readonly string[];
  /** In-memory retention cap for recent() (the file stays complete). */
  maxMemory?: number;
  /** When false, no file is written (in-memory only; masking still applies). */
  persistent?: boolean;
}

/**
 * Build an AuditRecorder. The audit file lives outside the ordinary app
 * log and every record is secret-masked (subtask book 11: sensitive data
 * must not appear in the normal logs).
 */
export function createAuditRecorder(opts: CreateAuditRecorderOptions = {}): AuditRecorder {
  const dir = opts.dir ?? path.resolve(process.cwd(), "logs", "audit");
  const file = opts.persistent === false ? undefined : path.join(dir, opts.fileName ?? "audit.jsonl");
  return new AuditRecorder({ file, secrets: opts.secrets ?? [], maxMemory: opts.maxMemory });
}
