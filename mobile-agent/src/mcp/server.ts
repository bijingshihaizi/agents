/**
 * MCP server assembly + transports (subtask 05).
 *
 * `createPhoneMcpServer()` builds an McpServer with the ten phone_* tools wired
 * to a PhoneExecutor (constraint: MCP only forwards to the Phone Bridge).
 *
 * `runMcpStdio()` is the standalone entrypoint: it serves the MCP server over
 * stdio so any MCP-capable client can spawn it. It also stands up the Phone
 * Bridge in the same process when `startBridge` is set, so a single process can
 * both expose MCP tools AND deliver the real tasks to the phone.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { PhoneExecutor } from "./types.js";
import { registerPhoneTools, TOOL_NAMES } from "./tools.js";

export const MCP_SERVER_NAME = "mobile-agent-phone";

export interface CreatePhoneMcpServerOptions {
  executor: PhoneExecutor;
  /** Server implementation version (defaults to "0.5.0"). */
  version?: string;
  /** MCP server name (defaults to "mobile-agent-phone"). */
  name?: string;
  /** Optional instructions advertised to the MCP client. */
  instructions?: string;
  /** Per-tool call timeout forwarded to the executor. */
  toolTimeoutMs?: number;
}

/** Build a phone MCP server wired to the given executor. */
export function createPhoneMcpServer(opts: CreatePhoneMcpServerOptions): McpServer {
  const server = new McpServer(
    { name: opts.name ?? MCP_SERVER_NAME, version: opts.version ?? "0.5.0" },
    {
      instructions:
        opts.instructions ??
        "Phone operation tools. Each tool submits a task to the Phone Bridge and " +
        "waits for the real result on the Auto.js 6 device; device-offline and " +
        "timeouts are returned as explicit errors, never as fabricated success.",
    },
  );
  registerPhoneTools(server, opts.executor, { timeoutMs: opts.toolTimeoutMs });
  return server;
}

/**
 * Run the phone MCP server over stdio. When `startBridge` is provided, a
 * Phone Bridge HTTP service is started in-process (shared store) so the MCP
 * tools can actually reach the phone; otherwise the caller supplies the
 * executor pre-wired to an external bridge.
 *
 * Resolves once the transport is connected; returns a close() to shut down.
 */
export async function runMcpStdio(opts: {
  executor: PhoneExecutor;
  startBridge?: () => Promise<{ close: () => Promise<void> }>;
  toolTimeoutMs?: number;
}): Promise<{ close: () => Promise<void> }> {
  const bridge = await opts.startBridge?.();
  const server = createPhoneMcpServer({
    executor: opts.executor,
    toolTimeoutMs: opts.toolTimeoutMs,
    instructions:
      "Phone operation tools over stdio. Tools submit real tasks to the Phone Bridge and " +
      "await the device result; offline/timeout are explicit errors.",
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const close = async (): Promise<void> => {
    try {
      await server.close();
    } catch {
      /* transport may already be closed */
    }
    await bridge?.close();
  };
  return { close };
}

/** The ten phone tools exposed by this server (stable ordering for docs/tests). */
export { TOOL_NAMES };
