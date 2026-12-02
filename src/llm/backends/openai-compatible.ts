/**
 * Transport for any server speaking OpenAI's `/v1/chat/completions`:
 * Ollama, LM Studio, llama.cpp server, vLLM, and hosted APIs (OpenAI, OpenRouter, Groq, …).
 *
 * Only transport: no JSON strategy, no validation (see ../decide.ts).
 */
import type { ChatMessage } from "../types.ts";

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
}

export type ResponseFormat =
  | { type: "json_schema"; json_schema: { name: string; schema: object; strict: boolean } }
  | { type: "json_object" };

export interface ChatReply {
  content: string;
  usage?: { promptTokens?: number; completionTokens?: number };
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
  constructor(readonly opts: OpenAICompatibleOptions) {}

  get url(): string {
    return `${this.opts.endpoint.replace(/\/+$/, "")}/chat/completions`;
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat): Promise<ChatReply> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages,
      max_tokens: this.opts.maxTokens,
      stream: false,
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
      choices?: { message?: { content?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError(`${this.url} returned something that isn't JSON: ${text.slice(0, 200)}`);
    }
    const content = data.choices?.[0]?.message?.content ?? "";
    return {
      content,
      usage: data.usage
        ? { promptTokens: data.usage.prompt_tokens, completionTokens: data.usage.completion_tokens }
        : undefined,
    };
  }
}
