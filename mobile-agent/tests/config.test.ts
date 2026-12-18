import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadDotEnv } from "../src/config/index.js";

describe("loadDotEnv", () => {
  let dir: string;
  let file: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ma-env-"));
    file = path.join(dir, ".env");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("returns {} when the .env file is missing", () => {
    expect(loadDotEnv(path.join(dir, "nope.env"))).toEqual({});
  });

  it("parses KEY=VALUE, ignores comments and blanks, strips quotes", () => {
    writeFileSync(
      file,
      ["# comment", "", "A=1", 'B="two words"', "C='three'", "BAD_LINE", "D=has=eq"].join("\n"),
      "utf8",
    );
    const got = loadDotEnv(file);
    expect(got.A).toBe("1");
    expect(got.B).toBe("two words");
    expect(got.C).toBe("three");
    expect(got.D).toBe("has=eq");
    expect(got).not.toHaveProperty("BAD_LINE");
  });
});

describe("config defaults (no hardcoding)", () => {
  const maKeys = [
    "MA_BRIDGE_HOST", "MA_BRIDGE_PORT", "MA_TASK_TIMEOUT_MS", "MA_DEVICE_OFFLINE_MS",
    "MA_DEVICE_ID", "MA_ACCESS_TOKEN", "MA_MODEL_PROVIDER", "MA_MODEL_ID", "MA_MODEL_BASE_URL", "MA_MODEL_API_KEY", "AGNES_API_KEY",
    "MA_TASK_MAX_STEPS", "MA_TASK_MAX_TIME_MS", "MA_AUDIT_DIR", "MA_AUTH_TTL_MS",
  ];
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of maKeys) { saved[k] = process.env[k]; delete process.env[k]; }
  });
  afterAll(() => {
    for (const k of maKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  it("applies documented defaults when no env is set", async () => {
    const { loadConfig } = await import("../src/config/index.js");
    const c = loadConfig({})  // empty env => pure documented defaults (project .env intentionally excluded);
    expect(c.bridgeHost).toBe("0.0.0.0");
    expect(c.bridgePort).toBe(8130);
    expect(c.taskTimeoutMs).toBe(30000);
    expect(c.deviceOfflineMs).toBe(30000);
    expect(c.deviceId).toBe("sea-al00");
    expect(c.modelProvider).toBe("openai");
    expect(c.modelId).toBe("gpt-4o-mini");
    expect(c.accessToken).toBeUndefined();
    // Subtask 11 security keys
    expect(c.taskMaxSteps).toBe(12);
    expect(c.taskMaxTimeMs).toBe(600000);
    expect(c.authTtlMs).toBe(600000);
    expect(c.auditDir.endsWith('audit')).toBe(true);
  });

  it("lets environment variables override defaults (nothing hardcoded)", async () => {
    process.env.MA_BRIDGE_HOST = "192.168.5.4";
    process.env.MA_BRIDGE_PORT = "9000";
    process.env.MA_TASK_TIMEOUT_MS = "5000";
    process.env.MA_DEVICE_OFFLINE_MS = "15000";
    const { loadConfig } = await import("../src/config/index.js");
    const c = loadConfig({})  // empty env => pure documented defaults (project .env intentionally excluded);
    expect(c.bridgeHost).toBe("192.168.5.4");
    expect(c.bridgePort).toBe(9000);
    expect(c.taskTimeoutMs).toBe(5000);
    expect(c.deviceOfflineMs).toBe(15000);
  });
});
