/**
 * UI settings: AI providers, model behaviour, browser. Stored in `.explorer/ui.json`.
 * API keys live separately in `.explorer/secrets.env` and are never sent back to the browser.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createModel, ConfigSchema, type ModelSelection } from "../config.ts";
import { JsonStrategy } from "../llm/decide.ts";
import { ScriptedModel } from "../llm/backends/scripted.ts";
import type { DecisionModel } from "../llm/types.ts";
import { readEnvFile, writeEnvValue } from "./envfile.ts";

export const ProviderSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  kind: z.enum(["ollama", "openai-compatible"]),
  endpoint: z.string().min(1),
  enabled: z.boolean(),
  /** Ollama only: context window per request. */
  contextLength: z.number().int().positive().optional(),
  /** openai-compatible: the environment variable holding the key. */
  apiKeyEnv: z.string().optional(),
});
export type Provider = z.infer<typeof ProviderSchema>;

export const SettingsSchema = z.object({
  providers: z.array(ProviderSchema),
  lastModel: z.object({ providerId: z.string(), model: z.string() }).optional(),
  json: JsonStrategy.default("auto"),
  temperature: z.number().min(0).max(2).default(0),
  maxTokens: z.number().int().positive().default(1024),
  requireReason: z.boolean().default(false),
  maxActionsPerStep: z.number().int().min(1).max(30).default(8),
  headed: z.boolean().default(false),
  /** Playwright channel: "chrome", "msedge", or "" for the bundled Chromium. */
  channel: z.string().default("chrome"),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_PROVIDERS: Provider[] = [
  { id: "ollama", name: "Ollama", kind: "ollama", endpoint: "http://localhost:11434", enabled: true, contextLength: 8192 },
  { id: "lmstudio", name: "LM Studio", kind: "openai-compatible", endpoint: "http://localhost:1234/v1", enabled: false },
  { id: "llamacpp", name: "llama.cpp", kind: "openai-compatible", endpoint: "http://localhost:8080/v1", enabled: false },
  { id: "vllm", name: "vLLM", kind: "openai-compatible", endpoint: "http://localhost:8000/v1", enabled: false },
  { id: "openai", name: "OpenAI", kind: "openai-compatible", endpoint: "https://api.openai.com/v1", enabled: false, apiKeyEnv: "OPENAI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", kind: "openai-compatible", endpoint: "https://openrouter.ai/api/v1", enabled: false, apiKeyEnv: "OPENROUTER_API_KEY" },
];

/** What the browser gets: settings plus, per provider, whether a key is stored. */
export type PublicSettings = Omit<Settings, "providers"> & { providers: (Provider & { hasKey: boolean })[] };

export class SettingsStore {
  private readonly file: string;
  private readonly secretsFile: string;
  private settings: Settings;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "ui.json");
    this.secretsFile = join(dir, "secrets.env");
    this.settings = this.read();
    // Keys go into the process environment, where the model layer reads them.
    for (const [k, v] of Object.entries(readEnvFile(this.secretsFile))) process.env[k] = v;
  }

  private read(): Settings {
    if (existsSync(this.file)) {
      const parsed = SettingsSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed.success) return parsed.data;
    }
    return SettingsSchema.parse({ providers: DEFAULT_PROVIDERS });
  }

  get(): Settings {
    return this.settings;
  }

  public(): PublicSettings {
    return {
      ...this.settings,
      providers: this.settings.providers.map((p) => ({ ...p, hasKey: !!(p.apiKeyEnv && process.env[p.apiKeyEnv]) })),
    };
  }

  /**
   * Saves settings. `apiKeys` maps provider id → new key ("" removes it). A provider without a
   * key variable gets one named after it.
   */
  save(next: unknown, apiKeys: Record<string, string> = {}): PublicSettings {
    const s = SettingsSchema.parse(next);
    const ids = new Set<string>();
    for (const p of s.providers) {
      if (ids.has(p.id)) throw new Error(`two providers have the id "${p.id}"`);
      ids.add(p.id);
    }
    for (const [id, key] of Object.entries(apiKeys)) {
      const p = s.providers.find((x) => x.id === id);
      if (!p || p.kind !== "openai-compatible") continue;
      p.apiKeyEnv ??= `EXPLORER_KEY_${id.toUpperCase().replace(/-/g, "_")}`;
      writeEnvValue(this.secretsFile, p.apiKeyEnv, key);
      if (key) process.env[p.apiKeyEnv] = key;
      else delete process.env[p.apiKeyEnv];
    }
    this.settings = s;
    writeFileSync(this.file, JSON.stringify(s, null, 2) + "\n");
    return this.public();
  }

  setLastModel(providerId: string, model: string) {
    this.settings = { ...this.settings, lastModel: { providerId, model } };
    writeFileSync(this.file, JSON.stringify(this.settings, null, 2) + "\n");
  }
}

// ---------- discovering models ----------

export interface ProviderModels {
  providerId: string;
  ok: boolean;
  models: { id: string; detail?: string }[];
  error?: string;
}

/** `apiKey` overrides the stored key (testing a key before saving it). */
export async function listModels(p: Provider, timeoutMs = 4000, apiKey?: string): Promise<ProviderModels> {
  const base = p.endpoint.replace(/\/+$/, "");
  try {
    if (p.kind === "ollama") {
      const res = await fetch(`${base.replace(/\/(v1|api)$/, "")}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { models?: { name: string; details?: { parameter_size?: string } }[] };
      return {
        providerId: p.id,
        ok: true,
        models: (data.models ?? []).map((m) => ({ id: m.name, detail: m.details?.parameter_size })).sort((a, b) => a.id.localeCompare(b.id)),
      };
    }
    const headers: Record<string, string> = {};
    const key = apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined);
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 || res.status === 403) throw new Error(key ? "the API key was refused" : "needs an API key");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: { id: string }[] };
    return { providerId: p.id, ok: true, models: (data.data ?? []).map((m) => ({ id: m.id })).sort((a, b) => a.id.localeCompare(b.id)) };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    const msg = err.name === "TimeoutError" ? "no answer (timeout)" : err.cause?.code === "ECONNREFUSED" ? "not running" : err.message;
    return { providerId: p.id, ok: false, models: [], error: msg };
  }
}

// ---------- building a model for a run ----------

export interface ModelChoice {
  providerId: string;
  model: string;
}

export function modelFor(choice: ModelChoice, settings: Settings, onWarning: (m: string) => void): DecisionModel {
  // Test hook: the scripted fake model, e.g. { providerId: "scripted", model: "path/to/decisions.json" }.
  if (choice.providerId === "scripted") return new ScriptedModel(choice.model);
  const p = settings.providers.find((x) => x.id === choice.providerId);
  if (!p) throw new Error(`unknown provider "${choice.providerId}"`);
  const sel: ModelSelection = {
    provider: p.kind === "ollama" ? "ollama" : "openai-compatible",
    endpoint: p.endpoint,
    model: choice.model,
    json: settings.json,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    contextLength: p.contextLength,
    apiKeyEnv: p.apiKeyEnv,
  };
  const m = createModel(sel, ConfigSchema.parse({}), { onWarning });
  // Name runs after the provider the user knows, not the backend preset.
  Object.defineProperty(m, "id", { value: `${p.name} · ${choice.model}` });
  return m;
}
