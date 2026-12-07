/**
 * What a model can do. Only what the server reports, or what a live test shows: never guessed
 * from the model's name. Anything else stays "unknown" for the user to set.
 */
import { DecisionSchema } from "../agent/actions.schema.ts";
import { createModel, ConfigSchema } from "../config.ts";
import { LlmDecisionModel } from "../llm/decide.ts";
import { probeMessages } from "../llm/probe.ts";
import { ModelError } from "../llm/types.ts";
import type { Capabilities, Capability, ModelInfo } from "./profiles.ts";
import { networkError, type Provider } from "./settings.ts";

const yesNo = (b: boolean): Capability => ({ value: b ? "yes" : "no", source: "server" });

/** Asks the provider about one model. Never throws: what can't be found stays unknown. */
export async function describeModel(p: Provider, model: string, timeoutMs = 5000): Promise<ModelInfo> {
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
 * One real request (the "fill the login form" probe) with reasoning on and the JSON schema
 * enforced by the server. Shows whether the model reasons and whether the server enforces the
 * schema. Costs one request's tokens.
 */
export async function testModel(p: Provider, model: string, signal?: AbortSignal): Promise<TestResult> {
  const warnings: string[] = [];
  const m = createModel(
    {
      provider: p.kind === "ollama" ? "ollama" : "openai-compatible",
      endpoint: p.endpoint,
      model,
      apiKeyEnv: p.apiKeyEnv,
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
  const capabilities: Capabilities = {};
  const test = (v: boolean): Capability => ({ value: v ? "yes" : "no", source: "test" });
  try {
    const res = await m.decideWith(probeMessages("v1"), DecisionSchema, undefined, signal);
    const reasoned = res.attempts.some((a) => a.reasoning) || (res.usage?.reasoningTokens ?? 0) > 0;
    // An enforced schema gives a valid answer the first time.
    const enforced = res.attempts.length === 1;
    capabilities.reasoning = test(reasoned);
    capabilities.structured = test(enforced);
    const refused = warnings.some((w) => /reasoning/.test(w)) ? " (the server refused the reasoning switch)" : "";
    return {
      capabilities,
      latencyMs: Date.now() - started,
      summary:
        `${reasoned ? "It reasoned before answering" : "It answered without reasoning"}${refused}, ` +
        (enforced ? "and the server kept the answer to the JSON schema." : "and needed a retry to follow the JSON schema, so the server doesn't enforce it."),
    };
  } catch (e) {
    if (!(e instanceof ModelError)) throw new Error(networkError(e));
    const reasoned = e.attempts.some((a) => a.reasoning) || (e.usage?.reasoningTokens ?? 0) > 0;
    capabilities.reasoning = test(reasoned);
    const rejected = e.message.startsWith("request rejected");
    capabilities.structured = test(false);
    return {
      capabilities,
      latencyMs: Date.now() - started,
      summary: rejected
        ? `The server refused a JSON schema (${e.message}). ${reasoned ? "It reasoned." : ""}`.trim()
        : `${reasoned ? "It reasoned, but its" : "Its"} answer didn't follow the JSON schema, so the server doesn't enforce it.`,
    };
  }
}
