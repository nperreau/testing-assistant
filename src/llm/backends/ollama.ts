/**
 * Ollama's native API (`/api/chat`).
 *
 * Why not Ollama's OpenAI-compatible endpoint: it silently truncates prompts to the server's
 * default context (2048 tokens here) and ignores per-request context settings. A page snapshot
 * easily exceeds that, and the model then decides on half a page without any error. The native
 * API takes `options.num_ctx` per request.
 */
import type { ChatMessage, Reasoning } from "../types.ts";
import { HttpError, ProviderError, refusesReasoning, type ChatBackend, type ChatReply, type ResponseFormat } from "./openai-compatible.ts";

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
  /** Ollama's `think` switch (absent = the model's default). */
  reasoning?: Reasoning;
  onWarning?: (message: string) => void;
}

export class OllamaBackend implements ChatBackend {
  private warnedFull = false;
  /** Set once Ollama refused `think` (e.g. "does not support thinking"); later requests go without it. */
  private reasoningRefused = false;

  constructor(readonly opts: OllamaOptions) {}

  get url(): string {
    return `${this.opts.endpoint.replace(/\/+$/, "").replace(/\/(v1|api)$/, "")}/api/chat`;
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat): Promise<ChatReply> {
    const think = this.opts.reasoning && !this.reasoningRefused ? this.opts.reasoning === "on" : undefined;
    try {
      return await this.send(messages, responseFormat, think);
    } catch (e) {
      if (think === undefined || !(e instanceof HttpError) || !refusesReasoning(e)) throw e;
      this.reasoningRefused = true;
      this.opts.onWarning?.(`${this.opts.model} can't switch reasoning ${this.opts.reasoning} (${errorText(e.body)}); running with the model's default instead`);
      return this.send(messages, responseFormat, undefined);
    }
  }

  private async send(messages: ChatMessage[], responseFormat: ResponseFormat | undefined, think: boolean | undefined): Promise<ChatReply> {
    const options: Record<string, unknown> = {
      num_ctx: this.opts.contextLength,
      num_predict: this.opts.maxTokens,
      ...this.opts.extraOptions,
    };
    if (this.opts.temperature !== null) options.temperature = this.opts.temperature;
    const body: Record<string, unknown> = { model: this.opts.model, messages, stream: false, options };
    if (think !== undefined) body.think = think;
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

    let data: { message?: { content?: string; thinking?: string }; prompt_eval_count?: number; eval_count?: number; done_reason?: string };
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
    // prompt_eval_count includes the tokens Ollama took from its prompt cache.
    const reported = data.prompt_eval_count !== undefined || data.eval_count !== undefined;
    return {
      content: data.message?.content ?? "",
      reasoning: data.message?.thinking || undefined,
      truncated: data.done_reason === "length",
      usage: reported ? { promptTokens: data.prompt_eval_count, completionTokens: data.eval_count } : undefined,
    };
  }
}

/** Ollama errors come as {"error": "..."}. */
function errorText(body: string): string {
  try {
    return String((JSON.parse(body) as { error?: unknown }).error ?? body).slice(0, 160);
  } catch {
    return body.slice(0, 160);
  }
}
