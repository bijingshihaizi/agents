/**
 * dev-trace-faults.ts — Subtask 10 fault-simulation report generator.
 *
 * CODE-LEVEL fault simulation: it drives the real TaskEngine (subtask 07)
 * with a scripted faux model (pi-ai faux provider) and a scripted phone
 * executor, so every error CLASS the project can observe is exercised and
 * recorded into a real TaskTrace. No network and no phone are used — this is
 * a deterministic, reproducible fault report, NOT a real-device verification
 * (which remains PENDING DEVICE TEST and is a separate, later concern).
 *
 * For each scenario it:
 *   - runs the engine end to end,
 *   - writes one JSONL trace under <traceDir>/,
 *   - loads the trace back and reports where the failure was located
 *     (module + step + error code) plus the stop reason / verdict.
 *
 * Output: a markdown table printed to stdout, and a JSON + MD report written
 * under <traceDir>/fault-report.{json,md}. Exit 0 when the report is produced.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, type FauxProviderHandle, type MutableModels } from "@earendil-works/pi-ai";
import { TaskEngine, type ModelRuntime } from "../src/agent/executor.js";
import { connectMcpPhoneTools, type McpPhoneTools } from "../src/agent/mcp-tools.js";
import { createPhoneMcpServer } from "../src/mcp/index.js";
import { TaskTrace, AgentErrorCodes } from "../src/trace/index.js";
import type { PhoneExecutor, BridgeActionRequest, PhoneTaskResult } from "../src/mcp/types.js";

interface FaultScenario {
  id: string;
  label: string;
  expectedCode: string;
  expectedModule: string;
  tool: string;
  args: Record<string, unknown>;
  failAction?: string;
  failError?: string;
  stopReason?: string;
  verdict?: string;
  maxSteps?: number;
  maxTimeMs?: number;
}

const SCENARIOS: FaultScenario[] = [
  { id: "S1", label: "baseline success", expectedCode: "-", expectedModule: "-", tool: "phone_get_app_state", args: {}, verdict: "ACHIEVED" },
  { id: "S2", label: "控件未找到 (phone-action)", expectedCode: AgentErrorCodes.control_not_found, expectedModule: "phone-action", tool: "phone_click", args: { x: 5, y: 5 }, failAction: "click", failError: "control_not_found: no matching control (text=搜索)", verdict: "NOT_ACHIEVED" },
  { id: "S3", label: "设备离线 (phone-bridge)", expectedCode: AgentErrorCodes.device_offline, expectedModule: "phone-bridge", tool: "phone_get_app_state", args: {}, failAction: "get_app_state", failError: 'device_offline: device "sea-al00" is not registered with the phone bridge; start the phone runtime and the bridge service, then retry.', verdict: "NOT_ACHIEVED" },
  { id: "S4", label: "MCP 操作超时 (mcp)", expectedCode: AgentErrorCodes.operation_timeout, expectedModule: "mcp", tool: "phone_get_ui_tree", args: {}, failAction: "get_ui_tree", failError: 'mcp_tool_timeout: waited 35000 ms for device "sea-al00" to complete "get_ui_tree" (final bridge status=timeout); the device may be offline or the action hung.', verdict: "NOT_ACHIEVED" },
  { id: "S5", label: "无障碍服务异常 (phone-action)", expectedCode: AgentErrorCodes.accessibility_error, expectedModule: "phone-action", tool: "phone_get_ui_tree", args: {}, failAction: "get_ui_tree", failError: "ui_tree_unavailable: no accessible root node; check that the accessibility service is running", verdict: "NOT_ACHIEVED" },
  { id: "S6", label: "参数错误 (phone-action)", expectedCode: AgentErrorCodes.invalid_params, expectedModule: "phone-action", tool: "phone_launch_app", args: {}, failAction: "launch_app", failError: "invalid_params: launch_app requires at least one of 'package' or 'name'.", verdict: "NOT_ACHIEVED" },
  { id: "S7", label: "步数上限 (agent-control)", expectedCode: AgentErrorCodes.operation_timeout, expectedModule: "agent-control", tool: "phone_wait", args: { ms: 10 }, maxSteps: 2, verdict: "NOT_ACHIEVED" },
];

// Executor that succeeds by default or fails the configured action with a message.
class ScriptedExecutor implements PhoneExecutor {
  taskIds: string[] = [];
  constructor(private failAction: string | null = null, private failError: string | null = null) {}
  async submit(req: BridgeActionRequest): Promise<PhoneTaskResult> {
    const uuid = randomUUID();
    this.taskIds.push(uuid);
    const failed = this.failAction !== null && req.action === this.failAction;
    return failed
      ? { ok: false, status: "failed", taskId: uuid, data: null, error: this.failError ?? "action failed" }
      : { ok: true, status: "succeeded", taskId: uuid, data: { target: req.action }, error: null };
  }
  isDeviceAvailable(): boolean {
    return true;
  }
}

function makeRuntime() {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels() as MutableModels;
  models.setProvider(faux.provider);
  const model = models.getModel("faux", "faux-1")!;
  const rt: ModelRuntime = {
    models, model, providerId: "faux", modelId: "faux-1", api: model.api, builtin: false,
    configured: async () => true,
    getApiKey: async () => "faux-key",
    streamFn: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
  };
  return { rt, faux };
}

async function main(): Promise<void> {
  const traceDir = path.join(process.cwd(), "logs", "traces");
  mkdirSync(traceDir, { recursive: true });
  const rows: Array<Record<string, unknown>> = [];

  for (const sc of SCENARIOS) {
    const exec = new ScriptedExecutor(sc.failAction ?? null, sc.failError ?? null);
    const mcp: McpPhoneTools = await connectMcpPhoneTools({
      buildServer: (e) => createPhoneMcpServer({ executor: e as Parameters<typeof createPhoneMcpServer>[0]["executor"], version: "0.10.0" }),
      executor: exec,
    });
    const { rt, faux } = makeRuntime();

    // Script the model: one (or N) tool call(s), a final text, and the verdict.
    const toolCallMsg = fauxAssistantMessage([fauxToolCall(sc.tool, sc.args, { id: sc.id })], { stopReason: "toolUse" });
    const responses: ReturnType<typeof fauxAssistantMessage>[] = [toolCallMsg];
    if (sc.maxSteps !== undefined) {
      // emit distinct calls so the loop guard does not preempt the step cap
      responses.push(fauxAssistantMessage([fauxToolCall(sc.tool, { ms: 20 }, { id: sc.id + "b" })], { stopReason: "toolUse" }));
      responses.push(fauxAssistantMessage([fauxToolCall(sc.tool, { ms: 30 }, { id: sc.id + "c" })], { stopReason: "toolUse" }));
    }
    responses.push(fauxAssistantMessage(sc.verdict === "ACHIEVED" ? "done" : "stopped"));
    responses.push(fauxAssistantMessage("VERDICT: " + sc.verdict + "\n" + sc.label + " outcome."));
    faux.setResponses(responses);

    const trace = new TaskTrace({ traceDir, secrets: ["faux-key"] });
    const engine = new TaskEngine({ model: rt, mcpTools: mcp, trace });
    const res = await engine.execute(sc.label + " task", {
      maxSteps: sc.maxSteps,
      maxTimeMs: sc.maxTimeMs,
      failureBreakerLimit: sc.failAction ? 2 : undefined,
    });
    await engine.close();
    await mcp.close();

    const failure = res.failure ?? null;
    const located = failure
      ? `${failure.code} @ ${failure.module} / step ${failure.stepId}`
      : "(none — success)";
    const ok =
      (sc.expectedCode === "-" && failure === null) ||
      (sc.expectedCode !== "-" && failure !== null && failure.code === sc.expectedCode && failure.module === sc.expectedModule);
    rows.push({
      scenario: sc.id,
      label: sc.label,
      expectedCode: sc.expectedCode,
      expectedModule: sc.expectedModule,
      stopReason: res.stopReason,
      verdict: res.verdict,
      success: res.success,
      located,
      traceFile: path.relative(process.cwd(), trace.filePath() ?? ""),
      match: ok ? "PASS" : "MISMATCH",
    });
    console.log(`[fault] ${sc.id} ${sc.label}: stop=${res.stopReason} verdict=${res.verdict} located=${located} -> ${ok ? "PASS" : "MISMATCH"}`);
  }

  const allPass = rows.every((r) => r.match === "PASS");
  const report = {
    generatedAt: new Date().toISOString(),
    kind: "code-level fault simulation (faux model + scripted executor; NO real device, NO network)",
    traceDir: "logs/traces/",
    scenarios: rows,
    allPass,
  };
  writeFileSync(path.join(traceDir, "fault-report.json"), JSON.stringify(report, null, 2), "utf8");

  const md: string[] = [];
  md.push("# Subtask 10 — 故障模拟测试报告（代码层）");
  md.push("");
  md.push("> 生成时间：" + report.generatedAt);
  md.push("> 方法：真实 `TaskEngine`（子任务 07）+ pi-ai faux 模型 + 脚本化手机执行器；每个场景写一份 JSONL 追踪到 `logs/traces/`，再离线回放定位失败。");
  md.push("> **这不是实机验证**：无网络、无手机；实机故障回归仍归 PENDING DEVICE TEST。");
  md.push("");
  md.push("| 场景 | 失败类别（期望 code / 模块） | 实际 stopReason | 判定 | 追踪定位（模块 / 步骤 / code） | 追踪文件 | 结论 |");
  md.push("|------|------------------------------|-----------------|------|-------------------------------|----------|------|");
  for (const r of rows) {
    md.push(
      `| ${r.scenario} ${r.label} | ${r.expectedCode} / ${r.expectedModule} | ${r.stopReason} | ${r.verdict} | ${r.located} | ${r.traceFile} | ${r.match} |`,
    );
  }
  md.push("");
  md.push(`**总体：${allPass ? "全部定位符合期望" : "存在定位不符，见上表"}（${rows.length} 个场景）**`);
  writeFileSync(path.join(traceDir, "fault-report.md"), md.join("\n"), "utf8");

  console.log(`\n[fault] report -> logs/traces/fault-report.{json,md}  (allPass=${allPass})`);
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => {
  console.error("[fault] fatal:", e);
  process.exit(1);
});