/**
 * Optional `explorer.config.yaml` in the working directory, and model selection.
 *
 * A model comes from one of:
 *   --model scripted:<file>                        the fake model
 *   --model <name>                                 an entry under `models:` in the config
 *   --provider <preset> --model <id> [--endpoint]  any OpenAI-compatible server, Ollama or Anthropic, no config needed
 * With no --model / --provider, the config's `defaultModel` is used.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AnthropicBackend, ANTHROPIC_ENDPOINT } from "./llm/backends/anthropic.ts";
import { OllamaBackend } from "./llm/backends/ollama.ts";
import { DEFAULT_LOAD_TIMEOUT_MS, OpenAICompatibleBackend } from "./llm/backends/openai-compatible.ts";
import { ScriptedModel } from "./llm/backends/scripted.ts";
import { JsonStrategy, LlmDecisionModel } from "./llm/decide.ts";
import type { DecisionModel, Reasoning } from "./llm/types.ts";

/**
 * Provider presets. `ollama` uses Ollama's native API (its OpenAI-compatible endpoint silently
 * truncates prompts to 2048 tokens), `anthropic` Anthropic's Messages API (Claude); the rest speak
 * OpenAI's chat completions API and differ in default endpoint and key variable.
 */
export const PROVIDERS = {
  ollama: { endpoint: "http://localhost:11434" },
  lmstudio: { endpoint: "http://localhost:1234/v1" },
  llamacpp: { endpoint: "http://localhost:8080/v1" },
  vllm: { endpoint: "http://localhost:8000/v1" },
  /** Strata (github.com/Niko1221/Strata). Its API key is optional: set apiKeyEnv if the server has one. */
  strata: { endpoint: "http://127.0.0.1:8080/v1" },
  openai: { endpoint: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  openrouter: { endpoint: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  /** Claude. Without the key variable set, the SDK uses the profile from `ant auth login`. */
  anthropic: { endpoint: ANTHROPIC_ENDPOINT, apiKeyEnv: "ANTHROPIC_API_KEY" },
  "openai-compatible": {},
} as const satisfies Record<string, { endpoint?: string; apiKeyEnv?: string }>;
export type ProviderName = keyof typeof PROVIDERS;

const LlmSettings = {
  /** Name of the environment variable holding the API key (never the key itself). */
  apiKeyEnv: z.string().optional(),
  json: JsonStrategy.default("auto"),
  /** null = don't send one. */
  temperature: z.number().nullable().default(0),
  maxTokens: z.number().int().positive().default(1024),
  timeoutMs: z.number().int().positive().default(120_000),
  /** Extra time a request gets when the model has to load first (big local models take minutes). */
  loadTimeoutMs: z.number().int().positive().default(DEFAULT_LOAD_TIMEOUT_MS),
  maxRetries: z.number().int().min(0).default(2),
  requireReason: z.boolean().optional(),
  /** Reasoning models: "on" or "off" (absent = the model's default). */
  reasoning: z.enum(["on", "off"]).optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
};

const OPENAI_PRESETS = Object.keys(PROVIDERS).filter((p) => p !== "ollama" && p !== "anthropic") as [ProviderName, ...ProviderName[]];

const ModelConfig = z.discriminatedUnion("backend", [
  z.object({ backend: z.literal("scripted"), file: z.string() }),
  z.object({
    backend: z.literal("ollama"),
    endpoint: z.string().default(PROVIDERS.ollama.endpoint),
    model: z.string(),
    /** Context window per request (Ollama's num_ctx). Page snapshots need room: 8192+ recommended. */
    contextLength: z.number().int().positive().default(8192),
    ...LlmSettings,
  }),
  z.object({
    backend: z.literal("anthropic"),
    endpoint: z.string().default(ANTHROPIC_ENDPOINT),
    model: z.string(),
    /** Cache the system prompt between requests (cheaper and faster from the second request). */
    promptCaching: z.boolean().default(true),
    ...LlmSettings,
  }),
  z.object({
    backend: z.literal("openai-compatible"),
    /** A preset to take the endpoint / key variable from. */
    provider: z.enum(OPENAI_PRESETS).optional(),
    endpoint: z.string().optional(),
    model: z.string(),
    ...LlmSettings,
  }),
]);
export type ModelConfig = z.infer<typeof ModelConfig>;

export const ConfigSchema = z.object({
  browser: z.object({ channel: z.string().optional() }).prefault({}),
  testIdAttribute: z.string().default("data-testid"),
  promptVariant: z.string().default("v1"),
  maxSnapshotTokens: z.number().int().positive().default(6000),
  maxActionsPerStep: z.number().int().positive().default(8),
  /** Fail a step after this many attempts in a row that didn't work. */
  maxFailuresInARow: z.number().int().positive().default(4),
  /** How long a page may take to load on "goto", ms. */
  navigationTimeout: z.number().int().positive().default(30_000),
  /** Require a "reason" before every action. Overridable per model. */
  requireReason: z.boolean().default(false),
  defaultModel: z.string().optional(),
  models: z.record(z.string(), ModelConfig).default({}),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(path = "explorer.config.yaml"): Config {
  const abs = resolve(path);
  const raw = existsSync(abs) ? parseYaml(readFileSync(abs, "utf8")) : {};
  const parsed = ConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new ConfigError(`${abs}: invalid config:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export class ConfigError extends Error {}

/** What the CLI was given. Flags override the config entry's settings. */
export interface ModelSelection {
  model?: string;
  provider?: string;
  endpoint?: string;
  json?: string;
  apiKeyEnv?: string;
  temperature?: number | null;
  maxTokens?: number;
  timeoutMs?: number;
  loadTimeoutMs?: number;
  contextLength?: number;
  reasoning?: Reasoning;
  /** Anthropic only: cache the system prompt between requests. */
  promptCaching?: boolean;
}

export interface CreateModelOptions {
  onWarning?: (message: string) => void;
}

export function createModel(sel: ModelSelection, config: Config, opts: CreateModelOptions = {}): DecisionModel {
  if (sel.provider) {
    if (!(sel.provider in PROVIDERS)) {
      throw new ConfigError(`unknown provider "${sel.provider}"; known: ${Object.keys(PROVIDERS).join(", ")}`);
    }
    if (!sel.model) throw new ConfigError(`--provider ${sel.provider} needs --model <model id on that server>`);
    const entry =
      sel.provider === "ollama"
        ? ModelConfig.parse({ backend: "ollama", model: sel.model })
        : sel.provider === "anthropic"
          ? ModelConfig.parse({ backend: "anthropic", model: sel.model, apiKeyEnv: PROVIDERS.anthropic.apiKeyEnv })
          : ModelConfig.parse({ backend: "openai-compatible", provider: sel.provider, model: sel.model });
    if (entry.backend === "scripted") throw new Error("unreachable");
    return buildLlm(`${sel.provider}:${sel.model}`, entry, sel, opts);
  }

  const name = sel.model ?? config.defaultModel;
  if (!name) {
    throw new ConfigError(
      "no model given: use --model <name|scripted:file>, or --provider <preset> --model <id>, or set defaultModel in explorer.config.yaml",
    );
  }
  if (name.startsWith("scripted:")) return new ScriptedModel(name.slice("scripted:".length));

  const entry = config.models[name];
  if (!entry) {
    const known = Object.keys(config.models);
    throw new ConfigError(
      `unknown model "${name}"${known.length ? `; configured: ${known.join(", ")}` : ""}. ` +
        `Use scripted:<file>, add it under models: in explorer.config.yaml, or pass --provider.`,
    );
  }
  if (entry.backend === "scripted") return new ScriptedModel(entry.file);
  return buildLlm(name, entry, sel, opts);
}

function buildLlm(
  id: string,
  entry: Exclude<ModelConfig, { backend: "scripted" }>,
  sel: ModelSelection,
  opts: CreateModelOptions,
): DecisionModel {
  const strategy = sel.json === undefined ? entry.json : JsonStrategy.parse(sel.json);
  const reasoning = sel.reasoning ?? entry.reasoning;
  const llmOpts = { strategy, maxRetries: entry.maxRetries, requireReason: entry.requireReason, reasoning, onWarning: opts.onWarning };
  if (entry.backend === "ollama") {
    const backend = new OllamaBackend({
      endpoint: sel.endpoint ?? entry.endpoint,
      model: entry.model,
      temperature: sel.temperature !== undefined ? sel.temperature : entry.temperature,
      maxTokens: sel.maxTokens ?? entry.maxTokens,
      timeoutMs: sel.timeoutMs ?? entry.timeoutMs,
      loadTimeoutMs: sel.loadTimeoutMs ?? entry.loadTimeoutMs,
      contextLength: sel.contextLength ?? entry.contextLength,
      extraOptions: entry.extraBody,
      reasoning,
      onWarning: opts.onWarning,
    });
    return new LlmDecisionModel(id, backend, llmOpts);
  }

  if (entry.backend === "anthropic") {
    // No key in the variable is fine: the SDK then looks for one itself (ANTHROPIC_API_KEY, or
    // the profile `ant auth login` stored), and says so on the first request if there is none.
    const apiKeyEnv = sel.apiKeyEnv ?? entry.apiKeyEnv;
    const backend = new AnthropicBackend({
      endpoint: sel.endpoint ?? entry.endpoint,
      model: entry.model,
      apiKey: apiKeyEnv ? process.env[apiKeyEnv] || undefined : undefined,
      maxTokens: sel.maxTokens ?? entry.maxTokens,
      timeoutMs: sel.timeoutMs ?? entry.timeoutMs,
      maxRetries: entry.maxRetries,
      promptCaching: sel.promptCaching ?? entry.promptCaching,
      extraBody: entry.extraBody,
      reasoning,
      onWarning: opts.onWarning,
    });
    return new LlmDecisionModel(id, backend, llmOpts);
  }

  const preset: { endpoint?: string; apiKeyEnv?: string } = entry.provider ? PROVIDERS[entry.provider] : {};
  const endpoint = sel.endpoint ?? entry.endpoint ?? preset.endpoint;
  if (!endpoint) throw new ConfigError(`model "${id}" has no endpoint: pass --endpoint or set endpoint in the config`);

  const apiKeyEnv = sel.apiKeyEnv ?? entry.apiKeyEnv ?? preset.apiKeyEnv;
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
  if (apiKeyEnv && !apiKey) throw new ConfigError(`model "${id}" needs an API key in the environment variable ${apiKeyEnv}`);

  const backend = new OpenAICompatibleBackend({
    endpoint,
    model: entry.model,
    apiKey,
    temperature: sel.temperature !== undefined ? sel.temperature : entry.temperature,
    maxTokens: sel.maxTokens ?? entry.maxTokens,
    timeoutMs: sel.timeoutMs ?? entry.timeoutMs,
    loadTimeoutMs: sel.loadTimeoutMs ?? entry.loadTimeoutMs,
    extraBody: entry.extraBody,
    reasoning,
    onWarning: opts.onWarning,
  });
  return new LlmDecisionModel(id, backend, llmOpts);
}
