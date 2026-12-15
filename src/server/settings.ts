/**
 * UI settings: appearance, AI providers, model behaviour, browser. Stored in `.explorer/ui.json`.
 * API keys live separately in `.explorer/secrets.env` and are never sent back to the browser.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createModel, ConfigSchema, type ModelSelection } from "../config.ts";
import { JsonStrategy } from "../llm/decide.ts";
import { isLoopback } from "../browser/guard.ts";
import { anthropicClient, anthropicErrorText, ANTHROPIC_ENDPOINT } from "../llm/backends/anthropic.ts";
import { ScriptedModel } from "../llm/backends/scripted.ts";
import type { DecisionModel } from "../llm/types.ts";
import { normalizeOpenAiEndpoint } from "../llm/endpoint.ts";
import { readEnvFile, writeEnvValue } from "./envfile.ts";
import { CAPABILITIES, newProfileId, OLLAMA_DEFAULT_CONTEXT, prefill, profileName, type CapabilityName } from "./profiles.ts";

export const ProviderSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  kind: z.enum(["ollama", "openai-compatible", "anthropic"]),
  endpoint: z.string().min(1),
  enabled: z.boolean(),
  /** Ollama only: context window per request. Old settings; profiles have their own now. */
  contextLength: z.number().int().positive().optional(),
  /** openai-compatible, anthropic: the environment variable holding the key. */
  apiKeyEnv: z.string().optional(),
  /** anthropic: cache the system prompt between requests. Absent = on. */
  promptCaching: z.boolean().optional(),
});
export type Provider = z.infer<typeof ProviderSchema>;

const CapabilitySchema = z.object({ value: z.enum(["yes", "no", "unknown"]), source: z.enum(["server", "test", "you"]).optional() });

export const ModelInfoSchema = z.object({
  capabilities: z.object(Object.fromEntries(CAPABILITIES.map((k) => [k, CapabilitySchema.optional()])) as Record<CapabilityName, z.ZodOptional<typeof CapabilitySchema>>).default({}),
  contextMax: z.number().int().positive().optional(),
  contextLoaded: z.number().int().positive().optional(),
  detail: z.string().optional(),
});

/**
 * A model from a provider plus the settings to run it with. Settings left out use the
 * "Model behavior" defaults.
 */
export const ProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1),
  providerId: z.string().min(1),
  model: z.string().min(1),
  info: ModelInfoSchema.prefault({}),
  /** Reasoning models: think before answering, or not ("default" sends no switch). */
  reasoning: z.enum(["default", "on", "off"]).default("default"),
  /** Vision models: when to send a screenshot of the page (only used when the model is known to have vision). */
  screenshots: z.enum(["off", "on-request", "always"]).default("off"),
  /** Context window per request (sent to Ollama; other servers set it when loading the model). */
  contextLength: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoningMaxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  json: JsonStrategy.optional(),
  requireReason: z.boolean().optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const SettingsSchema = z.object({
  providers: z.array(ProviderSchema),
  /**
   * The built-in providers these settings have been offered. One added to the app later is added
   * to older settings once; one the user removed stays removed. Older files had the first six.
   */
  offeredProviders: z.array(z.string()).default(["ollama", "lmstudio", "llamacpp", "vllm", "openai", "openrouter"]),
  /** The models the run pickers offer, in this order. */
  profiles: z.array(ProfileSchema).default([]),
  lastProfileId: z.string().optional(),
  /**
   * Where the pickers start. `decider`: the run picker in the chat (a profile id, or "human" for
   * the person in the browser). `helpers`: the other places a model works for you, such as writing
   * steps from text. Absent = the last one picked.
   */
  defaultProfiles: z.object({ decider: z.string().optional(), helpers: z.string().optional() }).default({}),
  /** Before profiles: the last model run. Only read to make the first profile. */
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
  { id: "strata", name: "Strata", kind: "openai-compatible", endpoint: "http://127.0.0.1:8080/v1", enabled: false },
  { id: "openai", name: "OpenAI", kind: "openai-compatible", endpoint: "https://api.openai.com/v1", enabled: false, apiKeyEnv: "OPENAI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", kind: "openai-compatible", endpoint: "https://openrouter.ai/api/v1", enabled: false, apiKeyEnv: "OPENROUTER_API_KEY" },
  { id: "anthropic", name: "Anthropic (Claude)", kind: "anthropic", endpoint: ANTHROPIC_ENDPOINT, enabled: false, apiKeyEnv: "ANTHROPIC_API_KEY" },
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
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as { profiles?: unknown };
      const parsed = SettingsSchema.safeParse(raw);
      if (parsed.success) {
        const offered = offerNewProviders(parsed.data);
        // Settings from before profiles: the last model run becomes the first profile.
        const s = Array.isArray(raw.profiles) ? offered : migrateToProfiles(offered);
        if (s !== parsed.data) writeFileSync(this.file, JSON.stringify(s, null, 2) + "\n");
        return s;
      }
    }
    return SettingsSchema.parse({ providers: DEFAULT_PROVIDERS, offeredProviders: DEFAULT_PROVIDERS.map((p) => p.id) });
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
    const profileIds = new Set<string>();
    for (const p of s.profiles) {
      if (profileIds.has(p.id)) throw new Error(`two model profiles have the id "${p.id}"`);
      profileIds.add(p.id);
    }
    // A default whose profile was removed goes back to "the last one picked".
    const { decider, helpers } = s.defaultProfiles;
    s.defaultProfiles = {
      ...(decider && (decider === "human" || profileIds.has(decider)) ? { decider } : {}),
      ...(helpers && profileIds.has(helpers) ? { helpers } : {}),
    };
    for (const [id, key] of Object.entries(apiKeys)) {
      const p = s.providers.find((x) => x.id === id);
      if (!p || p.kind === "ollama") continue;
      p.apiKeyEnv ??= `EXPLORER_KEY_${id.toUpperCase().replace(/-/g, "_")}`;
      writeEnvValue(this.secretsFile, p.apiKeyEnv, key);
      if (key) process.env[p.apiKeyEnv] = key;
      else delete process.env[p.apiKeyEnv];
    }
    this.settings = s;
    writeFileSync(this.file, JSON.stringify(s, null, 2) + "\n");
    return this.public();
  }

  setLastProfile(id: string) {
    this.settings = { ...this.settings, lastProfileId: id };
    writeFileSync(this.file, JSON.stringify(this.settings, null, 2) + "\n");
  }

  /** Adds a profile for a provider's model (named after the model) and saves it. */
  addProfile(providerId: string, model: string, info: Profile["info"]): { settings: PublicSettings; profileId: string } {
    const current = this.settings;
    if (!current.providers.some((p) => p.id === providerId)) throw new Error(`unknown provider "${providerId}"`);
    const name = uniqueName(profileName(model), current.profiles);
    const profile = prefill(ProfileSchema.parse({ id: newProfileId(name, current.profiles.map((p) => p.id)), name, providerId, model, info }), undefined, info);
    const settings = this.save({ ...current, profiles: [...current.profiles, profile] });
    return { settings, profileId: profile.id };
  }
}

/** Built-in providers added to the app since these settings were saved, off until turned on. */
function offerNewProviders(s: Settings): Settings {
  const unseen = DEFAULT_PROVIDERS.filter((d) => !s.offeredProviders.includes(d.id));
  if (unseen.length === 0) return s;
  return {
    ...s,
    providers: [...s.providers, ...unseen.filter((d) => !s.providers.some((p) => p.id === d.id))],
    offeredProviders: [...s.offeredProviders, ...unseen.map((d) => d.id)],
  };
}

function uniqueName(name: string, profiles: Profile[]): string {
  let n = name;
  for (let i = 2; profiles.some((p) => p.name === n); i++) n = `${name} (${i})`;
  return n;
}

/** Settings from before profiles: one profile for the last model run, so the pickers aren't empty. */
export function migrateToProfiles(s: Settings): Settings {
  const last = s.lastModel;
  const provider = last && s.providers.find((p) => p.id === last.providerId);
  if (!last || !provider) return { ...s, profiles: [] };
  const name = profileName(last.model);
  const profile = ProfileSchema.parse({
    id: newProfileId(name, []),
    name,
    providerId: provider.id,
    model: last.model,
    ...(provider.kind === "ollama" && provider.contextLength ? { contextLength: provider.contextLength } : {}),
  });
  return { ...s, profiles: [profile], lastProfileId: profile.id };
}

// ---------- discovering models ----------

export interface ProviderModels {
  providerId: string;
  ok: boolean;
  /**
   * `loaded`: whether the server has it in memory (absent when the server can't tell).
   * `tested`: its capabilities are cached, so making a profile needn't load it.
   */
  models: { id: string; detail?: string; loaded?: boolean; tested?: boolean }[];
  error?: string;
}

/**
 * How long a model list may take. A server on this computer answers at once or isn't running; a
 * hosted API can take seconds on a cold connection (seen: Anthropic's past 4 s, then 0.2 s).
 */
export function listTimeout(p: Provider): number {
  let host: string;
  try {
    host = new URL(p.endpoint).hostname;
  } catch {
    return 4000;
  }
  return isLoopback(host) ? 4000 : 10000;
}

/** `apiKey` overrides the stored key (testing a key before saving it). */
export async function listModels(p: Provider, timeoutMs = listTimeout(p), apiKey?: string): Promise<ProviderModels> {
  const base = p.endpoint.replace(/\/+$/, "");
  try {
    if (p.kind === "ollama") {
      const res = await fetch(`${base.replace(/\/(v1|api)$/, "")}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { models?: { name: string; details?: { parameter_size?: string } }[] };
      const running = await ollamaRunning(base.replace(/\/(v1|api)$/, ""));
      return {
        providerId: p.id,
        ok: true,
        models: (data.models ?? [])
          .map((m) => ({ id: m.name, detail: m.details?.parameter_size, ...(running ? { loaded: running.has(m.name) } : {}) }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      };
    }
    if (p.kind === "anthropic") return await anthropicModels(p, timeoutMs, apiKey);
    const headers: Record<string, string> = {};
    const key = apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined);
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 || res.status === 403) throw new Error(key ? "the API key was refused" : "needs an API key");
    if (res.status === 404) throw new Error(`no API at ${base}/models (is this the server's API address?)`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: { id: string; status?: { value?: string } }[] };
    // Strata and llama.cpp's router say per model whether it is in memory ("unloaded" loads on use).
    let models: ProviderModels["models"] = (data.data ?? []).map((m) => {
      const state = m.status?.value;
      const loaded = state === "loaded" ? true : state === "unloaded" ? false : undefined;
      return { id: m.id, ...(loaded ? { detail: "loaded" } : {}), ...(loaded !== undefined ? { loaded } : {}) };
    });

    // LM Studio also has its own REST API saying which models are loaded and which are embeddings.
    const info = await lmStudioModels(base, headers);
    if (info) {
      models = models
        .filter((m) => info.get(m.id)?.type !== "embeddings")
        .map((m) => {
          const state = info.get(m.id)?.state;
          const loaded = state === "loaded" ? true : state === "not-loaded" ? false : undefined;
          return { id: m.id, ...(loaded ? { detail: "loaded" } : {}), ...(loaded !== undefined ? { loaded } : {}) };
        });
    } else {
      models = models.filter((m) => !/(^|[-_/])embed/i.test(m.id));
    }
    models.sort((a, b) => Number(!!b.detail) - Number(!!a.detail) || a.id.localeCompare(b.id));
    return { providerId: p.id, ok: true, models };
  } catch (e) {
    return { providerId: p.id, ok: false, models: [], error: networkError(e) };
  }
}

/** Anthropic's Models API, newest first; retired models left out. */
async function anthropicModels(p: Provider, timeoutMs: number, apiKey?: string): Promise<ProviderModels> {
  const client = anthropicClient({ endpoint: p.endpoint, apiKey: apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined) || undefined, timeoutMs, maxRetries: 0 });
  try {
    const models: ProviderModels["models"] = [];
    for await (const m of client.models.list({ limit: 100 })) {
      if (m.lifecycle === "retired") continue;
      models.push({ id: m.id, detail: m.lifecycle === "deprecated" ? `${m.display_name} · deprecated` : m.display_name });
    }
    return { providerId: p.id, ok: true, models };
  } catch (e) {
    return { providerId: p.id, ok: false, models: [], error: anthropicErrorText(e) };
  }
}

/** Ollama's /api/ps: the models in memory (undefined when it doesn't say). */
async function ollamaRunning(root: string): Promise<Set<string> | undefined> {
  try {
    const res = await fetch(`${root}/api/ps`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { models?: { name?: string }[] };
    return Array.isArray(data.models) ? new Set(data.models.map((m) => m.name ?? "")) : undefined;
  } catch {
    return undefined;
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

/** Strata says so in its /health (no key needed). */
async function isStrata(origin: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok && ((await res.json()) as { service?: string }).service === "strata";
  } catch {
    return false;
  }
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
  const known = lmStudio ? "LM Studio" : (await isStrata(u.origin)) ? "Strata" : undefined;
  const fallbackName = `${known ?? "API"}${local && known ? "" : ` (${u.host})`}`;

  let id = existing?.id;
  if (!id) {
    const base = `link-${u.host.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
    id = base;
    for (let i = 2; current.providers.some((p) => p.id === id); i++) id = `${base}-${i}`;
  }
  const provider: Provider = existing
    ? { ...existing, enabled: true, ...(name?.trim() ? { name: name.trim() } : {}) }
    : { id, name: name?.trim() || fallbackName, kind: "openai-compatible", endpoint: norm.endpoint, enabled: true };

  let check = await listModels(provider, Math.max(6000, listTimeout(provider)), apiKey);
  // A link to some other path on the right server: try the usual OpenAI-compatible base too.
  const usual = `${u.origin}/v1`;
  if (!check.ok && !existing && norm.endpoint !== usual) {
    const retry = await listModels({ ...provider, endpoint: usual }, Math.max(6000, listTimeout(provider)), apiKey);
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

/** Run with a profile, or (tests) with the scripted fake model and a decisions file. */
export type ModelChoice = { profileId: string } | { providerId: "scripted"; model: string };

/** What a run actually used: the profile with its defaults filled in. Kept with the run. */
export interface ResolvedProfile {
  profileId: string;
  name: string;
  provider: string;
  model: string;
  reasoning?: "on" | "off";
  maxTokens: number;
  temperature: number;
  json: Settings["json"];
  contextLength?: number;
  requireReason: boolean;
  /** Vision models: when the model gets a screenshot of the page. Absent: never. */
  screenshots?: "on-request" | "always";
}

export function findProfile(settings: Settings, id: string): Profile {
  const p = settings.profiles.find((x) => x.id === id);
  if (!p) throw new UnknownProfile(`there is no model profile "${id}" in the settings (was it removed?)`);
  return p;
}

export class UnknownProfile extends Error {}

/** A profile's settings with the "Model behavior" defaults filled in. */
export function resolveProfile(profile: Profile, settings: Settings): ResolvedProfile {
  const provider = settings.providers.find((x) => x.id === profile.providerId);
  // Only a model known to reason gets the switch (some servers reject it; the setting is hidden otherwise).
  const canReason = profile.info.capabilities.reasoning?.value === "yes";
  const reasoning = profile.reasoning !== "default" && canReason ? profile.reasoning : undefined;
  const maxTokens = profile.maxTokens ?? settings.maxTokens;
  // Screenshots only for a model known to see (the setting is hidden otherwise).
  const canSee = profile.info.capabilities.vision?.value === "yes";
  const screenshots = canSee && profile.screenshots !== "off" ? profile.screenshots : undefined;
  return {
    profileId: profile.id,
    name: profile.name,
    provider: provider?.name ?? profile.providerId,
    model: profile.model,
    ...(reasoning ? { reasoning } : {}),
    maxTokens: reasoning === "on" ? Math.max(maxTokens, profile.reasoningMaxTokens ?? settings.reasoningMaxTokens) : maxTokens,
    temperature: profile.temperature ?? settings.temperature,
    json: profile.json ?? settings.json,
    ...(provider?.kind === "ollama" ? { contextLength: profile.contextLength ?? provider.contextLength ?? OLLAMA_DEFAULT_CONTEXT } : {}),
    requireReason: profile.requireReason ?? settings.requireReason,
    ...(screenshots ? { screenshots } : {}),
  };
}

export interface BuiltModel {
  model: DecisionModel;
  /** Absent for the scripted model. */
  resolved?: ResolvedProfile;
}

export function modelFor(
  choice: ModelChoice,
  settings: Settings,
  onWarning: (m: string) => void,
  /** Per-use changes, e.g. a larger output budget for writing steps. */
  override: (sel: ModelSelection) => ModelSelection = (sel) => sel,
): BuiltModel {
  // Test hook: the scripted fake model, e.g. { providerId: "scripted", model: "path/to/decisions.json" }.
  if ("providerId" in choice) return { model: new ScriptedModel(choice.model) };
  const profile = findProfile(settings, choice.profileId);
  if (profile.providerId === "scripted") return { model: withId(new ScriptedModel(profile.model), profile.name), resolved: resolveProfile(profile, settings) };
  const p = settings.providers.find((x) => x.id === profile.providerId);
  if (!p) throw new UnknownProfile(`the model profile "${profile.name}" uses a provider that was removed`);
  if (!p.enabled) throw new UnknownProfile(`the model profile "${profile.name}" uses ${p.name}, which is turned off in the settings`);
  const r = resolveProfile(profile, settings);
  const sel = override({
    provider: p.kind,
    endpoint: p.endpoint,
    model: profile.model,
    json: r.json,
    temperature: r.temperature,
    maxTokens: r.maxTokens,
    contextLength: r.contextLength,
    apiKeyEnv: p.apiKeyEnv,
    reasoning: r.reasoning,
    promptCaching: p.promptCaching,
  });
  const config = ConfigSchema.parse({});
  const m = createModel(sel, config, { onWarning });
  // Runs are named after the profile the user picked.
  return { model: withId(m, profile.name, r.requireReason), resolved: r };
}

function withId(m: DecisionModel, id: string, requireReason?: boolean): DecisionModel {
  Object.defineProperty(m, "id", { value: id });
  if (requireReason !== undefined) Object.defineProperty(m, "requireReason", { value: requireReason });
  return m;
}
