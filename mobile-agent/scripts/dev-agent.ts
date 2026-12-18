/**
 * dev-agent.ts — Subtask 06 real-run tool: drive the Pi Core Agent end to end.
 *
 *   npx tsx scripts/dev-agent.ts                        # one scripted user turn
 *   npx tsx scripts/dev-agent.ts --bridge                # phone tools over a live Phone Bridge
 *   npx tsx scripts/dev-agent.ts --message="..."         # custom user instruction
 *   npx tsx scripts/dev-agent.ts --turns="a|b|c"        # multi-turn conversation (| separated)
 *   npx tsx scripts/dev-agent.ts --interactive           # REPL (readline)
 *
 * Behavior:
 *  - Builds the model runtime from config (MA_MODEL_PROVIDER / MA_MODEL_ID /
 *    MA_MODEL_BASE_URL / MA_MODEL_API_KEY). If the provider has no key, prints a
 *    clear "model not configured" notice and exits 3 WITHOUT calling a model
 *    (never fakes a reply).
 *  - Phone tools are exposed to the Agent via the subtask-05 MCP server. With
 *    `--bridge` the Phone Bridge is started in-process so a tool call reaches a
 *    real Auto.js 6 phone; without it, tool calls return device_offline errors
 *    (still the honest, real executor path — never a fabricated success).
 *  - Prints, per turn: the user prompt, each tool call the model made (name +
 *    args + ok/error + text), and the final assistant reply.
 *
 * Exit codes: 0 = ok; 1 = fatal error; 2 = device offline (tool calls attempted
 *   but phone not registered); 3 = model provider unconfigured.
 */
import readline from "node:readline";
import { config, createAppLogger } from "../src/index.js";
import { createModelRuntime } from "../src/agent/model.js";
import { connectMcpPhoneTools } from "../src/agent/mcp-tools.js";
import { MobileAgent } from "../src/agent/index.js";
import { createPhoneMcpServer, BridgeTaskExecutor } from "../src/mcp/index.js";
import { BridgeServer } from "../src/bridge/index.js";

function parseArgs(): {
  bridge: boolean;
  message?: string;
  turns?: string[];
  interactive: boolean;
  toolTimeoutMs?: number;
} {
  const args = process.argv.slice(2);
  const out: {
    bridge: boolean;
    message?: string;
    turns?: string[];
    interactive: boolean;
    toolTimeoutMs?: number;
  } = { bridge: false, interactive: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--bridge") out.bridge = true;
    else if (a === "--interactive") out.interactive = true;
    else if (a === "--message" || a === "--message=") out.message = a === "--message" ? args[i += 1] : a.split("=")[1];
    else if (a.startsWith("--message=")) out.message = a.split("=").slice(1).join("=");
    else if (a === "--turns" || a === "--turns=") out.turns = (a === "--turns" ? args[i += 1] : a.split("=").slice(1).join("=")).split("|");
    else if (a.startsWith("--turns=")) out.turns = a.split("=").slice(1).join("=").split("|");
    else if (a === "--tool-timeout" || a === "--tool-timeout=") out.toolTimeoutMs = Number(a === "--tool-timeout" ? args[i += 1] : a.split("=").slice(1).join("="));
    else if (a.startsWith("--tool-timeout=")) out.toolTimeoutMs = Number(a.split("=").slice(1).join("="));
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const logger = createAppLogger();
  const model = createModelRuntime(config);
  logger.info("agent starting", {
    provider: model.providerId,
    model: model.modelId,
    api: model.api,
    builtin: model.builtin,
    bridge: args.bridge,
  });

  // Phone tools: with --bridge, start the Phone Bridge in-process and share the
  // store so MCP tool calls become real tasks the phone polls.
  let bridge: BridgeServer | undefined;
  let executor: unknown;
  if (args.bridge) {
    bridge = new BridgeServer({
      host: config.bridgeHost,
      port: config.bridgePort,
      token: config.accessToken,
      taskTimeoutMs: config.taskTimeoutMs,
      deviceOfflineMs: config.deviceOfflineMs,
      logger,
    });
    await bridge.start();
    executor = new BridgeTaskExecutor({
      backend: bridge.store,
      deviceId: config.deviceId,
      taskTimeoutMs: args.toolTimeoutMs ?? config.taskTimeoutMs,
      logger,
    });
    logger.info("phone bridge up for agent", {
      deviceId: config.deviceId,
      taskTimeoutMs: args.toolTimeoutMs ?? config.taskTimeoutMs,
    });
  } else {
    // No bridge: tool calls still go through a real executor object that will
    // report device_offline (honest), so the Agent sees the real error text.
    executor = new BridgeTaskExecutor({
      backend: {
        createTask: () => {
          throw new Error("no-bridge mode: no Phone Bridge was started; pass --bridge to reach a real phone");
        },
        getTask: () => null,
        isRegistered: () => false,
        isDeviceOnline: () => false,
        cancelTask: () => ({ cancelled: false }),
      },
      deviceId: config.deviceId,
      taskTimeoutMs: 1000,
      toolTimeoutMs: 1000,
      logger,
    });
  }

  const mcpTools = await connectMcpPhoneTools({
    buildServer: (exec) =>
      createPhoneMcpServer({
        executor: exec as Parameters<typeof createPhoneMcpServer>[0]["executor"],
        version: "0.6.0",
      }),
    executor,
  });

  const agent = new MobileAgent({
    model,
    mcpTools: mcpTools,
    systemPromptOptions: { deviceLabel: config.deviceId },
  });

  const toolNames = await agent.toolNames();
  logger.info("agent tools ready", { tools: toolNames });

  // Honesty gate: if the model has no key, do not call a model.
  const configured = await model.configured();
  if (!configured) {
    const reason = await agent.send("__probe__").then((t) => t.blockedReason);
    console.error(`[dev-agent] BLOCKED: ${reason}`);
    console.error("[dev-agent] Set MA_MODEL_API_KEY (or the provider's standard env var) and, for a custom provider, MA_MODEL_BASE_URL. No model call was made.");
    await agent.close();
    await bridge?.close();
    process.exit(3);
  }

  const runs: string[] = [];
  if (args.interactive) {
    console.log("(interactive mode: type a message per line; 'exit' to quit)");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    for (;;) {
      const line = await new Promise<string>((res) =>
        rl.question("you> ", (v) => res(v)),
      );
      if (line.trim().toLowerCase() === "exit") break;
      if (!line.trim()) continue;
      runs.push(line.trim());
    }
    rl.close();
  } else {
    runs.push(...(args.turns ?? [args.message ?? "Say hello and list the phone tools you can call."]));
  }

  let deviceOffline = false;
  for (const text of runs) {
    console.log(`\n=== user: ${text}`);
    const turn = await agent.send(text);
    for (const c of turn.toolCalls) {
      console.log(`  tool ${c.ok ? "OK" : "ERR"}: ${c.name} ${JSON.stringify(c.args)}`);
      if (c.text) console.log(`     -> ${c.text.split("\n")[0]}`);
      if (!c.ok && /device_offline/i.test(c.text)) deviceOffline = true;
    }
    console.log(`=== agent: ${turn.reply || "(no final text)"}`);
    if (turn.modelError) {
      console.error(`[dev-agent] model error: ${turn.modelError}`);
      await agent.close();
      await bridge?.close();
      process.exit(1);
    }
    if (turn.blocked) {
      console.log(`[dev-agent] BLOCKED: ${turn.blockedReason}`);
      await agent.close();
      await bridge?.close();
      process.exit(3);
    }
  }

  await agent.close();
  await bridge?.close();
  if (deviceOffline) {
    logger.warn("run finished with device_offline tool results (phone not registered/online)");
    process.exit(2);
  }
  logger.info("agent run complete");
}

main().catch((err) => {
  process.stderr.write(`[dev-agent] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
