/**
 * Ollama's native API (`/api/chat`).
 *
 * Why not Ollama's OpenAI-compatible endpoint: it silently truncates prompts to the server's
 * default context (2048 tokens here) and ignores per-request context settings. A page snapshot
 * easily exceeds that, and the model then decides on half a page without any error. The native
 * API takes `options.num_ctx` per request.
 */
import type { ChatMessage } from "../types.ts";
import { HttpError, ProviderError, type ChatBackend, type ChatReply, type ResponseFormat } from "./openai-compatible.ts";

export interface OllamaOptions {
  /** Server root, e.g. http://localhost:11434 (a trailing /v1 or /api is tolerated). */
  endpoint: string;
  model: string;
  /** null = don't send one. */
  temperature: number | null;
  maxTokens: number;
  timeoutMs: number;
  /** Context window per request (num_ctx). */
  contextLength: number;
  extraOptions?: Record<string, unknown>;
  onWarning?: (message: string) => void;
}

export class OllamaBackend implements ChatBackend {
  private warnedFull = false;

  constructor(readonly opts: OllamaOptions) {}

  get url(): string {
    return `${this.opts.endpoint.replace(/\/+$/, "").replace(/\/(v1|api)$/, "")}/api/chat`;
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat): Promise<ChatReply> {
    const options: Record<string, unknown> = {
      num_ctx: this.opts.contextLength,
      num_predict: this.opts.maxTokens,
      ...this.opts.extraOptions,
    };
    if (this.opts.temperature !== null) options.temperature = this.opts.temperature;
    const body: Record<string, unknown> = { model: this.opts.model, messages, stream: false, options };
    if (responseFormat?.type === "json_schema") body.format = responseFormat.json_schema.schema;
    else if (responseFormat?.type === "json_object") body.format = "json";

    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      if (err.name === "TimeoutError") {
        throw new ProviderError(`${this.opts.model} did not answer within ${this.opts.timeoutMs / 1000} s (raise timeoutMs if the model is just slow)`);
      }
      throw new ProviderError(`cannot reach Ollama at ${this.opts.endpoint} (${err.cause?.code ?? err.message}). Is it running?`);
    }
    const text = await res.text();
    if (res.status === 404) {
      throw new ProviderError(`Ollama has no model "${this.opts.model}" (${text.slice(0, 200)}). Pull it with: ollama pull ${this.opts.model}`);
    }
    if (res.status >= 500) throw new ProviderError(`Ollama failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    if (!res.ok) throw new HttpError(res.status, text);

    let data: { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError(`${this.url} returned something that isn't JSON: ${text.slice(0, 200)}`);
    }
    // Ollama also cuts prompts at num_ctx without an error; a count at the limit means it did.
    if (!this.warnedFull && (data.prompt_eval_count ?? 0) >= this.opts.contextLength - 32) {
      this.warnedFull = true;
      this.opts.onWarning?.(
        `the prompt filled the whole context (${data.prompt_eval_count} of ${this.opts.contextLength} tokens) and was probably cut. ` +
          "Raise contextLength (--context-length) or lower maxSnapshotTokens.",
      );
    }
    return {
      content: data.message?.content ?? "",
      usage: { promptTokens: data.prompt_eval_count, completionTokens: data.eval_count },
    };
  }
}
