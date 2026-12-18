/**
 * Unified error classification for Mobile Agent (subtask 10).
 *
 * Every failure observed anywhere in the system (phone action error text,
 * bridge outcome, MCP tool error, model call failure) is mapped to ONE of a
 * small fixed set of codes, each bound to the module where the failure
 * originates. This is what makes "locate which module / which step a task
 * failed in" possible from the task trace alone.
 *
 * The rules are pattern-based over the ACTUAL error strings this project
 * produces (phone-runtime/actions.js prefixes, src/mcp/executor.ts messages,
 * bridge sweep messages, model provider errors). Unknown text maps to
 * "unknown_error" - classification never invents a code it did not see.
 */

/** Modules a failure can originate in (used for "which module" location). */
export type ErrorModule =
  | "phone-action"
  | "phone-bridge"
  | "mcp"
  | "model"
  | "planner"
  | "config"
  | "agent-control"
  | "unknown";

export interface ClassifiedError {
  /** Stable error code from {@link AgentErrorCodes}. */
  code: string;
  /** The module the failure is attributed to. */
  module: ErrorModule;
  /** The original (truncated) message text that produced this classification. */
  detail: string;
}

/** The unified error-code vocabulary (subtask book: unified error classification). */
export const AgentErrorCodes = {
  network_error: "network_error",
  device_offline: "device_offline",
  accessibility_error: "accessibility_error",
  control_not_found: "control_not_found",
  operation_timeout: "operation_timeout",
  invalid_params: "invalid_params",
  model_error: "model_error",
  mcp_call_error: "mcp_call_error",
  screenshot_error: "screenshot_error",
  action_unavailable: "action_unavailable",
  task_cancelled: "task_cancelled",
  unknown_error: "unknown_error",
} as const;

export type AgentErrorCode = (typeof AgentErrorCodes)[keyof typeof AgentErrorCodes];

/** Human labels + descriptions for docs/reporting. */
export const ERROR_CODE_DEFS: ReadonlyArray<{ code: AgentErrorCode; label: string; description: string }> = [
  { code: AgentErrorCodes.network_error, label: "网络错误", description: "Network failure on the bridge HTTP channel (refused/reset/DNS timeouts)." },
  { code: AgentErrorCodes.device_offline, label: "设备离线", description: "The target phone is not registered / is offline; the task could not reach the device." },
  { code: AgentErrorCodes.accessibility_error, label: "无障碍服务异常", description: "The accessibility service / UI tree is unavailable (ui_tree_unavailable, missing root node)." },
  { code: AgentErrorCodes.control_not_found, label: "控件未找到", description: "A requested control could not be located on screen (control_not_found / control_click_failed)." },
  { code: AgentErrorCodes.operation_timeout, label: "操作超时", description: "An operation exceeded its deadline (bridge task timeout, MCP tool timeout, action deadline)." },
  { code: AgentErrorCodes.invalid_params, label: "参数错误", description: "Invalid or out-of-range parameters rejected by a layer (phone action / bridge API / MCP schema)." },
  { code: AgentErrorCodes.model_error, label: "模型调用失败", description: "The LLM call failed (rate limit 429, auth, quota, provider error, aborted stream)." },
  { code: AgentErrorCodes.mcp_call_error, label: "MCP 调用失败", description: "An MCP protocol / tool invocation failure without a more specific phone-side cause." },
  { code: AgentErrorCodes.screenshot_error, label: "截图失败", description: "Screenshot capture/save/readback failed on the phone." },
  { code: AgentErrorCodes.action_unavailable, label: "设备能力缺失", description: "The phone build lacks the required Auto.js API (launch_unavailable, back_unavailable, ...)." },
  { code: AgentErrorCodes.task_cancelled, label: "任务取消", description: "The task was cancelled (soft or forced) before completion." },
  { code: AgentErrorCodes.unknown_error, label: "未知错误", description: "An error that no known rule matched; reported as-is, never silently recoded." },
];

interface Rule {
  re: RegExp;
  code: AgentErrorCode;
  module: ErrorModule;
  /** Optional refinement: when the message matches a sub-pattern, use that module instead. */
  sub?: Array<{ re: RegExp; module: ErrorModule }>;
}

// Ordered: first match wins. Specific, well-known prefixes come first.
const RULES: ReadonlyArray<Rule> = [
  // 1. explicit device-offline reports from the MCP executor / bridge.
  { re: /device_offline|is not registered with the phone bridge/i, code: AgentErrorCodes.device_offline, module: "phone-bridge" },
  // 2. any deadline/timeout wording.
  {
    re: /operation timed out|task timed out|timed out|mcp_tool_timeout|deadline exceeded|wait_timeout|Request timed out/i,
    code: AgentErrorCodes.operation_timeout,
    module: "phone-bridge",
    sub: [
      { re: /mcp_tool_timeout|Request timed out/i, module: "mcp" },
      { re: /deadline exceeded|wait_timeout/i, module: "phone-action" },
    ],
  },
  // 3. accessibility / UI-tree failures (must precede the generic *_unavailable rule).
  { re: /ui_tree_unavailable|no accessible root|accessibility service|accessibilityRoot/i, code: AgentErrorCodes.accessibility_error, module: "phone-action" },
  // 4. control lookup failures.
  { re: /control_not_found|control_click_failed|no matching control/i, code: AgentErrorCodes.control_not_found, module: "phone-action" },
  // 5. screenshot pipeline failures.
  { re: /screenshot_capture_failed|screenshot_save_failed|screenshot_verify_failed/i, code: AgentErrorCodes.screenshot_error, module: "phone-action" },
  // 6. parameter validation failures across all layers.
  {
    re: /invalid_params|coordinate_out_of_screen|invalid_device_id|invalid_task_id|task_id_mismatch|invalid_success|missing_timestamps|invalid_payload|invalid_json|payload_too_large|requires at least one/i,
    code: AgentErrorCodes.invalid_params,
    module: "phone-action",
    sub: [
      { re: /invalid_device_id|invalid_task_id|task_id_mismatch|invalid_success|missing_timestamps|invalid_payload|invalid_json|payload_too_large/i, module: "phone-bridge" },
    ],
  },
  // 7. missing Auto.js capabilities on this build.
  { re: /[a-z_]+_unavailable/i, code: AgentErrorCodes.action_unavailable, module: "phone-action" },
  // 8. model provider failures.
  { re: /429|rate[-_ ]?limit|quota|insufficient (quota|credits)|api[ _-]?key|authentication[_ -]?error|unauthorized|upstream model|model stopped|provider error/i, code: AgentErrorCodes.model_error, module: "model" },
  // 9. bridge HTTP channel network failures.
  { re: /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network (unreachable|error)|fetch failed/i, code: AgentErrorCodes.network_error, module: "phone-bridge" },
  // 10. MCP protocol-level failures.
  { re: /McpError|JSON-RPC|-326\d+|-320\d+|callTool|tools\/call/i, code: AgentErrorCodes.mcp_call_error, module: "mcp" },
  // 11. cancellation.
  { re: /cancelled|cancellation|cancel requested/i, code: AgentErrorCodes.task_cancelled, module: "phone-bridge" },
];

/**
 * Classify a free-form error message into the unified vocabulary.
 * `moduleHint` is used only when nothing matched (unknown_error keeps the
 * hint, which callers may set to the layer they observed the error in).
 */
export function classifyError(
  message: string | null | undefined,
  moduleHint?: ErrorModule,
): ClassifiedError {
  const text = (message ?? "").trim();
  const detail = text.length > 500 ? text.slice(0, 500) + "..." : text;
  if (!text) {
    return { code: AgentErrorCodes.unknown_error, module: moduleHint ?? "unknown", detail: "" };
  }
  for (const rule of RULES) {
    if (rule.re.test(text)) {
      let module: ErrorModule = rule.module;
      for (const s of rule.sub ?? []) if (s.re.test(text)) module = s.module;
      return { code: rule.code, module, detail };
    }
  }
  return { code: AgentErrorCodes.unknown_error, module: moduleHint ?? "unknown", detail };
}