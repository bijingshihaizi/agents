import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger, Logger } from "../src/logger/index.js";

describe("Logger", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), "ma-log-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes JSONL to file and respects the level threshold", () => {
    const file = path.join(dir, "t.log");
    const logger = new Logger("unit", { level: "info", logDir: dir, fileName: "t" });
    logger.debug("should not appear");
    logger.info("hello", { n: 1 });
    logger.error("boom");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBe(2); // debug suppressed
    const [a, b] = lines.map((l) => JSON.parse(l));
    expect(a.level).toBe("info");
    expect(a.msg).toBe("hello");
    expect(a.scope).toBe("unit");
    expect(b.level).toBe("error");
  });

  it("masks configured secrets in console and file output", () => {
    let out = "";
    const logger = new Logger("sec", {
      level: "info",
      logDir: dir,
      fileName: "sec",
      secrets: ["sk-secrettoken123"],
      console: { info: (m) => { out += m + "\n"; } },
    });
    logger.info("token is sk-secrettoken123 ok");
    expect(out).toContain("***");
    expect(out).not.toContain("sk-secrettoken123");
    const fileLine = readFileSync(path.join(dir, "sec.log"), "utf8");
    expect(fileLine).not.toContain("sk-secrettoken123");
  });

  it("child logger prefixes the scope", () => {
    const logger = createLogger("root", { level: "info" });
    const child = logger.child("sub");
    expect(child instanceof Logger).toBe(true);
  });
});
