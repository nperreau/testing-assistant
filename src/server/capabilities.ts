/**
 * What a model can do. Only what the server reports, or what a live test shows: never guessed
 * from the model's name. Anything else stays "unknown" for the user to set.
 */
import { DecisionSchema } from "../agent/actions.schema.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModel, ConfigSchema } from "../config.ts";
import { LlmDecisionModel } from "../llm/decide.ts";
import { anthropicClient } from "../llm/backends/anthropic.ts";
import { probeMessages } from "../llm/probe.ts";
import { ModelError } from "../llm/types.ts";
import type { Capabilities, Capability, ModelInfo } from "./profiles.ts";
import { networkError, type Provider } from "./settings.ts";

const yesNo = (b: boolean): Capability => ({ value: b ? "yes" : "no", source: "server" });

/** Asks the provider about one model. Never throws: what can't be found stays unknown. */
export async function describeModel(p: Provider, model: string, timeoutMs = 5000): Promise<ModelInfo> {
  if (p.kind === "anthropic") return describeAnthropic(p, model, timeoutMs);
  const base = p.endpoint.replace(/\/+$/, "");
  const key = p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined;
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  const get = async (url: string, init: RequestInit = {}) => {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), ...init });
      return res.ok ? ((await res.json()) as unknown) : undefined;
    } catch {
      return undefined;
    }
  };

  if (p.kind === "ollama") {
    const show = (await get(`${base.replace(/\/(v1|api)$/, "")}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    })) as OllamaShow | undefined;
    return show ? fromOllama(show) : { capabilities: {} };
  }

  const info: ModelInfo = { capabilities: {} };
  // LM Studio's own API says vision ("vlm") and tool use per model, and its context lengths.
  const origin = new URL(base).origin;
  const lm = (await get(`${origin}/api/v0/models/${model.split("/").map(encodeURIComponent).join("/")}`)) as LmStudioModel | undefined;
  if (lm && lm.id === model) return fromLmStudio(lm);

  // Other servers may describe the model in their /models list (OpenRouter, vLLM).
  const list = (await get(`${base}/models`)) as { data?: OpenAiModel[] } | undefined;
  const entry = list?.data?.find((m) => m.id === model);
  if (entry) Object.assign(info, fromOpenAiList(entry));

  // llama.cpp serves one model and describes it at /props.
  const props = (await get(`${origin}/props`)) as LlamaCppProps | undefined;
  if (props?.default_generation_settings) {
    const n = props.default_generation_settings.n_ctx;
    if (n) info.contextLoaded = n;
    if (typeof props.modalities?.vision === "boolean") info.capabilities.vision = yesNo(props.modalities.vision);
  }
  return info;
}

/** Anthropic's Models API describes each model: context, vision, thinking, structured outputs. */
async function describeAnthropic(p: Provider, model: string, timeoutMs: number): Promise<ModelInfo> {
  const key = p.apiKeyEnv ? process.env[p.apiKeyEnv] || undefined : undefined;
  try {
    const m = await anthropicClient({ endpoint: p.endpoint, apiKey: key, timeoutMs, maxRetries: 0 }).models.retrieve(model);
    return fromAnthropic(m);
  } catch {
    return { capabilities: {} };
  }
}

interface AnthropicModel {
  display_name?: string;
  max_input_tokens?: number | null;
  capabilities?: {
    image_input?: { supported?: boolean };
    thinking?: { supported?: boolean };
    structured_outputs?: { supported?: boolean };
  } | null;
}

export function fromAnthropic(m: AnthropicModel): ModelInfo {
  const capabilities: Capabilities = {};
  const c = m.capabilities;
  if (typeof c?.image_input?.supported === "boolean") capabilities.vision = yesNo(c.image_input.supported);
  if (typeof c?.thinking?.supported === "boolean") capabilities.reasoning = yesNo(c.thinking.supported);
  if (typeof c?.structured_outputs?.supported === "boolean") capabilities.structured = yesNo(c.structured_outputs.supported);
  return {
    capabilities,
    ...(m.max_input_tokens ? { contextMax: m.max_input_tokens } : {}),
    ...(m.display_name ? { detail: m.display_name } : {}),
  };
}

interface OllamaShow {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  details?: { parameter_size?: string; quantization_level?: string };
}

export function fromOllama(show: OllamaShow): ModelInfo {
  const capabilities: Capabilities = {};
  // Older Ollama versions don't list capabilities: then nothing is known.
  if (Array.isArray(show.capabilities)) {
    const has = (c: string) => show.capabilities!.includes(c);
    capabilities.vision = yesNo(has("vision"));
    capabilities.reasoning = yesNo(has("thinking"));
    capabilities.tools = yesNo(has("tools"));
  }
  const ctxKey = Object.keys(show.model_info ?? {}).find((k) => k.endsWith(".context_length"));
  const ctx = ctxKey ? Number(show.model_info![ctxKey]) : undefined;
  const detail = [show.details?.parameter_size, show.details?.quantization_level].filter(Boolean).join(" · ");
  return { capabilities, ...(ctx ? { contextMax: ctx } : {}), ...(detail ? { detail } : {}) };
}

interface LmStudioModel {
  id: string;
  type?: string;
  quantization?: string;
  max_context_length?: number;
  loaded_context_length?: number;
  capabilities?: string[];
}

export function fromLmStudio(m: LmStudioModel): ModelInfo {
  const capabilities: Capabilities = {};
  if (m.type === "vlm" || m.type === "llm") capabilities.vision = yesNo(m.type === "vlm");
  if (Array.isArray(m.capabilities)) capabilities.tools = yesNo(m.capabilities.includes("tool_use"));
  return {
    capabilities,
    ...(m.max_context_length ? { contextMax: m.max_context_length } : {}),
    ...(m.loaded_context_length ? { contextLoaded: m.loaded_context_length } : {}),
    ...(m.quantization ? { detail: m.quantization } : {}),
  };
}

interface OpenAiModel {
  id: string;
  context_length?: number;
  max_model_len?: number;
  architecture?: { input_modalities?: string[] };
  supported_parameters?: string[];
}

export function fromOpenAiList(m: OpenAiModel): ModelInfo {
  const capabilities: Capabilities = {};
  const inputs = m.architecture?.input_modalities;
  if (Array.isArray(inputs)) capabilities.vision = yesNo(inputs.includes("image"));
  const params = m.supported_parameters;
  if (Array.isArray(params)) {
    capabilities.reasoning = yesNo(params.includes("reasoning") || params.includes("include_reasoning"));
    capabilities.tools = yesNo(params.includes("tools"));
    capabilities.structured = yesNo(params.includes("structured_outputs"));
  }
  const ctx = m.context_length ?? m.max_model_len;
  return { capabilities, ...(ctx ? { contextMax: ctx } : {}) };
}

interface LlamaCppProps {
  default_generation_settings?: { n_ctx?: number };
  modalities?: { vision?: boolean };
}

// ---------- the live test ----------

export interface TestResult {
  capabilities: Capabilities;
  /** What the test saw, in a sentence. */
  summary: string;
  latencyMs: number;
}

/**
 * One real request (the "fill the login form" probe) with reasoning on and a JSON schema in the
 * request. Shows whether the model reasons, and whether the server accepts a JSON schema (not
 * whether it enforces it: a good model answers validly either way). Costs one request's tokens.
 */
export async function testModel(p: Provider, model: string, signal?: AbortSignal): Promise<TestResult> {
  const warnings: string[] = [];
  const m = createModel(
    {
      provider: p.kind,
      endpoint: p.endpoint,
      model,
      apiKeyEnv: p.apiKeyEnv,
      promptCaching: p.promptCaching,
      json: "native-schema",
      reasoning: "on",
      maxTokens: 4096,
      temperature: 0,
      contextLength: p.kind === "ollama" ? 8192 : undefined,
    },
    ConfigSchema.parse({}),
    { onWarning: (w) => warnings.push(w) },
  );
  if (!(m instanceof LlmDecisionModel)) throw new Error("this model can't be tested");
  const started = Date.now();
  const test = (v: boolean): Capability => ({ value: v ? "yes" : "no", source: "test" });
  let attempts;
  let usage;
  let rejected: string | undefined;
  try {
    const res = await m.decideWith(probeMessages("v1"), DecisionSchema, undefined, signal);
    ({ attempts, usage } = res);
  } catch (e) {
    if (!(e instanceof ModelError)) throw new Error(networkError(e));
    ({ attempts, usage } = e);
    if (e.message.startsWith("request rejected")) rejected = e.message;
  }
  const reasoned = attempts.some((a) => a.reasoning) || (usage?.reasoningTokens ?? 0) > 0;
  const refused = warnings.some((w) => /reasoning/.test(w)) ? " (the server refused the reasoning switch)" : "";
  return {
    capabilities: { reasoning: test(reasoned), structured: test(!rejected) },
    latencyMs: Date.now() - started,
    summary:
      `${reasoned ? "It reasoned before answering" : "It answered without reasoning"}${refused}; ` +
      (rejected ? `the server refused a JSON schema (${rejected}).` : "the server accepted a JSON schema."),
  };
}

// ---------- what a model can do, cached ----------

/**
 * What live tests found, per model, in `.explorer/capabilities.json`: testing may need the model
 * loaded, so it is done once per model (the refresh button does it again).
 */
export class CapabilityCache {
  private readonly file: string;
  private entries: Record<string, { capabilities: Capabilities; testedAt: string }>;

  constructor(dir: string) {
    this.file = join(dir, "capabilities.json");
    try {
      this.entries = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
    } catch {
      this.entries = {};
    }
  }

  /** The same model on the same server, whatever the provider is called. */
  private key(p: Provider, model: string) {
    return `${p.kind} ${p.endpoint.replace(/\/+$/, "")} ${model}`;
  }

  get(p: Provider, model: string): Capabilities | undefined {
    return this.entries[this.key(p, model)]?.capabilities;
  }

  set(p: Provider, model: string, capabilities: Capabilities) {
    this.entries[this.key(p, model)] = { capabilities, testedAt: new Date().toISOString() };
    writeFileSync(this.file, JSON.stringify(this.entries, null, 2) + "\n");
  }
}

export interface CheckResult {
  info: ModelInfo;
  /** The live test's findings came from the cache. */
  cached: boolean;
  /** Why the live test didn't work (the server's own description is still in `info`). */
  error?: string;
}

/**
 * Everything known about a model: its server's description, plus the live test's findings, from
 * the cache unless `refresh` (or never tested). The server's word wins where both say something.
 */
export async function checkModel(p: Provider, model: string, cache: CapabilityCache, opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<CheckResult> {
  const info = await describeModel(p, model);
  let tested = opts.refresh ? undefined : cache.get(p, model);
  const cached = !!tested;
  let error: string | undefined;
  if (!tested) {
    try {
      tested = (await testModel(p, model, opts.signal)).capabilities;
      cache.set(p, model, tested);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      error = (e as Error).message;
    }
  }
  for (const [k, c] of Object.entries(tested ?? {}) as [keyof Capabilities, Capability][]) {
    if (!info.capabilities[k] || info.capabilities[k]!.value === "unknown") info.capabilities[k] = c;
  }
  return { info, cached, ...(error ? { error } : {}) };
}
