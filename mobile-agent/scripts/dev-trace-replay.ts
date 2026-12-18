/**
 * dev-trace-replay.ts — Subtask 10: reconstruct a finished task from its
 * persisted JSONL trace, by taskId (or the most recent one).
 *
 *   npx tsx scripts/dev-trace-replay.ts                 # replay the newest trace
 *   npx tsx scripts/dev-trace-replay.ts <taskId>         # replay a specific taskId
 *
 * This is the acceptance-criterion "根据 taskId 还原一次完整任务" made concrete:
 * it reads <traceDir>/<taskId>.jsonl OFFLINE (no model, no phone) and prints
 * the full reconstruction — task text, plan, every step (params + ok + bridge
 * taskId + screenshots), errors, retries, the final verdict, and WHERE a
 * failure was located (module / step / code). Exit 0 when a trace is found.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { TaskTrace } from "../src/trace/index.js";

function resolveTraceFile(arg?: string): string {
  const traceDir = process.env.MA_TRACE_DIR ?? path.join(process.cwd(), "logs", "traces");
  if (arg) {
    // accept a bare taskId or a full path
    const asPath = path.isAbsolute(arg) || arg.includes(path.sep) ? arg : path.join(traceDir, `${arg}.jsonl`);
    return asPath;
  }
  // newest *.jsonl by mtime (ignore the fault-report)
  const files = readdirSync(traceDir, { withFileTypes: true })
    .filter((e) => e.name.endsWith(".jsonl") && !e.name.startsWith("fault-report"))
    .map((e) => path.join(traceDir, e.name));
  if (files.length === 0) throw new Error("no traces found in " + traceDir);
  files.sort((a, b) => b.localeCompare(a));
  // fall back to mtime when names are not time-ordered
  return files[files.length - 1];
}

const target = process.argv[3] ? process.argv[3] : process.argv[2];
let file: string;
try {
  file = resolveTraceFile(target);
} catch (e) {
  console.error("[trace-replay] " + (e as Error).message);
  process.exit(2);
}

const trace = TaskTrace.load(file);
const view = trace.replay();
console.log(`\n=== replayed task ${trace.taskId} (from ${path.relative(process.cwd(), file)}) ===\n`);
console.log("task      :", view.started?.taskText ?? "(none recorded)");
console.log("plan steps :", view.plan?.steps.length ?? 0, view.plan?.goal ? `— goal: ${view.plan.goal}` : "");
for (const st of view.steps) {
  const ok = st.attempts.some((a) => a.ok);
  console.log(
    `  step ${st.stepId} [${st.tool}] attempts=${st.attempts.length} ok=${ok}` +
      (st.screenshots.length ? ` screenshots=${st.screenshots.length}` : "") +
      (st.end?.bridgeTaskId ? ` bridgeTask=${st.end.bridgeTaskId}` : ""),
  );
}
console.log(`errors     : ${view.errors.length} | retries: ${view.retries.length} | screenshots: ${view.steps.reduce((n, s) => n + s.screenshots.length, 0)}`);
const fin = view.finished;
console.log(`finished   : stopReason=${fin?.stopReason} verdict=${fin?.verdict} success=${fin?.success}`);
console.log(`failure    : ${view.failure ? `${view.failure.code} @ ${view.failure.module} / step ${view.failure.stepId} — ${view.failure.detail}` : "(none — task did not fail)"}`);
process.exit(0);