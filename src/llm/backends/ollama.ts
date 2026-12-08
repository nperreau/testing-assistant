/**
 * Ollama's native API (`/api/chat`).
 *
 * Why not Ollama's OpenAI-compatible endpoint: it silently truncates prompts to the server's
 * default context (2048 tokens here) and ignores per-request context settings. A page snapshot
 * easily exceeds that, and the model then decides on half a page without any error. The native
 * API takes `options.num_ctx` per request.
 */
import type { ChatMessage, Reasoning } from "../types.ts";
import { ollamaLoaded } from "../loaded.ts";
import { DEFAULT_LOAD_TIMEOUT_MS, HttpError, isAbort, lines, ProviderError, refusesReasoning, requestSignal, timeoutText, type ChatBackend, type ChatReply, type OnDelta, type ResponseFormat } from "./openai-compatible.ts";

interface OllamaChunk {
  message?: { content?: string; thinking?: string };
  prompt_eval_count?: number;
  eval_count?: number;
  done_reason?: string;
  error?: string;
}

export interface OllamaOptions {
  /** Server root, e.g. http://localhost:11434 (a trailing /v1 or /api is tolerated). */
  endpoint: string;
  model: string;
  /** null = don't send one. */
  temperature: number | null;
  maxTokens: number;
  timeoutMs: number;
  /** Added to `timeoutMs` when the model has to load first (or may be loading), ms. Default DEFAULT_LOAD_TIMEOUT_MS. */
  loadTimeoutMs?: number;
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
    return `${this.root}/api/chat`;
  }

  private get root(): string {
    return this.opts.endpoint.replace(/\/+$/, "").replace(/\/(v1|api)$/, "");
  }

  loaded(signal?: AbortSignal): Promise<boolean | undefined> {
    return ollamaLoaded(this.root, this.opts.model, signal);
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat, onDelta?: OnDelta, signal?: AbortSignal): Promise<ChatReply> {
    const think = this.opts.reasoning && !this.reasoningRefused ? this.opts.reasoning === "on" : undefined;
    try {
      return await this.send(messages, responseFormat, think, onDelta, signal);
    } catch (e) {
      if (think === undefined || !(e instanceof HttpError) || !refusesReasoning(e)) throw e;
      this.reasoningRefused = true;
      this.opts.onWarning?.(`${this.opts.model} can't switch reasoning ${this.opts.reasoning} (${errorText(e.body)}); running with the model's default instead`);
      return this.send(messages, responseFormat, undefined, onDelta, signal);
    }
  }

  private timeoutError(limitMs: number): ProviderError {
    return new ProviderError(`${this.opts.model} ${timeoutText(this.opts.timeoutMs, limitMs)}`);
  }

  /** The request's time limit: longer unless Ollama says the model is already in memory. */
  private async limitMs(signal?: AbortSignal): Promise<number> {
    const loaded = await this.loaded(signal).catch(() => undefined); // no answer in time: busy loading?
    return this.opts.timeoutMs + (loaded === true ? 0 : (this.opts.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS));
  }

  private async send(
    messages: ChatMessage[],
    responseFormat: ResponseFormat | undefined,
    think: boolean | undefined,
    onDelta: OnDelta | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ChatReply> {
    const options: Record<string, unknown> = {
      num_ctx: this.opts.contextLength,
      num_predict: this.opts.maxTokens,
      ...this.opts.extraOptions,
    };
    if (this.opts.temperature !== null) options.temperature = this.opts.temperature;
    // Ollama's own API takes pictures as a list of plain base64 strings on the message.
    const sent = messages.map((m) => ({ role: m.role, content: m.content, ...(m.images?.length ? { images: m.images.map((i) => i.data) } : {}) }));
    const body: Record<string, unknown> = { model: this.opts.model, messages: sent, stream: !!onDelta, options };
    if (think !== undefined) body.think = think;
    if (responseFormat?.type === "json_schema") body.format = responseFormat.json_schema.schema;
    else if (responseFormat?.type === "json_object") body.format = "json";

    const limit = await this.limitMs(signal);
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: requestSignal(limit, signal),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      if (isAbort(e, signal)) throw e;
      if (err.name === "TimeoutError") throw this.timeoutError(limit);
      throw new ProviderError(`cannot reach Ollama at ${this.opts.endpoint} (${err.cause?.code ?? err.message}). Is it running?`);
    }
    if (onDelta && res.ok) return this.done(await this.readStream(res, onDelta, limit));
    const text = await res.text().catch((e: Error) => {
      throw e.name === "TimeoutError" ? this.timeoutError(limit) : e;
    });
    if (res.status === 404) {
      throw new ProviderError(`Ollama has no model "${this.opts.model}" (${text.slice(0, 200)}). Pull it with: ollama pull ${this.opts.model}`);
    }
    if (res.status >= 500) throw new ProviderError(`Ollama failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    if (!res.ok) throw new HttpError(res.status, text);

    let data: OllamaChunk;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError(`${this.url} returned something that isn't JSON: ${text.slice(0, 200)}`);
    }
    return this.done(data);
  }

  /** NDJSON: one object per token, then a last one with done: true and the counts. Merged into one. */
  private async readStream(res: Response, onDelta: OnDelta, limit: number): Promise<OllamaChunk> {
    let content = "";
    let thinking = "";
    let last: OllamaChunk = {};
    try {
      for await (const line of lines(res)) {
        if (!line.trim()) continue;
        let chunk: OllamaChunk;
        try {
          chunk = JSON.parse(line);
        } catch {
          continue;
        }
        if (chunk.error) throw new ProviderError(`Ollama failed while answering: ${chunk.error.slice(0, 300)}`);
        const r = chunk.message?.thinking ?? "";
        const c = chunk.message?.content ?? "";
        thinking += r;
        content += c;
        if (r || c) onDelta({ ...(r ? { reasoning: r } : {}), ...(c ? { content: c } : {}) });
        last = chunk;
      }
    } catch (e) {
      if ((e as Error).name === "TimeoutError") throw this.timeoutError(limit);
      throw e;
    }
    return { ...last, message: { content, thinking } };
  }

  private done(data: OllamaChunk): ChatReply {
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
