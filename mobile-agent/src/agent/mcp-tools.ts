/**
 * MCP -> Pi Core tool bridge (subtask 06).
 *
 * Wires the subtask-05 Phone MCP server into Pi Core's Agent loop using the
 * real MCP protocol: a genuine MCP `Client` (in-memory transport, the same
 * wire format a spawned MCP client uses) lists the phone_* tools and calls
 * them through the MCP `callTool` round-trip. Pi's Agent sees ordinary
 * `AgentTool`s whose `parameters` is the tool's JSON Schema (`inputSchema`).
 *
 * Nothing here touches Auto.js directly: every call goes
 *   Pi Agent -> (this bridge) -> MCP callTool -> PhoneExecutor -> Phone Bridge.
 * A tool whose result is `isError` (device offline, validation, timeout) is
 * returned to the model as a failed tool result — never a fabricated success.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";

/** A normalized tool entry from an MCP `listTools()` response. */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
  annotations?: { title?: string };
}

/** Minimal MCP client surface the bridge needs (a real Client satisfies it). */
export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolInfo[] }>;
  callTool(args: { name: string; arguments?: Record<string, unknown> }): Promise<{
    content?: unknown[];
    structuredContent?: unknown;
    isError?: boolean;
  }>;
  close(): Promise<void>;
}

export interface McpPhoneToolsOptions {
  /**
   * Build a Phone MCP server for a given executor. Injectable so tests reuse the
   * subtask-05 `createPhoneMcpServer` while pointing the executor at a fake
   * (or the production BridgeTaskExecutor over a live bridge).
   */
  buildServer: (executor: unknown) => McpServer;
  /** The PhoneExecutor to hand the MCP server (forwarding channel to the bridge). */
  executor: unknown;
}

export interface McpPhoneTools {
  /** Available tool names (informational; the Agent gets full AgentTools). */
  names(): Promise<string[]>;
  /** Materialize the phone tools as Pi `AgentTool`s, connecting once. */
  tools(): Promise<AgentTool[]>;
  close(): Promise<void>;
}

/**
 * Create the MCP->Pi tool bridge over an in-memory MCP transport.
 */
export async function connectMcpPhoneTools(opts: McpPhoneToolsOptions): Promise<McpPhoneTools> {
  const server = opts.buildServer(opts.executor);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "mobile-agent-pi", version: "0.6.0" });
  await client.connect(clientTransport);

  let closed = false;
  let cached: AgentTool[] | null = null;

  const tools = async (): Promise<AgentTool[]> => {
    if (cached) return cached;
    const { tools: listed } = await client.listTools();
    const mapped: AgentTool[] = listed.map((t) => {
      const execute = async (
        _toolCallId: string,
        params: unknown,
      ): Promise<AgentToolResult> => {
        const res = await client.callTool({
          name: t.name,
          arguments: (params ?? {}) as Record<string, unknown>,
        });
        const rawContent = Array.isArray(res.content) ? res.content : [];
        const text = rawContent
          .filter((c): c is { type: string; text?: string } =>
            typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text",
          )
          .map((c) => (typeof c === "object" && c !== null ? ((c as { text?: unknown }).text as string | undefined) ?? "" : ""))
          .join("\n");
        const ok = !res.isError;
        return {
          content: [{ type: "text", text: text || (ok ? "ok" : "tool returned no text") }],
          details: {
            tool: t.name,
            ok,
            structuredContent: jsonSafe(res.structuredContent),
          },
          isError: !ok,
        };
      };
      return {
        name: t.name,
        description: t.description ?? `${t.name} (phone MCP tool)`,
        label: t.annotations?.title ?? t.name,
        parameters: t.inputSchema ?? { type: "object", properties: {} },
        execute,
      } satisfies AgentTool;
    });
    cached = mapped;
    return mapped;
  };

  const names = async (): Promise<string[]> => (await tools()).map((t) => t.name);

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await client.close();
    } catch {
      /* transport may already be closed */
    }
    try {
      await server.close();
    } catch {
      /* ignore */
    }
  };

  return { names, tools, close };
}

/**
 * MCP `structuredContent` is an arbitrary `unknown`; AgentTool `details` must
 * be a JsonValue. Normalize primitives to null when not JSON-representable so
 * a tool call never crashes the agent loop on a non-serializable detail.
 */
function jsonSafe(v: unknown): JsonValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (Array.isArray(v)) return v.map((x) => jsonSafe(x));
  if (typeof v === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = jsonSafe(val);
    return out;
  }
  return String(v);
}
