import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  /** Minimum level to emit. Defaults to "info". */
  level?: LogLevel;
  /** Optional directory to write a JSONL log file into. When omitted, console only. */
  logDir?: string;
  /** Optional file name (without extension) inside logDir. Defaults to "mobile-agent". */
  fileName?: string;
  /** Values matching these strings are masked in output (e.g. access tokens). */
  secrets?: readonly string[];
  /** Console sink. Defaults to process.stdout/process.stderr. */
  console?: { info?: (msg: string) => void; error?: (msg: string) => void };
}

interface LogRecord {
  ts: string;
  level: LogLevel;
  scope: string;
  msg: string;
  data?: unknown;
}

/**
 * Minimal structured logger for the Mobile Agent skeleton.
 *
 * - Emits to console at/above the configured level.
 * - Optionally appends JSONL records to a file under logDir.
 * - Masks configured secret strings so tokens never appear in clear logs.
 * No external dependency; safe to reuse by later modules (Observability, etc.).
 */
export class Logger {
  private readonly scope: string;
  private readonly level: LogLevel;
  private readonly logFile: string | undefined;
  private readonly secrets: readonly string[];
  private readonly consoleSink: { info?: (msg: string) => void; error?: (msg: string) => void };
  private readonly opts: LoggerOptions;

  constructor(scope: string, options: LoggerOptions = {}) {
    this.scope = scope;
    this.level = options.level ?? "info";
    this.secrets = options.secrets ?? [];
    this.consoleSink = options.console ?? {
      info: (m) => process.stdout.write(m + "\n"),
      error: (m) => process.stderr.write(m + "\n"),
    };
    this.opts = options;
    if (options.logDir) {
      fs.mkdirSync(options.logDir, { recursive: true });
      this.logFile = path.join(options.logDir, `${options.fileName ?? "mobile-agent"}.log`);
    } else {
      this.logFile = undefined;
    }
  }

  /** Return a child logger that prefixes every message with the given child scope. */
  child(childScope: string): Logger {
    return new Logger(`${this.scope}:${childScope}`, this.opts);
  }

  private redact(text: string): string {
    let out = text;
    for (const s of this.secrets) {
      if (s && s.length >= 4) out = out.split(s).join("***");
    }
    return out;
  }

  private emit(level: LogLevel, msg: string, data?: unknown): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg: this.redact(msg),
      data: data !== undefined ? this.redact(JSON.stringify(data)) : undefined,
    };
    const line = `[${record.ts}] ${level.toUpperCase()} [${record.scope}] ${record.msg}${
      record.data !== undefined ? " " + record.data : ""
    }`;
    if (level === "error" || level === "warn") {
      this.consoleSink.error?.(this.redact(line));
    } else {
      this.consoleSink.info?.(this.redact(line));
    }
    if (this.logFile) {
      const fileLine = JSON.stringify({ ...record, msg: record.msg, data: record.data }) + "\n";
      fs.appendFileSync(this.logFile, this.redact(fileLine), "utf8");
    }
  }

  debug(msg: string, data?: unknown): void { this.emit("debug", msg, data); }
  info(msg: string, data?: unknown): void { this.emit("info", msg, data); }
  warn(msg: string, data?: unknown): void { this.emit("warn", msg, data); }
  error(msg: string, data?: unknown): void { this.emit("error", msg, data); }
}

export function createLogger(scope: string, options: LoggerOptions = {}): Logger {
  return new Logger(scope, options);
}
