/**
 * Transport for any server speaking OpenAI's `/v1/chat/completions`:
 * Ollama, LM Studio, llama.cpp server, vLLM, and hosted APIs (OpenAI, OpenRouter, Groq, …).
 *
 * Only transport: no JSON strategy, no validation (see ../decide.ts).
 */
import type { ChatMessage, Reasoning, TokenUsage } from "../types.ts";

export interface OpenAICompatibleOptions {
  /** Base URL including `/v1`, e.g. http://localhost:11434/v1 */
  endpoint: string;
  /** Model id on that server, e.g. qwen2.5:7b */
  model: string;
  apiKey?: string;
  /** `null` = don't send a temperature (some hosted reasoning models reject it). */
  temperature: number | null;
  maxTokens: number;
  timeoutMs: number;
  /** Extra fields merged into the request body (server-specific options). */
  extraBody?: Record<string, unknown>;
  /** Turn reasoning on or off (absent = leave it to the model). */
  reasoning?: Reasoning;
  onWarning?: (message: string) => void;
}

export type ResponseFormat =
  | { type: "json_schema"; json_schema: { name: string; schema: object; strict: boolean } }
  | { type: "json_object" };

export interface ChatReply {
  content: string;
  usage?: TokenUsage;
  /** Reasoning text the server returned apart from the answer. */
  reasoning?: string;
  /** The reply stopped at the output token limit. */
  truncated?: boolean;
}

/** The server rejected the request (4xx other than auth / not found). May mean "unsupported option". */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

/** The provider can't be used at all (unreachable, auth, unknown model, timeout). Stops the run. */
export class ProviderError extends Error {}

/** What the decision layer needs from any transport. */
export interface ChatBackend {
  chat(messages: ChatMessage[], responseFormat?: ResponseFormat): Promise<ChatReply>;
}

export class OpenAICompatibleBackend implements ChatBackend {
  /** Set once the server refused the reasoning switch; later requests go without it. */
  private reasoningRefused = false;

  constructor(readonly opts: OpenAICompatibleOptions) {}

  get url(): string {
    return `${this.opts.endpoint.replace(/\/+$/, "")}/chat/completions`;
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat): Promise<ChatReply> {
    const switchFields = this.opts.reasoning && !this.reasoningRefused ? openAiReasoningFields(this.opts.endpoint, this.opts.reasoning) : undefined;
    try {
      return await this.send(messages, responseFormat, switchFields);
    } catch (e) {
      if (!switchFields || !(e instanceof HttpError) || !refusesReasoning(e)) throw e;
      this.reasoningRefused = true;
      this.opts.onWarning?.(
        `${this.opts.model} doesn't accept the reasoning switch (${e.body.slice(0, 160)}); running with the model's default instead`,
      );
      return this.send(messages, responseFormat, undefined);
    }
  }

  private async send(messages: ChatMessage[], responseFormat: ResponseFormat | undefined, switchFields: Record<string, unknown> | undefined): Promise<ChatReply> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages,
      max_tokens: this.opts.maxTokens,
      stream: false,
      ...switchFields,
      ...this.opts.extraBody,
    };
    if (this.opts.temperature !== null) body.temperature = this.opts.temperature;
    if (responseFormat) body.response_format = responseFormat;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;

    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      if (err.name === "TimeoutError") {
        throw new ProviderError(
          `${this.opts.model} at ${this.opts.endpoint} did not answer within ${this.opts.timeoutMs / 1000} s ` +
            `(raise timeoutMs if the model is just slow)`,
        );
      }
      throw new ProviderError(
        `cannot reach ${this.opts.endpoint} (${err.cause?.code ?? err.message}). Is the server running?`,
      );
    }

    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError(`${this.opts.endpoint} refused the credentials (HTTP ${res.status}). Check the API key.`);
    }
    if (res.status === 404) {
      throw new ProviderError(
        `${this.url} answered 404: the endpoint or the model "${this.opts.model}" doesn't exist there. ${text.slice(0, 200)}`,
      );
    }
    if (res.status >= 500) throw new ProviderError(`${this.opts.endpoint} failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    if (!res.ok) throw new HttpError(res.status, text);

    let data: {
      choices?: { message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null }; finish_reason?: string | null }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError(`${this.url} returned something that isn't JSON: ${text.slice(0, 200)}`);
    }
    const choice = data.choices?.[0];
    const u = data.usage;
    return {
      content: choice?.message?.content ?? "",
      reasoning: choice?.message?.reasoning_content || choice?.message?.reasoning || undefined,
      truncated: choice?.finish_reason === "length",
      usage:
        u && (u.prompt_tokens !== undefined || u.completion_tokens !== undefined)
          ? { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens, reasoningTokens: u.completion_tokens_details?.reasoning_tokens }
          : undefined,
    };
  }
}

/**
 * The reasoning switch for an OpenAI-compatible server. There is no standard field, so:
 *   OpenRouter  `reasoning: { enabled }`
 *   OpenAI      `reasoning_effort` ("none" turns it off on models that allow it)
 *   others      `reasoning_effort` (LM Studio honours it) and `chat_template_kwargs.enable_thinking`
 *               (llama.cpp, vLLM, SGLang with Qwen-style templates; LM Studio ignores it)
 */
export function openAiReasoningFields(endpoint: string, reasoning: Reasoning): Record<string, unknown> {
  const on = reasoning === "on";
  let host = "";
  try {
    host = new URL(endpoint).hostname;
  } catch {
    // keep the generic fields
  }
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return { reasoning: { enabled: on } };
  const effort = { reasoning_effort: on ? "medium" : "none" };
  if (host === "api.openai.com") return effort;
  return { ...effort, chat_template_kwargs: { enable_thinking: on } };
}

/** A 400 about the reasoning switch itself (unknown field, value, or a model that can't reason). */
export function refusesReasoning(e: HttpError): boolean {
  return (e.status === 400 || e.status === 422) && /think|reasoning|chat_template/i.test(e.body);
}
