import os from "node:os";
import path from "node:path";
import { readFileSync, existsSync } from "node:fs";

/**
 * Unified configuration for Mobile Agent.
 *
 * Values are resolved with the priority: environment variable > .env file > default.
 * Nothing that must not be hardcoded is hardcoded: the LAN address, ports, model
 * provider and device id all come from the environment / .env (see .env.example).
 */
export interface MobileAgentConfig {
  /** Host the Phone Bridge HTTP server binds to. Must be configurable, never hardcoded. */
  bridgeHost: string;
  /** Port the Phone Bridge HTTP server listens on. */
  bridgePort: number;
  /** Milliseconds after which a claimed task with no result is marked timed_out. */
  taskTimeoutMs: number;
  /** Milliseconds after which a device without a heartbeat counts as offline. */
  deviceOfflineMs: number;
  /** Auto.js 6 device identifier used in the bridge protocol. */
  deviceId: string;
  /** Optional access token for trusted-LAN phone-control interface. Never logged in clear. */
  accessToken: string | undefined;
  /** Model provider identifier understood by Pi Core / pi-ai. */
  modelProvider: string;
  /** Model identifier. */
  modelId: string;
  /** Optional explicit base URL override for the model provider. */
  modelBaseUrl: string | undefined;
  /**
   * Model API key for a custom OpenAI-compatible provider (e.g. Agnes). Built-in
   * providers (openai/anthropic/...) resolve their own key via pi-ai's standard
   * env var. For a custom provider this falls back to AGNES_API_KEY.
   */
  modelApiKey: string | undefined;
  /** Directory where runtime data (e.g. SQLite) lives. */
  dataDir: string;
  /** Directory where log files are written. */
  logDir: string;
  /** Directory where per-task JSONL traces are written (subtask 10); default <logDir>/traces. */
  traceDir: string;
  /** Explicit path to the Memory SQLite database (subtask 08); default <dataDir>/memory/memory.db. */
  memoryDb: string | undefined;
  /** Directory holding the Markdown skill files (subtask 09); default <projectRoot>/skills. */
  skillsDir: string | undefined;
}

const projectRoot = path.resolve(process.cwd());

/** Parse a minimal .env file (KEY=VALUE, # comments). Does not overwrite existing env. */
export function loadDotEnv(file: string = path.join(projectRoot, ".env")): Record<string, string> {
  if (!existsSync(file)) return {};
  const parsed: Record<string, string> = {};
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

function resolve(
  key: string,
  env: Record<string, string>,
  defaultValue?: string,
): string | undefined {
  // Environment variable always wins; .env is a fallback that never overrides a real env var.
  const fromEnv = process.env[key];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const fromFile = env[key];
  if (fromFile !== undefined && fromFile !== "") return fromFile;
  return defaultValue;
}

/**
 * Build the full configuration from environment + .env + defaults.
 * `env` is injectable (defaults to the project .env) so tests can assert the
 * pure defaults deterministically without a real .env present.
 */
export function loadConfig(env: Record<string, string> = loadDotEnv()): MobileAgentConfig {
  return {
    bridgeHost: resolve("MA_BRIDGE_HOST", env, "0.0.0.0") as string,
    bridgePort: Number.parseInt(resolve("MA_BRIDGE_PORT", env, "8130") as string, 10),
    taskTimeoutMs: Number.parseInt(resolve("MA_TASK_TIMEOUT_MS", env, "30000") as string, 10),
    deviceOfflineMs: Number.parseInt(resolve("MA_DEVICE_OFFLINE_MS", env, "30000") as string, 10),
    deviceId: resolve("MA_DEVICE_ID", env, "sea-al00") as string,
    accessToken: resolve("MA_ACCESS_TOKEN", env) ?? undefined,
    modelProvider: resolve("MA_MODEL_PROVIDER", env, "openai") as string,
    modelId: resolve("MA_MODEL_ID", env, "gpt-4o-mini") as string,
    modelBaseUrl: resolve("MA_MODEL_BASE_URL", env) ?? undefined,
    modelApiKey: resolve("MA_MODEL_API_KEY", env) ?? undefined,
    dataDir: path.join(projectRoot, "data"),
    logDir: path.join(projectRoot, "logs"),
    traceDir: resolve("MA_TRACE_DIR", env, path.join(projectRoot, "logs", "traces")) as string,
    memoryDb: resolve("MA_MEMORY_DB", env) ?? undefined,
    skillsDir: resolve("MA_SKILLS_DIR", env) ?? undefined,
  };
}

export const config: MobileAgentConfig = loadConfig();

export function homeDir(): string {
  return os.homedir();
}
