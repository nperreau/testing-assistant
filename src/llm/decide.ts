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
import { ModelError, type ChatMessage, type DecisionAttempt, type DecisionModel, type DecisionRequest, type DecisionResult } from "./types.ts";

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

  /** The strategy currently in use (after any `auto` step-downs). */
  get currentStrategy(): ConcreteStrategy {
    return this.strategy;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    return this.decideWith(req.messages, req.schema);
  }

  async decideWith(messages: ChatMessage[], schema: ZodType<Decision>): Promise<DecisionResult> {
    const { value, ...rest } = await this.askJson(messages, schema, { name: "next_action", what: "action", retryHint: "for the next action" });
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
  ): Promise<{ value: T; attempts: DecisionAttempt[]; latencyMs: number; usage: { promptTokens: number; completionTokens: number } }> {
    const started = Date.now();
    const attempts: DecisionAttempt[] = [];
    let messages = initial;
    let promptTokens = 0;
    let completionTokens = 0;

    for (let attempt = 0; attempt <= this.maxRetries; ) {
      let reply;
      try {
        reply = await this.backend.chat(messages, responseFormat(this.strategy, schema, labels.name));
      } catch (e) {
        const next = STEP_DOWN[this.strategy];
        // Step down only when the server objects to the JSON format option, not to e.g. a prompt
        // that is too long for its context (LM Studio answers that with a 400 too).
        const aboutFormat = e instanceof HttpError && /response_format|json_schema|json schema|schema|grammar|structured|format/i.test(e.body);
        if (this.auto && e instanceof HttpError && (e.status === 400 || e.status === 422) && aboutFormat && next) {
          this.opts.onWarning?.(`the server rejected ${this.strategy} (${e.message.slice(0, 120)}); switching to ${next}`);
          this.strategy = next;
          continue; // same attempt, weaker strategy
        }
        if (e instanceof HttpError) throw new ModelError(`request rejected: ${e.message}`, attempts);
        throw e;
      }
      this.checkTruncation(messages, reply.usage?.promptTokens);
      promptTokens += reply.usage?.promptTokens ?? 0;
      completionTokens += reply.usage?.completionTokens ?? 0;

      let error: string;
      try {
        const value = extractJson(reply.content);
        const parsed = schema.safeParse(value);
        if (parsed.success) {
          attempts.push({ raw: reply.content });
          return {
            value: parsed.data,
            attempts,
            latencyMs: Date.now() - started,
            usage: { promptTokens, completionTokens },
          };
        }
        error = describeInvalid(parsed);
      } catch (e) {
        if (!(e instanceof JsonExtractError)) throw e;
        error = e.message;
      }

      attempts.push({ raw: reply.content, error });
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

    throw new ModelError(`no valid ${labels.what} after ${attempts.length} attempts: ${attempts.at(-1)?.error}`, attempts);
  }
}
