/**
 * Transport for any server speaking OpenAI's `/v1/chat/completions`:
 * Ollama, LM Studio, llama.cpp server, vLLM, Strata, and hosted APIs (OpenAI, OpenRouter, Groq, …).
 *
 * Only transport: no JSON strategy, no validation (see ../decide.ts).
 */
import type { ChatMessage, Reasoning, TokenUsage } from "../types.ts";
import { localLoaded } from "../loaded.ts";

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
  /** Added to `timeoutMs` when the model has to load first (or may be loading), ms. Default DEFAULT_LOAD_TIMEOUT_MS. */
  loadTimeoutMs?: number;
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

/** A piece of a reply as it arrives, when streaming. */
export interface ChatDelta {
  reasoning?: string;
  content?: string;
}
export type OnDelta = (d: ChatDelta) => void;

/** What the decision layer needs from any transport. */
export interface ChatBackend {
  /**
   * With `onDelta`, the reply is streamed and each piece reported as it arrives (when the server
   * can stream); the returned reply is the same either way. `signal` cancels the request, even
   * mid-reply: the call then throws an AbortError (not a ProviderError).
   */
  chat(messages: ChatMessage[], responseFormat?: ResponseFormat, onDelta?: OnDelta, signal?: AbortSignal): Promise<ChatReply>;
  /** Whether the model is in the server's memory (false: the next call loads it first). Undefined when the server can't tell. */
  loaded?(signal?: AbortSignal): Promise<boolean | undefined>;
}

/** How long a model may take to load on top of the request's own limit: big local models can take minutes. */
export const DEFAULT_LOAD_TIMEOUT_MS = 600_000;

/** "did not answer within …", saying how much of the limit was for loading the model. */
export function timeoutText(timeoutMs: number, limitMs: number): string {
  const loading = limitMs - timeoutMs;
  return loading > 0
    ? `did not answer within ${limitMs / 1000} s (${loading / 1000} s to load the model, then ${timeoutMs / 1000} s to answer; ` +
        `raise loadTimeoutMs if the model is just slow to load, timeoutMs if it is slow to answer)`
    : `did not answer within ${timeoutMs / 1000} s (raise timeoutMs if the model is just slow)`;
}

/** The request's own time limit, plus the caller's cancel signal if any. */
export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * A message in OpenAI's format: text only as a plain string, with pictures as a list of parts
 * (`image_url` with a data URL), which every vision server speaking this API reads.
 */
export function openAiMessage(m: ChatMessage): Record<string, unknown> {
  if (!m.images?.length) return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: [
      ...m.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
      { type: "text", text: m.content },
    ],
  };
}

/** The caller cancelled (not a timeout, not the server). */
export function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted && (e as Error)?.name !== "TimeoutError";
}

export class OpenAICompatibleBackend implements ChatBackend {
  /** Set once the server refused the reasoning switch; later requests go without it. */
  private reasoningRefused = false;
  /** Set once the server refused to stream; later replies come whole. */
  private streamingRefused = false;
  /** Set once the server couldn't say whether the model is loaded (not LM Studio, Ollama or Strata). */
  private cantTellLoaded = false;

  constructor(readonly opts: OpenAICompatibleOptions) {}

  get url(): string {
    return `${this.opts.endpoint.replace(/\/+$/, "")}/chat/completions`;
  }

  async loaded(signal?: AbortSignal): Promise<boolean | undefined> {
    if (this.cantTellLoaded) return undefined;
    let r: boolean | undefined;
    try {
      r = await localLoaded(this.opts.endpoint, this.opts.model, signal);
    } catch {
      return undefined; // no answer in time (busy loading?): ask again next call
    }
    // A server that said it can't tell won't later: stop asking before every call.
    if (r === undefined) this.cantTellLoaded = true;
    return r;
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat, onDelta?: OnDelta, signal?: AbortSignal): Promise<ChatReply> {
    const switchFields = this.opts.reasoning && !this.reasoningRefused ? openAiReasoningFields(this.opts.endpoint, this.opts.reasoning) : undefined;
    const stream = onDelta && !this.streamingRefused ? onDelta : undefined;
    try {
      return await this.send(messages, responseFormat, switchFields, stream, signal);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (switchFields && refusesReasoning(e)) {
        this.reasoningRefused = true;
        this.opts.onWarning?.(
          `${this.opts.model} doesn't accept the reasoning switch (${e.body.slice(0, 160)}); running with the model's default instead`,
        );
        return this.chat(messages, responseFormat, onDelta, signal);
      }
      if (stream && (e.status === 400 || e.status === 422) && /stream/i.test(e.body)) {
        this.streamingRefused = true;
        this.opts.onWarning?.(`${this.opts.endpoint} doesn't stream replies; each answer will show once it is complete`);
        return this.chat(messages, responseFormat, onDelta, signal);
      }
      throw e;
    }
  }

  private timeoutError(limitMs: number): ProviderError {
    return new ProviderError(`${this.opts.model} at ${this.opts.endpoint} ${timeoutText(this.opts.timeoutMs, limitMs)}`);
  }

  /**
   * The request's time limit: longer when the model isn't in memory (it loads first), or when a
   * local server is too busy to say (busy loading it?). Hosted APIs and servers that can't tell
   * get the plain limit.
   */
  private async limitMs(signal?: AbortSignal): Promise<number> {
    const loaded = await this.loaded(signal);
    const mayLoad = loaded === false || (loaded === undefined && !this.cantTellLoaded);
    return this.opts.timeoutMs + (mayLoad ? (this.opts.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS) : 0);
  }

  private async send(
    messages: ChatMessage[],
    responseFormat: ResponseFormat | undefined,
    switchFields: Record<string, unknown> | undefined,
    onDelta: OnDelta | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ChatReply> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: messages.map(openAiMessage),
      max_tokens: this.opts.maxTokens,
      stream: !!onDelta,
      // Without this, streamed replies carry no token counts.
      ...(onDelta ? { stream_options: { include_usage: true } } : {}),
      ...switchFields,
      ...this.opts.extraBody,
    };
    if (this.opts.temperature !== null) body.temperature = this.opts.temperature;
    if (responseFormat) body.response_format = responseFormat;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;

    const limit = await this.limitMs(signal);
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: requestSignal(limit, signal),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      if (isAbort(e, signal)) throw e;
      if (err.name === "TimeoutError") throw this.timeoutError(limit);
      throw new ProviderError(
        `cannot reach ${this.opts.endpoint} (${err.cause?.code ?? err.message}). Is the server running?`,
      );
    }

    // A server that ignores `stream` answers with plain JSON, handled below.
    if (onDelta && res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return this.readStream(res, onDelta, limit);
    }

    const text = await res.text().catch((e: Error) => {
      throw e.name === "TimeoutError" ? this.timeoutError(limit) : e;
    });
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
    return reply(
      choice?.message?.content ?? "",
      choice?.message?.reasoning_content || choice?.message?.reasoning || "",
      choice?.finish_reason,
      data.usage,
    );
  }

  /** Server-sent events: `data: {chunk}` lines, then `data: [DONE]`. Token counts come in the last chunk. */
  private async readStream(res: Response, onDelta: OnDelta, limit: number): Promise<ChatReply> {
    let content = "";
    let reasoning = "";
    let finish: string | null | undefined;
    let usage: OpenAiUsage | undefined;
    try {
      for await (const line of lines(res)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") break;
        let chunk: {
          choices?: { delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null }; finish_reason?: string | null }[];
          usage?: OpenAiUsage | null;
          error?: { message?: string } | string;
        };
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue; // a keep-alive or a line we don't know
        }
        if (chunk.error) {
          const message = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? JSON.stringify(chunk.error));
          throw new ProviderError(`${this.opts.endpoint} failed while answering: ${message.slice(0, 300)}`);
        }
        const choice = chunk.choices?.[0];
        const r = choice?.delta?.reasoning_content || choice?.delta?.reasoning || "";
        const c = choice?.delta?.content || "";
        reasoning += r;
        content += c;
        if (r || c) onDelta({ ...(r ? { reasoning: r } : {}), ...(c ? { content: c } : {}) });
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) usage = chunk.usage;
      }
    } catch (e) {
      if ((e as Error).name === "TimeoutError") throw this.timeoutError(limit);
      throw e;
    }
    return reply(content, reasoning, finish, usage);
  }
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

function reply(content: string, reasoning: string, finish: string | null | undefined, u: OpenAiUsage | undefined): ChatReply {
  return {
    content,
    reasoning: reasoning || undefined,
    truncated: finish === "length",
    usage:
      u && (u.prompt_tokens !== undefined || u.completion_tokens !== undefined)
        ? { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens, reasoningTokens: u.completion_tokens_details?.reasoning_tokens }
        : undefined,
  };
}

/** A response body, line by line, as it arrives (SSE and NDJSON). */
export async function* lines(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) yield buffer;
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
