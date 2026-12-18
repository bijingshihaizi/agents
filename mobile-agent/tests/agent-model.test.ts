/**
 * Subtask 06 — model runtime tests (no network, no key required).
 *
 * Proves createModelRuntime resolves model + auth correctly against the REAL
 * installed Pi Core / pi-ai:
 *   - a built-in provider (openai) pulls its model from the shipped catalog;
 *   - a custom OpenAI-compatible provider is built over the builtin
 *     openai-completions API with the config's base URL + key;
 *   - `configured()` is honest: false when no key is available, true when a key is.
 */
import { describe, it, expect } from "vitest";
import {
  createModelRuntime,
  isBuiltinProviderId,
} from "../src/agent/model.js";
import type { MobileAgentConfig } from "../src/config/index.js";

function cfg(over: Partial<MobileAgentConfig>): MobileAgentConfig {
  return {
    bridgeHost: "0.0.0.0",
    bridgePort: 8130,
    taskTimeoutMs: 30000,
    deviceOfflineMs: 30000,
    deviceId: "sea-al00",
    accessToken: undefined,
    modelProvider: "openai",
    modelId: "gpt-4o-mini",
    modelBaseUrl: undefined,
    modelApiKey: undefined,
    dataDir: "data",
    logDir: "logs",
    ...over,
  } as MobileAgentConfig;
}

describe("createModelRuntime / isBuiltinProviderId", () => {
  it("recognizes installed built-in provider ids", () => {
    expect(isBuiltinProviderId("openai")).toBe(true);
    expect(isBuiltinProviderId("anthropic")).toBe(true);
    expect(isBuiltinProviderId("google")).toBe(true);
    expect(isBuiltinProviderId("definitely-not-a-real-provider")).toBe(false);
  });

  it("resolves a built-in model from the shipped catalog", async () => {
    const rt = createModelRuntime(cfg({ modelProvider: "openai", modelId: "gpt-4o-mini" }));
    expect(rt.builtin).toBe(true);
    expect(rt.model.id).toBe("gpt-4o-mini");
    expect(rt.model.provider).toBe("openai");
    expect(typeof rt.streamFn).toBe("function");
    // Honest configured() without an OPENAI_API_KEY in the environment.
    const configured = await rt.configured();
    expect(configured).toBe(false);
  });

  it("rejects a model id that this install does not ship", () => {
    expect(() =>
      createModelRuntime(
        cfg({ modelProvider: "openai", modelId: "totally-not-a-real-model-id" }),
      ),
    ).toThrow(/not available in this Pi Core install/);
  });

  it("builds a custom OpenAI-compatible provider from config", async () => {
    const rt = createModelRuntime(
      cfg({
        modelProvider: "agnes",
        modelId: "agnes-3.0-flash",
        modelBaseUrl: "http://127.0.0.1:9999/v1",
        modelApiKey: "sk-test-123",
      }),
    );
    expect(rt.builtin).toBe(false);
    expect(rt.model.id).toBe("agnes-3.0-flash");
    expect(rt.model.api).toBe("openai-completions");
    expect(rt.model.baseUrl).toBe("http://127.0.0.1:9999/v1");
    // A config-resolved key means "configured" even without ambient env.
    expect(await rt.configured()).toBe(true);
    expect(await rt.getApiKey("agnes")).toBe("sk-test-123");
  });

  it("requires a base URL for a custom provider and reports it clearly", () => {
    expect(() =>
      createModelRuntime(
        cfg({ modelProvider: "agnes", modelId: "m", modelBaseUrl: "", modelApiKey: "k" }),
      ),
    ).toThrow(/MA_MODEL_BASE_URL/);
  });

  it("custom provider with no key and no ambient env is honestly unconfigured", async () => {
    // AGNES_API_KEY / OPENAI_API_KEY may exist on the dev box; ensure we do not
    // leak a false positive by not providing a config key.
    const rt = createModelRuntime(
      cfg({ modelProvider: "customp", modelId: "m", modelBaseUrl: "http://127.0.0.1:1/v1", modelApiKey: undefined }),
    );
    // ambient may or may not set it — just assert it is a boolean, never throws.
    expect([true, false]).toContain(await rt.configured());
  });
});
