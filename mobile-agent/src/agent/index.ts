/**
 * MobileAgent — the subtask-06 Agent Core facade.
 *
 * Ties together the three Pi Core integration pieces:
 *   1. model runtime      (src/agent/model.ts)   — real LLM provider via pi-ai
 *   2. MCP phone tools    (src/agent/mcp-tools.ts) — the ten phone_* tools over the real MCP protocol
 *   3. the Pi Core Agent  loop                    — Agent + streamFn + tools
 *
 * `send(text)` runs one user turn of the conversation loop:
 *   - the model plans, calls phone tools, and reads their real results;
 *   - the same Agent instance keeps the transcript, so consecutive `send()`
 *     calls are a continuous conversation (subtask book: 支持连续对话).
 *
 * If the model provider is unconfigured, `send()` refuses with a clear, typed
 * error — it never substitutes a fake model answer (no fabricated replies).
 */
import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "./model.js";
import type { McpPhoneTools } from "./mcp-tools.js";
import { buildAgentSystemPrompt, type BuildSystemPromptOptions } from "./system-prompt.js";
import type { MemoryStore } from "../memory/store.js";
import type { MemoryCategory } from "../memory/types.js";
import type { SkillStore } from "../skills/store.js";

export interface MobileAgentOptions {
  model: ModelRuntime;
  mcpTools: McpPhoneTools;
  systemPromptOptions?: BuildSystemPromptOptions;
  /**
   * Optional long-term memory (subtask 08). When set, every user turn
   * retrieves task-relevant memories (bounded, FTS-ranked — never the
   * full history) and injects them as an additional system message.
   */
  memoryStore?: MemoryStore;
  /** Categories searched for the memory block (default: all). */
  memoryCategories?: MemoryCategory[];
  /** Max memories injected per turn (default 8). */
  memoryLimit?: number;
  /** Optional Skills store (subtask 09). Bounded, relevance-ranked, advisory skill block injected into each user turn's prompt; execution still flows through the MCP tools and the authorization gate. */
  skillStore?: SkillStore;
  /** Max skills injected per turn (default 3). */
  skillLimit?: number;
}

export interface AgentTurn {
  /** Final assistant text for this turn ("" when the turn ended in a tool error). */
  reply: string;
  /** Stop reason of the final assistant message of this turn ("stop" | "length" | "toolUse" | "error" | "aborted"). */
  stopReason?: string;
  /** Model/provider error text when the turn ended in an error (honest failure reporting). */
  modelError?: string;
  /** Tool calls the model issued during this turn (name + args + outcome). */
  toolCalls: Array<{ name: string; args: Record<string, unknown>; ok: boolean; text: string }>;
  /** True when the turn ended because the model was unconfigured (no reply produced). */
  blocked: boolean;
  /** Honest reason string when `blocked` is true. */
  blockedReason?: string;
}

export class MobileAgent {
  private readonly agent: Agent;
  private readonly model: ModelRuntime;
  private readonly mcp: McpPhoneTools;
  private readonly toolsPromise: Promise<AgentTool[]>;
  private readonly memoryStore: MemoryStore | undefined;
  private readonly memoryCategories: MemoryCategory[] | undefined;
  private readonly memoryLimit: number | undefined;
  private readonly skillStore: SkillStore | undefined;
  private readonly skillLimit: number | undefined;

  constructor(opts: MobileAgentOptions) {
    this.model = opts.model;
    this.mcp = opts.mcpTools;
    this.toolsPromise = opts.mcpTools.tools();
    this.memoryStore = opts.memoryStore;
    this.memoryCategories = opts.memoryCategories;
    this.memoryLimit = opts.memoryLimit;
    this.skillStore = opts.skillStore;
    this.skillLimit = opts.skillLimit;

    this.agent = new Agent({
      initialState: {
        model: this.model.model,
        systemPrompt: buildAgentSystemPrompt(opts.systemPromptOptions),
        // Tools are assigned lazily (ensureTools) once the MCP list is known.
        tools: [],
      },
      streamFn: this.model.streamFn,
      getApiKey: this.model.getApiKey,
      beforeToolCall: async () => {
        // Subtask 11 (security/authorization) will replace this with a real
        // beforeToolCall hook that gates high-risk phone actions here.
        return undefined;
      },
    });
  }

  /** The ten phone tool names the Agent will recognize (subtask book item 4). */
  async toolNames(): Promise<string[]> {
    return this.mcp.names();
  }

  private async ensureTools(): Promise<void> {
    const tools = await this.toolsPromise;
    if (this.agent.state.tools.length === 0) {
      this.agent.state.tools = tools;
    }
  }

  /**
   * One user turn of the conversation loop.
   *
   * Honesty contract: if the provider has no API key, we do NOT call the model
   * and do NOT fabricate a reply — we return `blocked: true` with the reason.
   * Tool calls themselves are real (they go through the live Phone Bridge when
   * the device is online); only the model answer is gated on configuration.
   */
  async send(text: string): Promise<AgentTurn> {
    await this.ensureTools();

    const configured = await this.model.configured();
    if (!configured) {
      const key = await this.model.getApiKey(this.model.providerId);
      const reason =
        key === undefined
          ? `model "${this.model.providerId}/${this.model.modelId}" has no API key configured ` +
            "(set MA_MODEL_API_KEY or the provider's standard env var, and MA_MODEL_BASE_URL " +
            "for a custom provider); no model call was made and no reply was fabricated."
          : "model configured check returned false; aborting to avoid a half-verified state.";
      return { reply: "", toolCalls: [], blocked: true, blockedReason: reason };
    }

    // Subtask 08: task-relevant memory for this turn. Bounded and
    // FTS-ranked; empty store / no matches => block is "" => nothing
    // appended (no context pollution). One system message per user
    // turn — the full history is NEVER injected.
    if (this.memoryStore) {
      const block = this.memoryStore.contextBlockFor([text], {
        categories: this.memoryCategories,
        limit: this.memoryLimit,
      });
      if (block) {
        this.agent.state.messages = [
          ...this.agent.state.messages,
          { role: "system", content: block, timestamp: Date.now() },
        ];
      }
    }

    // Subtask 09: a bounded, relevance-ranked, advisory skill block for this
    // turn. Empty catalog / no relevance => "" => nothing appended (no
    // context pollution). Skills never bypass the MCP tools or the gate.
    if (this.skillStore) {
      const skillBlock = this.skillStore.renderSkillBlockForTask({ text, limit: this.skillLimit });
      if (skillBlock) {
        this.agent.state.messages = [
          ...this.agent.state.messages,
          { role: "system", content: skillBlock, timestamp: Date.now() },
        ];
      }
    }

    const calls: AgentTurn["toolCalls"] = [];
    const startedArgs = new Map<string, Record<string, unknown>>();
    const onEvent = (event: AgentEvent): void => {
      if (event.type === "tool_execution_start") {
        startedArgs.set(event.toolCallId, (event.args ?? {}) as Record<string, unknown>);
      }
      if (event.type === "tool_execution_end") {
        calls.push({
          name: event.toolName,
          args: startedArgs.get(event.toolCallId) ?? {},
          ok: !event.isError,
          text: extractToolText(event.result),
        });
      }
    };
    const unsubscribe = this.agent.subscribe(onEvent);
    try {
      await this.agent.prompt(text);
    } finally {
      unsubscribe();
    }

    const msgs = this.agent.state.messages;
    const reply = lastAssistantText(msgs);
    const finalAsst = [...msgs].reverse().find((m) => m.role === "assistant") as
      | AssistantMessage
      | undefined;
    const stopReason = finalAsst?.stopReason;
    const modelError =
      stopReason === "error" || stopReason === "aborted"
        ? finalAsst?.errorMessage ?? `model stopped with reason ${stopReason}`
        : undefined;
    return {
      reply,
      stopReason,
      modelError,
      toolCalls: calls,
      blocked: false,
    };
  }

  /** Continuous conversation is the same instance: the transcript is retained. */
  get messageCount(): number {
    return this.agent.state.messages.length;
  }

  /** Abort an in-flight run (stop control; subtask 11 builds the full stop UX). */
  abort(): void {
    this.agent.abort();
  }

  async close(): Promise<void> {
    this.agent.abort();
    await this.mcp.close();
  }
}

function lastAssistantText(
  messages: Array<AssistantMessage | { role: string; content?: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as AssistantMessage | { role: string; content?: Array<TextContent | ToolCall> };
    if (m.role !== "assistant") continue;
    const text = (m.content ?? [])
      .filter((c): c is TextContent => c.type === "text")
      .map((c) => c.text)
      .join("");
    if (text) return text;
    // An assistant message that only carried tool calls has no text yet.
  }
  return "";
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== "object") return String(result);
  const r = result as { content?: Array<{ type: string; text?: string }> };
  return (r.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}
