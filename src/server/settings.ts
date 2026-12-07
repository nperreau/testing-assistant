/**
 * UI settings: appearance, AI providers, model behaviour, browser. Stored in `.explorer/ui.json`.
 * API keys live separately in `.explorer/secrets.env` and are never sent back to the browser.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createModel, ConfigSchema, type ModelSelection } from "../config.ts";
import { JsonStrategy } from "../llm/decide.ts";
import { ScriptedModel } from "../llm/backends/scripted.ts";
import type { DecisionModel } from "../llm/types.ts";
import { normalizeOpenAiEndpoint } from "../llm/endpoint.ts";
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
  /** Output limit when reasoning is on: the reasoning shares it with the answer. */
  reasoningMaxTokens: z.number().int().positive().default(4096),
  requireReason: z.boolean().default(false),
  maxActionsPerStep: z.number().int().min(1).max(30).default(8),
  /** Fail a step after this many attempts in a row that didn't work. */
  maxFailuresInARow: z.number().int().min(1).max(30).default(4),
  /** How long a page may take to load on "goto", seconds. */
  pageLoadTimeout: z.number().int().min(1).max(600).default(30),
  headed: z.boolean().default(false),
  /** Browser: "chrome", "msedge", "firefox", "webkit", or "" for the bundled Chromium. */
  channel: z.string().default("chrome"),
  /** Colour theme of the web app: follow the system, or force light or dark. */
  theme: z.enum(["system", "light", "dark"]).default("system"),
  /** Squash TM connection for importing test cases. The token or password is in secrets.env. */
  squash: z
    .object({
      url: z.string().min(1),
      auth: z.enum(["token", "basic"]),
      username: z.string().optional(),
      /** Site URL given to imported tests. */
      baseURL: z.string().optional(),
    })
    .optional(),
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
export type PublicSettings = Omit<Settings, "providers"> & { providers: (Provider & { hasKey: boolean })[]; squashHasSecret: boolean };

/** Where the Squash TM token or password is kept (in secrets.env and the process environment). */
export const SQUASH_SECRET_ENV = "EXPLORER_SQUASH_SECRET";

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
      squashHasSecret: !!process.env[SQUASH_SECRET_ENV],
    };
  }

  /** Saves the Squash TM connection; `secret` replaces the stored token/password when given. */
  saveSquash(squash: NonNullable<Settings["squash"]>, secret?: string): PublicSettings {
    if (secret) {
      writeEnvValue(this.secretsFile, SQUASH_SECRET_ENV, secret);
      process.env[SQUASH_SECRET_ENV] = secret;
    }
    this.settings = { ...this.settings, squash };
    writeFileSync(this.file, JSON.stringify(this.settings, null, 2) + "\n");
    return this.public();
  }

  /**
   * Saves settings. `apiKeys` maps provider id → new key ("" removes it). A provider without a
   * key variable gets one named after it.
   */
  save(next: unknown, apiKeys: Record<string, string> = {}): PublicSettings {
    const s = SettingsSchema.parse(next);
    // Pasted links (".../v1/chat/completions", "localhost:1234") become proper base URLs.
    for (const p of s.providers) if (p.kind === "openai-compatible") p.endpoint = normalizeOpenAiEndpoint(p.endpoint).endpoint;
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
    if (res.status === 404) throw new Error(`no API at ${base}/models (is this the server's API address?)`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: { id: string }[] };
    let models = (data.data ?? []).map((m) => ({ id: m.id, detail: undefined as string | undefined }));

    // LM Studio also has its own REST API saying which models are loaded and which are embeddings.
    const info = await lmStudioModels(base, headers);
    if (info) {
      models = models
        .filter((m) => info.get(m.id)?.type !== "embeddings")
        .map((m) => ({ id: m.id, detail: info.get(m.id)?.state === "loaded" ? "loaded" : undefined }));
    } else {
      models = models.filter((m) => !/(^|[-_/])embed/i.test(m.id));
    }
    models.sort((a, b) => Number(!!b.detail) - Number(!!a.detail) || a.id.localeCompare(b.id));
    return { providerId: p.id, ok: true, models };
  } catch (e) {
    return { providerId: p.id, ok: false, models: [], error: networkError(e) };
  }
}

/** "fetch failed" says nothing; name the actual cause. */
export function networkError(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  if (err.name === "TimeoutError") return "no answer (timeout)";
  switch (err.cause?.code) {
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      return "the server's HTTPS certificate isn't trusted (a company certificate? start the tool with NODE_EXTRA_CA_CERTS=<path to the CA .pem>)";
    case "CERT_HAS_EXPIRED":
      return "the server's HTTPS certificate has expired";
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "the server's HTTPS certificate is for another host name";
    case "ECONNREFUSED":
      return "not running (nothing answers at this address)";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "unknown host name";
    case "ECONNRESET":
      return "the connection was dropped";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "this machine can't be reached on the network";
  }
  return err.cause?.message ? `${err.message} (${err.cause.message})` : err.message;
}

async function lmStudioModels(base: string, headers: Record<string, string>): Promise<Map<string, { type?: string; state?: string }> | undefined> {
  try {
    const res = await fetch(`${new URL(base).origin}/api/v0/models`, { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { data?: { id: string; type?: string; state?: string }[] };
    if (!Array.isArray(data.data)) return undefined;
    return new Map(data.data.map((m) => [m.id, { type: m.type, state: m.state }]));
  } catch {
    return undefined;
  }
}

// ---------- connecting a pasted API link ----------

export interface Connected {
  settings: PublicSettings;
  providerId: string;
  models: ProviderModels["models"];
  /** A model to preselect: the one named in the link, or the only (or only loaded) one. */
  suggestedModel?: string;
}

export class ConnectError extends Error {}

/**
 * Adds (or re-enables) an OpenAI-compatible provider from a pasted link, after checking that it
 * answers. Typical use: an LM Studio server, local or on another machine.
 */
export async function connectLink(store: SettingsStore, link: string, name?: string, apiKey?: string): Promise<Connected> {
  let norm;
  try {
    norm = normalizeOpenAiEndpoint(link);
  } catch (e) {
    throw new ConnectError((e as Error).message);
  }
  const current = store.get();
  const existing = current.providers.find((p) => p.kind === "openai-compatible" && p.endpoint === norm.endpoint);
  const u = new URL(norm.endpoint);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  const lmStudio = u.port === "1234";
  const fallbackName = `${lmStudio ? "LM Studio" : "API"}${local && lmStudio ? "" : ` (${u.host})`}`;

  let id = existing?.id;
  if (!id) {
    const base = `link-${u.host.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
    id = base;
    for (let i = 2; current.providers.some((p) => p.id === id); i++) id = `${base}-${i}`;
  }
  const provider: Provider = existing
    ? { ...existing, enabled: true, ...(name?.trim() ? { name: name.trim() } : {}) }
    : { id, name: name?.trim() || fallbackName, kind: "openai-compatible", endpoint: norm.endpoint, enabled: true };

  let check = await listModels(provider, 6000, apiKey);
  // A link to some other path on the right server: try the usual OpenAI-compatible base too.
  const usual = `${u.origin}/v1`;
  if (!check.ok && !existing && norm.endpoint !== usual) {
    const retry = await listModels({ ...provider, endpoint: usual }, 6000, apiKey);
    if (retry.ok) {
      provider.endpoint = usual;
      check = retry;
    }
  }
  if (!check.ok) throw new ConnectError(`${norm.endpoint}: ${check.error}`);
  if (check.models.length === 0) throw new ConnectError(`${norm.endpoint} answers, but offers no models (load or download one in LM Studio)`);

  const providers = existing ? current.providers.map((p) => (p.id === id ? provider : p)) : [...current.providers, provider];
  const settings = store.save({ ...current, providers }, apiKey ? { [id]: apiKey } : {});
  const loaded = check.models.filter((m) => m.detail === "loaded");
  const suggestedModel =
    (norm.model && check.models.some((m) => m.id === norm.model) ? norm.model : undefined) ??
    (loaded.length === 1 ? loaded[0]!.id : check.models.length === 1 ? check.models[0]!.id : undefined);
  return { settings, providerId: id, models: check.models, suggestedModel };
}

// ---------- building a model for a run ----------

export interface ModelChoice {
  providerId: string;
  model: string;
}

export function modelFor(
  choice: ModelChoice,
  settings: Settings,
  onWarning: (m: string) => void,
  /** Per-use changes, e.g. a larger output budget for writing steps. */
  override: (sel: ModelSelection, p: Provider) => ModelSelection = (sel) => sel,
): DecisionModel {
  // Test hook: the scripted fake model, e.g. { providerId: "scripted", model: "path/to/decisions.json" }.
  if (choice.providerId === "scripted") return new ScriptedModel(choice.model);
  const p = settings.providers.find((x) => x.id === choice.providerId);
  if (!p) throw new Error(`unknown provider "${choice.providerId}"`);
  const sel = override({
    provider: p.kind === "ollama" ? "ollama" : "openai-compatible",
    endpoint: p.endpoint,
    model: choice.model,
    json: settings.json,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    contextLength: p.contextLength,
    apiKeyEnv: p.apiKeyEnv,
  }, p);
  const m = createModel(sel, ConfigSchema.parse({}), { onWarning });
  // Name runs after the provider the user knows, not the backend preset.
  Object.defineProperty(m, "id", { value: `${p.name} · ${choice.model}` });
  return m;
}
