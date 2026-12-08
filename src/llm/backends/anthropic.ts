/**
 * Anthropic's Messages API (Claude), through the official SDK.
 *
 * Differences from the OpenAI-compatible transport that the rest of the code doesn't see:
 *   - system messages go in the top-level `system` field;
 *   - a JSON schema is sent as `output_config.format` (made strict by the SDK's helper);
 *     "json-mode" has no equivalent and sends nothing, like "prompt-only";
 *   - no temperature: current Claude models reject sampling parameters;
 *   - reasoning is `thinking`: on = adaptive with summaries shown, off = disabled (refused by models
 *     whose thinking can't be turned off: dropped once with a warning, like on other servers);
 *   - a safety refusal (`stop_reason: "refusal"`) fails the step at once instead of being retried;
 *   - prompt caching (on unless turned off): a cache breakpoint on the system prompt;
 *   - pictures (screenshots for vision models) are base64 image blocks before the message's text.
 *
 * Credentials: the key given, else whatever the SDK finds itself (ANTHROPIC_API_KEY, or the
 * profile `ant auth login` stored).
 */
import Anthropic from "@anthropic-ai/sdk";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";
import { ModelError, type ChatMessage, type Reasoning } from "../types.ts";
import { HttpError, ProviderError, refusesReasoning, requestSignal, timeoutText, type ChatBackend, type ChatReply, type OnDelta, type ResponseFormat } from "./openai-compatible.ts";

export const ANTHROPIC_ENDPOINT = "https://api.anthropic.com";

export interface AnthropicOptions {
  /** API root (default https://api.anthropic.com; a trailing /v1 is tolerated). */
  endpoint?: string;
  model: string;
  /** Absent: the SDK's own lookup (ANTHROPIC_API_KEY, or an `ant auth login` profile). */
  apiKey?: string;
  maxTokens: number;
  timeoutMs: number;
  /** Retries of rate-limited or overloaded requests, done by the SDK (default 2). */
  maxRetries?: number;
  /** Turn thinking on or off (absent = the model's default). */
  reasoning?: Reasoning;
  /**
   * Cache the system prompt between requests (default true). Every request is the same system
   * prompt plus a new page snapshot, so the breakpoint goes on the system prompt: the part that
   * repeats. Prompts shorter than the model's minimum (512 to 4096 tokens) are just not cached.
   */
  promptCaching?: boolean;
  /** Extra fields merged into the request body. */
  extraBody?: Record<string, unknown>;
  onWarning?: (message: string) => void;
}

/** The SDK's base URL for an endpoint: it adds /v1/... itself. */
export function anthropicBaseUrl(endpoint?: string): string {
  return (endpoint?.trim() || ANTHROPIC_ENDPOINT).replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function anthropicClient(opts: { endpoint?: string; apiKey?: string; timeoutMs?: number; maxRetries?: number }): Anthropic {
  return new Anthropic({
    baseURL: anthropicBaseUrl(opts.endpoint),
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
  });
}

/** The reason an SDK call failed, as a short sentence (for model lists and checks). */
export function anthropicErrorText(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return "the API key was refused";
  if (e instanceof Anthropic.CredentialsError) return "needs an API key (or sign in with: ant auth login)";
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "no answer (timeout)";
  if (e instanceof Anthropic.APIConnectionError) {
    const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
    return `can't connect (${cause?.code ?? cause?.message ?? e.message})`;
  }
  if (e instanceof Anthropic.APIError) return `HTTP ${e.status ?? "?"}: ${e.apiMessage ?? e.message}`;
  return (e as Error)?.message ?? String(e);
}

/** A message in the Messages API's format: pictures as base64 image blocks, before the text they go with. */
export function anthropicMessage(m: ChatMessage): Anthropic.MessageParam {
  const role = m.role as "user" | "assistant";
  if (!m.images?.length) return { role, content: m.content };
  return {
    role,
    content: [
      ...m.images.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType, data: i.data } })),
      { type: "text" as const, text: m.content },
    ],
  };
}

export class AnthropicBackend implements ChatBackend {
  private readonly client: Anthropic;
  /** Set once the model refused the thinking switch; later requests go without it. */
  private reasoningRefused = false;

  constructor(readonly opts: AnthropicOptions) {
    this.client = anthropicClient({ endpoint: opts.endpoint, apiKey: opts.apiKey, timeoutMs: opts.timeoutMs, maxRetries: opts.maxRetries ?? 2 });
  }

  async chat(messages: ChatMessage[], responseFormat?: ResponseFormat, onDelta?: OnDelta, signal?: AbortSignal): Promise<ChatReply> {
    const thinking = this.opts.reasoning && !this.reasoningRefused ? this.opts.reasoning : undefined;
    try {
      return await this.send(messages, responseFormat, thinking, onDelta, signal);
    } catch (e) {
      if (thinking && e instanceof HttpError && refusesReasoning(e)) {
        this.reasoningRefused = true;
        this.opts.onWarning?.(
          `${this.opts.model} doesn't accept the reasoning switch (thinking ${thinking}: ${e.body.slice(0, 160)}); running with the model's default instead`,
        );
        return this.chat(messages, responseFormat, onDelta, signal);
      }
      throw e;
    }
  }

  private params(messages: ChatMessage[], responseFormat: ResponseFormat | undefined, reasoning: Reasoning | undefined): Anthropic.MessageCreateParamsNonStreaming {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.opts.model,
      max_tokens: this.opts.maxTokens,
      messages: messages.filter((m) => m.role !== "system").map(anthropicMessage),
    };
    if (system) {
      params.system = this.opts.promptCaching === false ? system : [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
    }
    if (reasoning === "on") params.thinking = { type: "adaptive", display: "summarized" };
    else if (reasoning === "off") params.thinking = { type: "disabled" };
    if (responseFormat?.type === "json_schema") {
      // The SDK's transform makes the schema strict (additionalProperties: false, oneOf → anyOf,
      // supported keywords only). Not its jsonSchemaOutputFormat helper: that one only takes a
      // root `type: "object"`, and the action schema is a union of objects.
      const schema = transformJSONSchema(responseFormat.json_schema.schema as never) as Record<string, unknown>;
      params.output_config = { format: { type: "json_schema", schema } };
    }
    return { ...params, ...this.opts.extraBody } as Anthropic.MessageCreateParamsNonStreaming;
  }

  private async send(
    messages: ChatMessage[],
    responseFormat: ResponseFormat | undefined,
    reasoning: Reasoning | undefined,
    onDelta: OnDelta | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ChatReply> {
    const params = this.params(messages, responseFormat, reasoning);
    // The whole call, retries and streaming included, gets timeoutMs; the SDK's own timeout is per try.
    const limited = requestSignal(this.opts.timeoutMs, signal);
    let message: Anthropic.Message;
    try {
      if (onDelta) {
        const stream = this.client.messages.stream(params, { signal: limited });
        for await (const event of stream) {
          if (event.type !== "content_block_delta") continue;
          if (event.delta.type === "text_delta" && event.delta.text) onDelta({ content: event.delta.text });
          else if (event.delta.type === "thinking_delta" && event.delta.thinking) onDelta({ reasoning: event.delta.thinking });
        }
        message = await stream.finalMessage();
      } else {
        message = await this.client.messages.create(params, { signal: limited });
      }
    } catch (e) {
      throw this.failure(e, limited, signal);
    }

    if (message.stop_reason === "refusal") {
      const d = message.stop_details;
      throw new ModelError(
        `${this.opts.model} declined to answer (a safety refusal${d?.category ? `, category ${d.category}` : ""}${d?.explanation ? `: ${d.explanation}` : ""})`,
      );
    }
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const thought = message.content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : [])).join("\n");
    const u = message.usage;
    return {
      content: text,
      reasoning: thought.trim() || undefined,
      truncated: message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded",
      usage: {
        // Cached tokens are part of the prompt the model read.
        promptTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        completionTokens: u.output_tokens,
        ...(u.output_tokens_details ? { reasoningTokens: u.output_tokens_details.thinking_tokens } : {}),
      },
    };
  }

  /** SDK errors in the explorer's terms: ProviderError stops the run, HttpError may be about an option. */
  private failure(e: unknown, limited: AbortSignal, signal: AbortSignal | undefined): Error {
    if (signal?.aborted) return e instanceof Anthropic.APIUserAbortError ? new DOMException("The request was cancelled", "AbortError") : (e as Error);
    const timedOut = limited.aborted || e instanceof Anthropic.APIConnectionTimeoutError;
    if (timedOut) return new ProviderError(`${this.opts.model} at ${anthropicBaseUrl(this.opts.endpoint)} ${timeoutText(this.opts.timeoutMs, this.opts.timeoutMs)}`);
    const where = anthropicBaseUrl(this.opts.endpoint);
    if (e instanceof Anthropic.CredentialsError) {
      return new ProviderError(`no Anthropic credentials: add an API key in Settings → AI providers, set ANTHROPIC_API_KEY, or sign in with: ant auth login`);
    }
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return new ProviderError(`${where} refused the credentials (HTTP ${e.status}: ${e.apiMessage ?? e.message}). Check the API key.`);
    }
    if (e instanceof Anthropic.NotFoundError) {
      return new ProviderError(`${where} has no model "${this.opts.model}" (${e.apiMessage ?? e.message})`);
    }
    if (e instanceof Anthropic.RateLimitError) {
      return new ProviderError(`${where} kept refusing for the rate limit (HTTP 429: ${e.apiMessage ?? e.message}). Wait a moment and try again.`);
    }
    if (e instanceof Anthropic.APIConnectionError) return new ProviderError(`cannot reach ${where} (${anthropicErrorText(e)})`);
    if (e instanceof Anthropic.APIError && typeof e.status === "number") {
      if (e.status >= 500) return new ProviderError(`${where} failed: HTTP ${e.status}: ${e.apiMessage ?? e.message}`);
      return new HttpError(e.status, e.error ? JSON.stringify(e.error) : e.message);
    }
    return e as Error;
  }
}
