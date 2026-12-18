/**
 * Subtask 10 — TaskTrace tests.
 *
 * Proves the trace invariants the subtask book requires:
 *   - a unique taskId per task and a unique stepId per step;
 *   - screenshots and errors linked to a specific task + step;
 *   - JSONL persistence and offline replay (reconstruct a whole task);
 *   - failure() answers "which module, which step" from the record alone;
 *   - configured secrets never leak into persisted free text.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskTrace } from "../src/trace/index.js";
import { AgentErrorCodes } from "../src/trace/errors.js";

describe("TaskTrace", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ma-trace-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("mints unique task ids and unique step ids", () => {
    const a = new TaskTrace({});
    const b = new TaskTrace({});
    expect(a.taskId).not.toBe(b.taskId);
    expect(a.taskId).toMatch(/^[0-9a-f-]{36}$/i);
    const s1 = a.startStep("phone_click");
    const s2 = a.startStep("phone_click");
    expect(s1.stepId).not.toBe(s2.stepId);
  });

  it("allows an explicit taskId (operator-provided)", () => {
    const t = new TaskTrace({ taskId: "op-task-42" });
    expect(t.taskId).toBe("op-task-42");
  });

  it("records the full event stream and persists JSONL", () => {
    const t = new TaskTrace({ traceDir: dir, taskId: "t-jsonl" });
    t.start("open settings and confirm");
    t.plan({ goal: "settings fg", completionCriteria: "get_app_state says settings", steps: [{ index: 1, tool: "phone_launch_app", args: { package: "com.android.settings" } }] });
    const { stepId } = t.startStep("phone_launch_app", 1);
    t.toolCall(stepId, "phone_launch_app", { package: "com.android.settings" }, 1);
    const res = t.toolResult(stepId, "phone_launch_app", true, {
      bridgeTaskId: "bridge-uuid-1",
      resultText: JSON.stringify({ ok: true, data: { target: "package:com.android.settings" } }),
    });
    t.screenshot(stepId, { tool: "phone_get_screen", bridgeTaskId: "bridge-uuid-1", path: "/sdcard/shot.png", sizeBytes: 434265, verified: true });
    t.error("model", "429 Too Many Requests", { stepId, detail: "rate limited" });
    t.retry(stepId, "phone_launch_app", "repeat", 2);
    t.finish("model_error", "UNKNOWN", false, { summary: "VERDICT: UNKNOWN rate limited", durationMs: 1234 });

    expect(t.hasFile()).toBe(true);
    expect(t.filePath()).toBe(path.join(dir, "t-jsonl.jsonl"));
    const lines = readFileSync(t.filePath()!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ header: "task-trace", taskId: "t-jsonl" });
    const kinds = lines.map((l) => l.kind ?? l.header);
    expect(kinds).toContain("task.started");
    expect(kinds).toContain("task.plan");
    expect(kinds).toContain("step.start");
    expect(kinds).toContain("tool.call");
    expect(kinds).toContain("tool.result");
    expect(kinds).toContain("screenshot");
    expect(kinds).toContain("error.record");
    expect(kinds).toContain("retry.record");
    expect(kinds).toContain("task.finished");
    // every event carries the taskId
    for (const l of lines.slice(1)) expect(l.taskId).toBe("t-jsonl");
    // the screenshot event is linked to the step + bridge task
    const shot = lines.find((l) => l.kind === "screenshot")!;
    expect(shot.stepId).toBe(stepId);
    expect(shot.bridgeTaskId).toBe("bridge-uuid-1");
    expect(shot.path).toBe("/sdcard/shot.png");
    expect(shot.sizeBytes).toBe(434265);
    expect(res.classified).toBeUndefined(); // no error on success
  });

  it("locates a failure to module + step (step.end preferred)", () => {
    const t = new TaskTrace({});
    const { stepId } = t.startStep("phone_click", 1);
    t.toolCall(stepId, "phone_click", { x: 1, y: 1 });
    t.toolResult(stepId, "phone_click", false, {
      error: "control_not_found: no matching control",
    });
    t.endStep(stepId, false, { tool: "phone_click", error: "control_not_found: no matching control", attempt: 1 });
    t.finish("failure_circuit", "NOT_ACHIEVED", false, {});
    const f = t.failure()!;
    expect(f.code).toBe(AgentErrorCodes.control_not_found);
    expect(f.module).toBe("phone-action");
    expect(f.stepId).toBe(stepId);
    expect(f.tool).toBe("phone_click");
  });

  it("falls back to a task-level error record when no step failed", () => {
    const t = new TaskTrace({});
    t.error("model", "429 Too Many Requests", { detail: "rate limited" });
    const f = t.failure()!;
    expect(f.code).toBe(AgentErrorCodes.model_error);
    expect(f.module).toBe("model");
  });

  it("maps a failed finish (success=false) to a stopReason-derived module", () => {
    const t = new TaskTrace({});
    t.finish("time_limit", "UNKNOWN", false, {});
    const f = t.failure()!;
    expect(f.module).toBe("agent-control");
    expect(f.code).toBe(AgentErrorCodes.operation_timeout);
  });

  it("replays a persisted trace from disk (offline reconstruction)", () => {
    const src = new TaskTrace({ traceDir: dir, taskId: "t-replay" });
    src.start("do thing");
    const { stepId } = src.startStep("phone_wait", 1);
    src.toolCall(stepId, "phone_wait", { ms: 500 });
    src.toolResult(stepId, "phone_wait", false, { error: "wait_timeout: deadline exceeded" });
    src.error("phone-action", "wait_timeout: deadline exceeded", { stepId });
    src.endStep(stepId, false, { tool: "phone_wait", error: "wait_timeout: deadline exceeded", attempt: 1 });
    src.finish("time_limit", "NOT_ACHIEVED", false, {});

    const loaded = TaskTrace.load(src.filePath()!);
    expect(loaded.taskId).toBe("t-replay");
    const view = loaded.replay();
    expect(view.started?.taskText).toBe("do thing");
    expect(view.finished?.success).toBe(false);
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0].attempts[0].ok).toBe(false);
    expect(view.failure?.code).toBe(AgentErrorCodes.operation_timeout);
    expect(view.failure?.module).toBe("phone-action");
    expect(view.failure?.stepId).toBe(stepId);
  });

  it("rebuilds step structure via replay()", () => {
    const t = new TaskTrace({});
    const a = t.startStep("phone_click", 1);
    t.toolCall(a.stepId, "phone_click", { x: 1 });
    t.toolResult(a.stepId, "phone_click", true, { resultText: "ok" });
    const view = t.replay();
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0].stepId).toBe(a.stepId);
    expect(view.steps[0].attempts).toHaveLength(1);
    expect(view.steps[0].attempts[0].ok).toBe(true);
  });

  it("never persists configured secrets in free text", () => {
    const t = new TaskTrace({ traceDir: dir, taskId: "t-secret", secrets: ["sk-supersecret123"] });
    const { stepId } = t.startStep("phone_input", 1);
    t.toolCall(stepId, "phone_input", { text: "hello" });
    t.toolResult(stepId, "phone_input", false, {
      error: "api call failed with key sk-supersecret123 in url",
      resultText: "auth header sk-supersecret123 rejected",
    });
    t.finish("model_error", "UNKNOWN", false, { summary: "key sk-supersecret123 leaked" });
    const raw = readFileSync(t.filePath()!, "utf8");
    expect(raw).not.toContain("sk-supersecret123");
    expect(raw).toContain("***");
  });

  it("is a no-op for persistence when no traceDir is given", () => {
    const t = new TaskTrace({});
    t.start("no file");
    expect(t.hasFile()).toBe(false);
    expect(t.filePath()).toBeUndefined();
  });

  it("screenshots() returns only screenshot events", () => {
    const t = new TaskTrace({});
    const { stepId } = t.startStep("phone_get_screen", 1);
    t.screenshot(stepId, { path: "/sdcard/a.png", sizeBytes: 10, verified: true });
    t.toolCall(stepId, "phone_get_screen", {});
    expect(t.screenshots()).toHaveLength(1);
    expect(t.screenshots()[0].path).toBe("/sdcard/a.png");
  });
});