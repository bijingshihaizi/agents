/**
 * dev-task.ts — Subtask 07 real-device acceptance: run the task-planning &
 * execution engine end to end against a real Auto.js 6 phone.
 *
 *   npx tsx scripts/dev-task.ts                          # run the built-in acceptance task
 *   npx tsx scripts/dev-task.ts --task="..."             # custom natural-language task
 *   npx tsx scripts/dev-task.ts --plan                    # run task_understand + task_decompose first
 *   npx tsx scripts/dev-task.ts --max-steps=12 --max-time=300000
 *   npx tsx scripts/dev-task.ts --high-risk auto|always   # high-risk gating policy
 *   npx tsx scripts/dev-task.ts --approve                 # auto-approve high-risk calls (interactive would prompt)
 *
 * Behavior (honest, no fabricated results):
 *  - Starts an in-process Phone Bridge so tool calls reach the real phone.
 *  - Builds the real model runtime from config (MA_MODEL_*). No key => exit 3.
 *  - Runs the task through the TaskEngine (planning + execution controls).
 *  - Prints the plan, each executed step (ok/failed + result), the stop reason,
 *    the model verdict, and the final summary. Exit 0 when the verdict is
 *    ACHIEVED and the run completed; exit 1 otherwise. A device_offline /
 *    failure is reported as-is (never turned into a fake success).
 *
 * High-risk policy:
 *  - "auto"  (default): high-risk calls pause and auto-approve for acceptance runs
 *          (the operator is present and consented by running the script).
 *  - "always": high-risk calls are denied unless --approve is also given.
 */
import { config, createAppLogger, BridgeServer } from "../src/index.js";
import { createModelRuntime } from "../src/agent/model.js";
import { connectMcpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer, BridgeTaskExecutor } from "../src/mcp/index.js";
import { TaskPlanner } from "../src/agent/planner.js";
import { TaskEngine } from "../src/agent/executor.js";
import { SkillStore } from "../src/skills/index.js";
import { TaskTrace } from "../src/trace/index.js";
import { AuthorizationService, AuditRecorder, createAuditRecorder, CancellationToken } from "../src/security/index.js";

const DEFAULT_TASK =
  "Open the Settings app on the phone and confirm it is in the foreground. " +
  "Report which app you see.";

function parseArgs(): {
  task?: string;
  plan: boolean;
  maxSteps?: number;
  maxTimeMs?: number;
  highRiskPolicy: "auto" | "always";
  approve: boolean;
  toolTimeoutMs?: number;
} {
  const args = process.argv.slice(2);
  const out: {
    task?: string;
    plan: boolean;
    maxSteps?: number;
    maxTimeMs?: number;
    highRiskPolicy: "auto" | "always";
    approve: boolean;
    toolTimeoutMs?: number;
    traceId?: string;
    security?: boolean;
  } = { plan: false, highRiskPolicy: "auto", approve: false, security: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const split = (v: string) => v.split("=").slice(1).join("=");
    if (a === "--plan") out.plan = true;
    else if (a === "--approve") out.approve = true;
    else if (a.startsWith("--high-risk=")) out.highRiskPolicy = split(a) === "always" ? "always" : "auto";
    else if (a === "--high-risk") out.highRiskPolicy = args[i += 1] === "always" ? "always" : "auto";
    else if (a === "--task" || a === "--task=") out.task = a === "--task" ? args[i += 1] : split(a);
    else if (a.startsWith("--task=")) out.task = split(a);
    else if (a === "--max-steps" || a === "--max-steps=") out.maxSteps = Number(a === "--max-steps" ? args[i += 1] : split(a));
    else if (a.startsWith("--max-steps=")) out.maxSteps = Number(split(a));
    else if (a === "--max-time" || a === "--max-time=") out.maxTimeMs = Number(a === "--max-time" ? args[i += 1] : split(a));
    else if (a.startsWith("--max-time=")) out.maxTimeMs = Number(split(a));
    else if (a === "--skills") out.skills = true;
    else if (a === "--security") out.security = true;
    else if (a === "--trace-id" || a.startsWith("--trace-id=")) out.traceId = a === "--trace-id" ? args[i += 1] : split(a);
    else if (a === "--tool-timeout" || a === "--tool-timeout=") out.toolTimeoutMs = Number(a === "--tool-timeout" ? args[i += 1] : split(a));
    else if (a.startsWith("--tool-timeout=")) out.toolTimeoutMs = Number(split(a));
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const task = args.task ?? DEFAULT_TASK;
  const logger = createAppLogger();

  const model = createModelRuntime(config);
  const configured = await model.configured();
  if (!configured) {
    console.error("[dev-task] BLOCKED: model provider has no API key configured (set MA_MODEL_API_KEY / AGNES_API_KEY and MA_MODEL_BASE_URL). No task was executed.");
    process.exit(3);
  }

  // In-process Phone Bridge so tool calls reach the real phone.
  const bridge = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    token: config.accessToken,
    taskTimeoutMs: config.taskTimeoutMs,
    deviceOfflineMs: config.deviceOfflineMs,
    logger,
  });
  await bridge.start();
  const executor = new BridgeTaskExecutor({
    backend: bridge.store,
    deviceId: config.deviceId,
    taskTimeoutMs: args.toolTimeoutMs ?? config.taskTimeoutMs,
    logger,
  });

  const mcp = await connectMcpPhoneTools({
    buildServer: (e) =>
      createPhoneMcpServer({ executor: e as Parameters<typeof createPhoneMcpServer>[0]["executor"], version: "0.7.0" }),
    executor,
  });
  const toolNames = await mcp.names();
  const planner = new TaskPlanner({ model, toolNames, maxSteps: args.maxSteps ?? 12, logger });
  const skillStore = args.skills ? new SkillStore({
    directory: process.env.MA_SKILLS_DIR ?? "skills",
    scanOptions: { knownTools: toolNames },
  }) : undefined;
  const trace = new TaskTrace({
    taskId: args.traceId,
    traceDir: config.traceDir,
    secrets: [config.accessToken, config.modelApiKey].filter((x): x is string => Boolean(x)),
  });
  const engine = new TaskEngine({
    model,
    mcpTools: mcp,
    planner,
    systemPromptOptions: { deviceLabel: config.deviceId },
    logger,
    skillStore,
    skillLimit: 3,
    trace,
  });

  // High-risk gating.
  const highRiskPolicy = args.highRiskPolicy;
  const authorize =
    highRiskPolicy === "always"
      ? async (tool: string) => {
          if (args.approve) {
            console.log(`  [auth] high-risk "${tool}" auto-approved (--approve).`);
            return true;
          }
          console.log(`  [auth] high-risk "${tool}" DENIED (policy=always, no --approve).`);
          return false;
        }
      : async (tool: string) => {
          console.log(`  [auth] high-risk "${tool}" auto-approved (policy=auto; operator present).`);
          return true;
        };

// Subtask 11: operator cancel — Ctrl+C stops the current task run (clean abort), then exits.
  const cancelToken = new CancellationToken();
  let cancelSeq = 0;
  const onSignal = (): void => {
    cancelSeq += 1;
    if (cancelSeq === 1) {
      cancelToken.requestCancel("operator Ctrl+C");
      console.log(`\n[dev-task] cancel requested by operator — stopping the current task (press Ctrl+C again to force-exit).`);
      process.once("SIGINT", () => { console.log("\n[dev-task] forced exit"); process.exit(130); });
    }
  };
  process.once("SIGINT", onSignal);

  // Subtask 11: opt-in scoped security context (--security): content-based high-risk
  // detection + task/operation-scoped authorizations + masked JSONL audit log.
  const audit = args.security
    ? createAuditRecorder({ dir: config.auditDir, secrets: [config.accessToken, config.modelApiKey].filter((x): x is string => Boolean(x)) })
    : undefined;
  const authorization = args.security ? new AuthorizationService({ defaultTtlMs: config.authTtlMs }) : undefined;

  console.log(`\n[dev-task] device=${config.deviceId} deviceOnline=${executor.isDeviceAvailable()}`);
  if (args.security) console.log(`[dev-task] security: scoped authorization + audit (${audit?.filePath ?? "in-memory"})`);
  console.log(`[dev-task] task: ${task}`);
  if (args.plan) console.log(`[dev-task] planning: enabled (task_understand + task_decompose)`);
  if (skillStore) console.log(`[dev-task] skills: ${skillStore.count()} loaded (advisory; will inject up to 3 relevant)`);

  const res = await engine.execute(task, {
    plan: args.plan,
    maxSteps: args.maxSteps,
    maxTimeMs: args.maxTimeMs,
    authorize,
    security: args.security ? { authorization, audit, taskId: trace.taskId } : undefined,
  });
  process.removeAllListeners("SIGINT");
  if (cancelToken.isCancelled) {
    console.log(`[dev-task] task was cancelled by the operator at ${new Date(cancelToken.request.at).toISOString()}`);
  }

  await engine.close();
  await bridge.close();

  console.log(`\n--- Plan ${res.plan ? "" : "(skipped)"} ---`);
  if (res.understanding) {
    console.log(`goal: ${res.understanding.goal}`);
    console.log(`completion: ${res.understanding.completionCriteria}`);
  }
  for (const s of res.plan?.steps ?? []) {
    console.log(`  ${s.index}. ${s.tool} ${JSON.stringify(s.args)}${s.highRisk ? " [high-risk]" : ""} — ${s.intent}`);
  }
  console.log(`\n--- Executed steps (${res.steps.length}) ---`);
  for (const s of res.steps) {
    console.log(`  ${s.index}. ${s.ok ? "OK " : "ERR"} ${s.tool} ${JSON.stringify(s.args)}`);
    if (s.result) console.log(`        -> ${s.result.split("\n").slice(0, 2).join(" | ")}`);
  }
  if (res.injectedSkills?.length) console.log(`injected skills: ${res.injectedSkills.join(", ")}`);
  console.log(`\n--- Result ---`);
  console.log(`stopReason : ${res.stopReason}`);
  console.log(`verdict    : ${res.verdict}  (success=${res.success})`);
  console.log(`durationMs : ${res.durationMs}`);
  if (res.error) console.log(`error      : ${res.error}`);
  console.log(`\n--- Summary (${res.summarySource}) ---\n${res.summary}`);

  if (res.traceFile) {
    console.log("[dev-task] trace : " + res.traceFile + " (taskId=" + res.taskId + ")");
  }
  if (res.failure) {
    console.log(
      "[dev-task] failed in module " + res.failure.module +
        " at step " + res.failure.stepId +
        " (code=" + res.failure.code + "): " + res.failure.detail,
    );
  }
  const ok = res.success;
  console.log(`\n[dev-task] ${ok ? "TASK ACHIEVED" : "TASK NOT ACHIEVED (honest result; see stopReason/summary)"}`);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`[dev-task] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
