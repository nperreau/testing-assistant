/**
 * DecisionModel on top of a chat backend: picks how valid JSON is obtained (the JSON strategy),
 * validates every reply against the schema, and retries with the validation error as feedback.
 *
 * Strategies:
 *   native-schema  the server enforces the JSON Schema (response_format: json_schema)
 *   json-mode      the server guarantees JSON, not the schema (response_format: json_object)
 *   prompt-only    nothing from the server; the JSON is extracted from the text
 *   auto           start with native-schema; step down when the server rejects the option
 */
import { z, type ZodType } from "zod";
import type { Decision } from "../agent/actions.schema.ts";
import { HttpError, type ChatBackend, type ResponseFormat } from "./backends/openai-compatible.ts";
import { extractJson, JsonExtractError } from "./json.ts";
import {
  addUsage,
  hasImages,
  ModelError,
  withoutImages,
  type ChatMessage,
  type DecisionAttempt,
  type DecisionModel,
  type DecisionProgress,
  type DecisionRequest,
  type DecisionResult,
  type Reasoning,
  type TokenUsage,
} from "./types.ts";

export const JsonStrategy = z.enum(["auto", "native-schema", "json-mode", "prompt-only"]);
export type JsonStrategy = z.infer<typeof JsonStrategy>;
type ConcreteStrategy = Exclude<JsonStrategy, "auto">;

const STEP_DOWN: Record<ConcreteStrategy, ConcreteStrategy | undefined> = {
  "native-schema": "json-mode",
  "json-mode": "prompt-only",
  "prompt-only": undefined,
};

export interface LlmModelOptions {
  strategy: JsonStrategy;
  /** Extra attempts after an invalid reply (default 2). */
  maxRetries?: number;
  requireReason?: boolean;
  /** The reasoning switch sent to the server, to notice when a server ignores "off". */
  reasoning?: Reasoning;
  onWarning?: (message: string) => void;
}

const schemaCache = new WeakMap<ZodType, object>();

export function jsonSchemaFor(schema: ZodType): object {
  let s = schemaCache.get(schema);
  if (!s) {
    const { $schema: _, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
    s = rest;
    schemaCache.set(schema, s);
  }
  return s;
}

function responseFormat(strategy: ConcreteStrategy, schema: ZodType, name: string): ResponseFormat | undefined {
  switch (strategy) {
    case "native-schema":
      return { type: "json_schema", json_schema: { name, schema: jsonSchemaFor(schema), strict: false } };
    case "json-mode":
      return { type: "json_object" };
    case "prompt-only":
      return undefined;
  }
}

/** Reasoning written inline as <think>…</think> (servers that don't separate it). */
function inlineReasoning(content: string): string | undefined {
  const m = /<think>([\s\S]*?)(<\/think>|$)/i.exec(content);
  return m?.[1]?.trim() || undefined;
}

function describeInvalid(parsed: ReturnType<ZodType["safeParse"]>): string {
  return parsed.success ? "" : z.prettifyError(parsed.error).replace(/\n+/g, "; ");
}

export class LlmDecisionModel implements DecisionModel {
  private strategy: ConcreteStrategy;
  private readonly auto: boolean;
  private readonly maxRetries: number;
  readonly requireReason?: boolean;

  constructor(
    readonly id: string,
    private readonly backend: ChatBackend,
    private readonly opts: LlmModelOptions,
  ) {
    this.auto = opts.strategy === "auto";
    this.strategy = opts.strategy === "auto" ? "native-schema" : opts.strategy;
    this.maxRetries = opts.maxRetries ?? 2;
    this.requireReason = opts.requireReason;
  }

  private warnedTruncation = false;
  /** Set once the server refused a request for its pictures; later requests go without them. */
  private refusedImages = false;
  private warnedCutOff = false;
  private warnedIgnoredOff = false;

  /** Replies that stop at the output limit usually hold no JSON yet; reasoning shares that limit. */
  private checkCutOff(truncated?: boolean) {
    if (this.warnedCutOff || !truncated) return;
    this.warnedCutOff = true;
    const r = this.opts.reasoning;
    this.opts.onWarning?.(
      "a reply was cut off at the output token limit before the model finished. " +
        (r === "off"
          ? "Raise “Max answer tokens” in Settings → Model behavior."
          : r === "on"
            ? "Reasoning counts against that limit: raise “… with reasoning on” in Settings → Model behavior, or turn reasoning off."
            : "If the model reasons, that counts against the limit: raise “Max answer tokens” in Settings → Model behavior, or turn reasoning off."),
    );
  }

  private checkIgnoredOff(reasoning: string | undefined, usage: TokenUsage | undefined) {
    if (this.warnedIgnoredOff || this.opts.reasoning !== "off") return;
    if (!reasoning && !(usage?.reasoningTokens && usage.reasoningTokens > 0)) return;
    this.warnedIgnoredOff = true;
    this.opts.onWarning?.("reasoning is set to off, but this server or model ignored the switch and reasoned anyway");
  }

  /**
   * Servers like Ollama silently cut prompts longer than their context window. If the server
   * counted far fewer tokens than we sent, say so once.
   */
  private checkTruncation(messages: ChatMessage[], counted?: number) {
    if (this.warnedTruncation || !counted) return;
    const estimate = messages.reduce((n, m) => n + m.content.length, 0) / 4;
    if (counted < estimate * 0.75) {
      this.warnedTruncation = true;
      this.opts.onWarning?.(
        `the prompt looks truncated by the server: sent ~${Math.round(estimate)} tokens, it counted ${counted}. ` +
          "Raise the server's context length (Ollama: set OLLAMA_CONTEXT_LENGTH, e.g. 16384, and restart it).",
      );
    }
  }

  /** The server refused pictures (the model can't see, whatever it was said to do): don't send any more. */
  get imagesRefused(): boolean {
    return this.refusedImages;
  }

  /** The strategy currently in use (after any `auto` step-downs). */
  get currentStrategy(): ConcreteStrategy {
    return this.strategy;
  }

  async isLoaded(signal?: AbortSignal): Promise<boolean | undefined> {
    return this.backend.loaded?.(signal).catch(() => undefined);
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    return this.decideWith(req.messages, req.schema, req.onProgress, req.signal);
  }

  async decideWith(
    messages: ChatMessage[],
    schema: ZodType<Decision>,
    onProgress?: (p: DecisionProgress) => void,
    signal?: AbortSignal,
  ): Promise<DecisionResult> {
    const { value, ...rest } = await this.askJson(
      messages,
      schema,
      { name: "next_action", what: "action", retryHint: "for the next action" },
      onProgress,
      signal,
    );
    return { decision: value, ...rest };
  }

  /**
   * One JSON reply matching `schema`, with the same strategy fallbacks and retries as decisions.
   * `what` names the object in retry feedback and errors ("action", "list of steps").
   */
  async askJson<T>(
    initial: ChatMessage[],
    schema: ZodType<T>,
    labels: { name: string; what: string; retryHint?: string },
    /** With it, replies are streamed and reported as they arrive. */
    onProgress?: (p: DecisionProgress) => void,
    /** Cancels the request, even mid-reply; the call then throws an AbortError. */
    signal?: AbortSignal,
  ): Promise<{ value: T; attempts: DecisionAttempt[]; latencyMs: number; usage?: TokenUsage }> {
    const started = Date.now();
    const attempts: DecisionAttempt[] = [];
    let messages = this.refusedImages ? withoutImages(initial) : initial;
    // Stays undefined while the server reports nothing: "unknown", not zero.
    let usage: TokenUsage | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; ) {
      let reply;
      try {
        const progress: DecisionProgress = { attempt, reasoning: "", answer: "", tokens: 0 };
        reply = await this.backend.chat(
          messages,
          responseFormat(this.strategy, schema, labels.name),
          onProgress &&
            ((d) => {
              progress.reasoning += d.reasoning ?? "";
              progress.answer += d.content ?? "";
              progress.tokens++;
              onProgress({ ...progress });
            }),
          signal,
        );
      } catch (e) {
        // A server or model that can't take pictures (a text model, llama.cpp without its
        // projector): go on without them rather than fail every step. Checked before the format
        // step-down, whose test the same error text ("image format …") could match.
        const aboutImages = e instanceof HttpError && /image|vision|multimodal|modalit|mmproj/i.test(e.body);
        if (e instanceof HttpError && (e.status === 400 || e.status === 422) && aboutImages && hasImages(messages)) {
          this.refusedImages = true;
          this.opts.onWarning?.(
            `the server refused the screenshot (${e.message.slice(0, 160)}): this model or server can't take images. ` +
              "Going on without screenshots; set “Send screenshots” to off in this profile, or mark it as not having vision.",
          );
          messages = withoutImages(messages);
          continue; // same attempt, without the pictures
        }
        const next = STEP_DOWN[this.strategy];
        // Step down only when the server objects to the JSON format option, not to e.g. a prompt
        // that is too long for its context (LM Studio answers that with a 400 too).
        const aboutFormat = e instanceof HttpError && /response_format|json_schema|json schema|schema|grammar|structured|format/i.test(e.body);
        if (this.auto && e instanceof HttpError && (e.status === 400 || e.status === 422) && aboutFormat && next) {
          this.opts.onWarning?.(`the server rejected ${this.strategy} (${e.message.slice(0, 120)}); switching to ${next}`);
          this.strategy = next;
          continue; // same attempt, weaker strategy
        }
        if (e instanceof HttpError) throw new ModelError(`request rejected: ${e.message}`, attempts, usage);
        throw e;
      }
      this.checkTruncation(messages, reply.usage?.promptTokens);
      this.checkCutOff(reply.truncated);
      usage = addUsage(usage, reply.usage);
      const reasoning = reply.reasoning?.trim() || inlineReasoning(reply.content);
      this.checkIgnoredOff(reasoning, reply.usage);
      const withReasoning = reasoning ? { reasoning } : {};

      let error: string;
      try {
        const value = extractJson(reply.content);
        const parsed = schema.safeParse(value);
        if (parsed.success) {
          attempts.push({ raw: reply.content, ...withReasoning });
          return { value: parsed.data, attempts, latencyMs: Date.now() - started, usage };
        }
        error = describeInvalid(parsed);
      } catch (e) {
        if (!(e instanceof JsonExtractError)) throw e;
        error = e.message;
      }

      attempts.push({ raw: reply.content, error, ...withReasoning });
      attempt++;
      messages = [
        ...messages,
        { role: "assistant", content: reply.content },
        {
          role: "user",
          content: `That reply was not a valid ${labels.what}: ${error}\nReply with exactly one JSON object${labels.retryHint ? ` ${labels.retryHint}` : ""}.`,
        },
      ];
    }

    throw new ModelError(`no valid ${labels.what} after ${attempts.length} attempts: ${attempts.at(-1)?.error}`, attempts, usage);
  }
}
