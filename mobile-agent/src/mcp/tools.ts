/**
 * Phone MCP tools (subtask 05) — the ten `phone_*` tools from the subtask book,
 * wrapped as MCP tools over the Phone Bridge.
 *
 * Each tool:
 *   - has a zod input schema (参数 Schema, 约束 2/3 — 校验失败返回明确错误);
 *   - maps its arguments to the matching phone action + params (the same
 *     vocabulary that phone-runtime/actions.js understands);
 *   - submits through a PhoneExecutor and WAITS for the real terminal result
 *     (约束 5); never fabricates success (约束 10);
 *   - returns a CallToolResult carrying structured outcome + a JSON text block.
 *
 * Tool -> phone action mapping:
 *   phone_get_screen    -> get_screenshot
 *   phone_get_ui_tree   -> get_ui_tree
 *   phone_click         -> click
 *   phone_long_press    -> long_press
 *   phone_swipe         -> swipe
 *   phone_input         -> input_text
 *   phone_launch_app    -> launch_app
 *   phone_back          -> back
 *   phone_wait          -> wait
 *   phone_get_app_state -> get_app_state
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import type { PhoneExecutor, PhoneTaskResult, BridgeActionRequest } from "./types.js";

export const TOOL_NAMES = [
  "phone_get_screen",
  "phone_get_ui_tree",
  "phone_click",
  "phone_long_press",
  "phone_swipe",
  "phone_input",
  "phone_launch_app",
  "phone_back",
  "phone_wait",
  "phone_get_app_state",
] as const;

/** An integer coordinate within the phone executor's accepted range. */
const coord = z.number().int().min(0).max(20000).describe("Integer coordinate in screen pixels (0..20000).");

/**
 * Build the CallToolResult shared by every tool: a JSON text block for
 * human/LLM readability plus structuredContent for strict consumers.
 */
function toResult(outcome: PhoneTaskResult, extra: Record<string, unknown> = {}): CallToolResult {
  const payload = { ...outcome, ...extra };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: !outcome.ok,
  };
}

/**
 * Register all ten phone tools on the MCP server. `executor` is the
 * submit-and-wait channel (production: BridgeTaskExecutor over a live bridge).
 * `runOpts` lets tests narrow the per-call timeout.
 */
export function registerPhoneTools(
  server: McpServer,
  executor: PhoneExecutor,
  runOpts?: { timeoutMs?: number },
): void {
  const call = async (req: BridgeActionRequest): Promise<PhoneTaskResult> =>
    executor.submit(req, runOpts);

  server.registerTool(
    "phone_get_screen",
    {
      title: "Capture the current phone screen",
      description:
        "Capture a screenshot of the phone's current screen. The phone saves the PNG and " +
        "verifies it can be read back; returns the saved path and byte size. Read-only " +
        "with respect to the UI (it does not click anything).",
      inputSchema: {
        saveDir: z.string().optional().describe("Optional target directory for the PNG (Auto.js working dir if omitted)."),
        fileName: z.string().optional().describe("Optional file name for the PNG."),
      },
      annotations: { title: "Get Screen", readOnlyHint: true, openWorldHint: true },
    },
    async ({ saveDir, fileName }): Promise<CallToolResult> => {
      const params: Record<string, unknown> = {};
      if (saveDir !== undefined) params.saveDir = saveDir;
      if (fileName !== undefined) params.fileName = fileName;
      const outcome = await call({ action: "get_screenshot", params });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_get_ui_tree",
    {
      title: "Get the accessibility UI tree",
      description:
        "Dump the on-screen accessibility control tree (class/text/bounds per node) so the " +
        "agent can locate elements. Bounded by maxNodes; truncation is reported explicitly. Read-only. " +
        "Keep maxNodes small (<=300) for dense/foreign-UI apps: the result must round-trip under the " +
        "64KiB bridge limit; the phone trims and reports byte_budget truncation when exceeded.",
      inputSchema: {
        maxNodes: z.number().int().min(1).max(3000).optional()
          .describe("Maximum number of UI nodes to return (default 800, hard cap 3000)."),
      },
      annotations: { title: "Get UI Tree", readOnlyHint: true, openWorldHint: true },
    },
    async ({ maxNodes }): Promise<CallToolResult> => {
      const params: Record<string, unknown> = {};
      if (maxNodes !== undefined) params.maxNodes = maxNodes;
      const outcome = await call({ action: "get_ui_tree", params });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_click",
    {
      title: "Tap a point on the screen",
      description:
        "Tap the screen at (x, y). Coordinates must be integer pixels in range. Side-effectful: " +
        "it changes the UI. The tool succeeds only when the phone reports the tap was performed.",
      inputSchema: { x: coord, y: coord },
      annotations: { title: "Click", readOnlyHint: false, openWorldHint: true },
    },
    async ({ x, y }): Promise<CallToolResult> => {
      const outcome = await call({ action: "click", params: { x, y } });
      return toResult(outcome, { x, y });
    },
  );

  server.registerTool(
    "phone_long_press",
    {
      title: "Long-press a point on the screen",
      description:
        "Press and hold (x, y) for durationMs (100..5000, default 800). Side-effectful.",
      inputSchema: {
        x: coord,
        y: coord,
        durationMs: z.number().int().min(100).max(5000).optional()
          .describe("Hold duration in milliseconds (default 800, cap 5000)."),
      },
      annotations: { title: "Long Press", readOnlyHint: false, openWorldHint: true },
    },
    async ({ x, y, durationMs }): Promise<CallToolResult> => {
      const params: Record<string, unknown> = { x, y };
      if (durationMs !== undefined) params.durationMs = durationMs;
      const outcome = await call({ action: "long_press", params });
      return toResult(outcome, { x, y });
    },
  );

  server.registerTool(
    "phone_swipe",
    {
      title: "Swipe from one point to another",
      description:
        "Drag from (fromX,fromY) to (toX,toY) over durationMs. Side-effectful (scrolls/swipes the UI).",
      inputSchema: {
        fromX: coord,
        fromY: coord,
        toX: coord,
        toY: coord,
        durationMs: z.number().int().min(50).max(30000).optional().describe("Swipe duration in ms (default 500, cap 30000)."),
        steps: z.number().int().min(1).max(100).optional().describe("Optional interpolation step count."),
      },
      annotations: { title: "Swipe", readOnlyHint: false, openWorldHint: true },
    },
    async ({ fromX, fromY, toX, toY, durationMs, steps }): Promise<CallToolResult> => {
      const params: Record<string, unknown> = { fromX, fromY, toX, toY };
      if (durationMs !== undefined) params.durationMs = durationMs;
      if (steps !== undefined) params.steps = steps;
      const outcome = await call({ action: "swipe", params });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_input",
    {
      title: "Type text into the focused field",
      description:
        "Type text into the currently focused input. Optionally tap a focus point first to target a " +
        "specific field. Side-effectful.",
      inputSchema: {
        text: z.string().describe("Text to input (non-empty recommended)."),
        clear: z.boolean().optional().describe("Request clearing the field first (best-effort on this build)."),
        focus: z
          .object({ x: coord, y: coord })
          .optional()
          .describe("Optional point to tap first to focus the target field."),
      },
      annotations: { title: "Input Text", readOnlyHint: false, openWorldHint: true },
    },
    async ({ text, clear, focus }): Promise<CallToolResult> => {
      const params: Record<string, unknown> = { text };
      if (clear !== undefined) params.clear = clear;
      if (focus !== undefined) params.focus = focus;
      const outcome = await call({ action: "input_text", params });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_launch_app",
    {
      title: "Launch an application",
      description:
        "Launch an app by package (preferred) or name. The phone verifies the app reached the " +
        "foreground where possible. Requires at least one of package/name.",
      inputSchema: {
        package: z.string().optional().describe("Android package name, e.g. com.android.settings."),
        name: z.string().optional().describe("Human app name, used when package is not given."),
      },
      annotations: { title: "Launch App", readOnlyHint: false, openWorldHint: true },
    },
    async ({ package: pkg, name }): Promise<CallToolResult> => {
      if (!pkg && !name) {
        // 约束 3：参数校验失败返回明确错误（既无 package 又无 name）。
        return toResult({
          ok: false,
          status: "failed",
          taskId: "",
          data: null,
          error: "invalid_params: launch_app requires at least one of 'package' or 'name'.",
        });
      }
      const params: Record<string, unknown> = {};
      if (pkg !== undefined) params.package = pkg;
      if (name !== undefined) params.name = name;
      const outcome = await call({ action: "launch_app", params });
      return toResult(outcome, { target: pkg ? `package:${pkg}` : `name:${name}` });
    },
  );

  server.registerTool(
    "phone_back",
    {
      title: "Go back one screen",
      description: "Press the system Back action. Side-effectful (navigates the UI).",
      inputSchema: {},
      annotations: { title: "Back", readOnlyHint: false, openWorldHint: true },
    },
    async (): Promise<CallToolResult> => {
      const outcome = await call({ action: "back", params: {} });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_wait",
    {
      title: "Wait a fixed duration on the phone",
      description:
        "Pause for ms on the phone (0..60000). Useful for letting the UI settle between steps. " +
        "The actual wait happens on the device.",
      inputSchema: {
        ms: z.number().int().min(0).max(60000).describe("Wait duration in milliseconds (cap 60000)."),
      },
      annotations: { title: "Wait", readOnlyHint: false, openWorldHint: true },
    },
    async ({ ms }): Promise<CallToolResult> => {
      const outcome = await call({ action: "wait", params: { ms } });
      return toResult(outcome);
    },
  );

  server.registerTool(
    "phone_get_app_state",
    {
      title: "Query the current foreground app state",
      description:
        "Report the current foreground app (package name via accessibility root on this build) plus " +
        "screen size and accessibility readiness. Read-only.",
      inputSchema: {},
      annotations: { title: "Get App State", readOnlyHint: true, openWorldHint: true },
    },
    async (): Promise<CallToolResult> => {
      const outcome = await call({ action: "get_app_state", params: {} });
      return toResult(outcome);
    },
  );
}
