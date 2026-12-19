/**
 * Model runtime for the Mobile Agent (subtask 06 — Pi Core integration).
 *
 * Reuses Pi Core / pi-ai's model layer (builtin catalog + provider factories) so
 * we do NOT re-implement a model-protocol adapter. Two resolution paths:
 *
 *   - BUILTIN provider (MA_MODEL_PROVIDER is one of pi-ai's builtin ids,
 *     e.g. "openai"/"anthropic"/"google"): use the generated catalog
 *     (providers/all) — model metadata and auth come from pi-ai itself.
 *   - CUSTOM OpenAI-compatible provider (any other id, e.g. an "agnes"
 *     gateway): build a provider over the builtin openai-completions API with
 *     MA_MODEL_BASE_URL + MA_MODEL_API_KEY (fallback AGNES_API_KEY).
 *
 * Nothing here hardcodes a model that this version does not actually ship.
 */
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type Model,
  type Models,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { MobileAgentConfig } from "../config/index.js";
import { ModelRateLimiter } from "./rate-limit.js";

/** The pieces of the model layer the Agent loop and runner need. */
export interface ModelRuntime {
  models: Models;
  model: Model<Api>;
  providerId: string;
  modelId: string;
  api: string;
  /** True when the resolved provider came from the built-in catalog. */
  builtin: boolean;
  /**
   * Does the provider have a resolvable API key *right now* (no network hit)?
   * Used to report "model not configured" honestly instead of faking a reply.
   */
  configured(): Promise<boolean>;
  /** Resolve the provider's API key, or undefined when unconfigured. */
  getApiKey(provider: string): Promise<string | undefined>;
  /** The stream function to hand to the Agent (pi-ai normalizes + authenticates). */
  streamFn: StreamFn;
  /**
   * Await before issuing another model call (minimum gap + pending backoff).
   * Optional so hand-built test runtimes need not implement it; the real
   * runtime always provides it. No-op when pacing is disabled (gap 0).
   */
  paceBefore?(): Promise<void>;
  /** Signal that the last call was rate-limited (429 / swallowed empty reply). */
  noteRateLimited?(): void;
  /** Signal that the last call succeeded (clears the backoff). */
  noteHealthy?(): void;
}

const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set(
  builtinModels()
    .getProviders()
    .map((p) => p.id),
);

/** Is this provider id understood by the installed pi-ai catalog? */
export function isBuiltinProviderId(id: string): boolean {
  return BUILTIN_PROVIDER_IDS.has(id);
}

/**
 * Build the model runtime for a config. Model construction is synchronous;
 * `configured()`/`getApiKey()` are the async, auth-aware parts.
 *
 * Throws when the requested model cannot be resolved (unknown builtin model id,
 * or a custom provider with no base URL) — it never fabricates a model.
 */
export function createModelRuntime(cfg: MobileAgentConfig): ModelRuntime {
  const providerId = cfg.modelProvider;
  const modelId = cfg.modelId;

  let models: MutableModels;
  let builtin = false;

  if (isBuiltinProviderId(providerId)) {
    models = builtinModels();
    builtin = true;
  } else {
    // Custom OpenAI-compatible endpoint (Agnes gateway, local llama.cpp, ...).
    // Built on pi-ai's own openai-completions implementation — we only supply
    // identity, base URL, a single chat model, and key resolution.
    models = createModels() as unknown as MutableModels;
    const baseUrl = cfg.modelBaseUrl?.trim() || "";
    if (!baseUrl) {
      throw new Error(
        `Model provider "${providerId}" is not a built-in pi-ai provider and ` +
          "MA_MODEL_BASE_URL is empty. Set MA_MODEL_BASE_URL (and MA_MODEL_API_KEY, " +
          "or AGNES_API_KEY) to point at a real OpenAI-compatible endpoint.",
      );
    }
    models.setProvider(
      createProvider({
        id: providerId,
        name: providerId,
        baseUrl,
        auth: {
          // Stored key from config wins (env > .env), else ambient env vars.
          apiKey: envApiKeyAuth(`${providerId} API key`, [
            "MA_MODEL_API_KEY",
            "AGNES_API_KEY",
          ]),
        },
        models: [
          {
            id: modelId,
            name: modelId,
            api: "openai-completions",
            provider: providerId,
            baseUrl,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 16384,
            reasoning: false,
          },
        ],
        api: openAICompletionsApi(),
      }),
    );
  }

  const model = models.getModel(providerId, modelId);
  if (!model) {
    throw new Error(
      `Model "${providerId}/${modelId}" is not available in this Pi Core install. ` +
        (builtin
          ? "The model id is not in the built-in catalog for that provider; pick a " +
            "model id this version ships (see `npm run verify:pi-core`)."
          : "A custom provider has exactly one configured model; check MA_MODEL_ID."),
    );
  }

  // For the custom path, the config-resolved key (env > .env) is authoritative so a
  // key living only in .env still works. pi-ai's request path honors options.apiKey
  // over ambient resolution.
  const customKey = builtin ? undefined : cfg.modelApiKey ?? undefined;

  // Subtask 12 hardening: shared pacing + 429 backoff across every model call
  // so request density stays inside the free-tier sliding window. With
  // modelMinCallGapMs = 0 the limiter adds no minimum wait (backoff still
  // applies only when noteRateLimited is called), so behavior is unchanged.
  const limiter = new ModelRateLimiter(cfg.modelMinCallGapMs);

  const streamFn: StreamFn = async (m, ctx, opts) => {
    await limiter.wait();
    return models.streamSimple(m as Model<Api>, ctx, {
      ...(opts as SimpleStreamOptions | undefined),
      ...(customKey ? { apiKey: customKey } : {}),
    });
  };

  const configured: ModelRuntime["configured"] = async () => {
    const r = await models.getAuth(providerId);
    // Custom provider is configured if ambient OR the config-resolved key exists.
    if (customKey && !r) return true;
    return r !== undefined;
  };

  const getApiKey: ModelRuntime["getApiKey"] = async (p) => {
    if (p === providerId && customKey) return customKey;
    const r = await models.getAuth(p);
    return r?.auth.apiKey ?? undefined;
  };

  const paceBefore: ModelRuntime["paceBefore"] = async () => {
    await limiter.wait();
  };
  const noteRateLimited: ModelRuntime["noteRateLimited"] = () => {
    limiter.notifyRateLimited();
  };
  const noteHealthy: ModelRuntime["noteHealthy"] = () => {
    limiter.clearRateLimited();
  };

  return {
    models,
    model,
    providerId,
    modelId,
    api: model.api,
    builtin,
    configured,
    getApiKey,
    streamFn,
    paceBefore,
    noteRateLimited,
    noteHealthy,
  };
}
