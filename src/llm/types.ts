/**
 * The boundary between the explorer and any model.
 * The agent only ever calls `DecisionModel.decide`. Backends and JSON strategies (milestone 2)
 * live behind it; the scripted model implements it directly.
 */
import type { ZodType } from "zod";
import type { Decision } from "../agent/actions.schema.ts";
import type { Page } from "playwright";
import type { PromptState } from "../agent/prompt.ts";
import type { Snapshot } from "../browser/snapshot.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface DecisionRequest {
  messages: ChatMessage[];
  schema: ZodType<Decision>;
  /**
   * Structured view of the same situation the messages describe.
   * Real models ignore it; the scripted model uses it to find refs.
   */
  context: {
    stepId: string;
    stepText: string;
    snapshot: Snapshot;
    /** The prompt's content as data (lets the benchmark record and re-render decision points). */
    input?: PromptState;
    /** The live page. Only for reference models in tests and the benchmark; real models never get it. */
    page?: Page;
  };
  /** Called as the reply streams in (models that can stream). */
  onProgress?: (p: DecisionProgress) => void;
  /** Cancels the request to the model, even mid-reply (the run's Stop button). */
  signal?: AbortSignal;
}

/** A reply being written: everything received so far for the current attempt. */
export interface DecisionProgress {
  /** 0 for the first try, 1+ for retries after an invalid reply. */
  attempt: number;
  reasoning: string;
  answer: string;
  /** Pieces received so far: about one token each on local servers. */
  tokens: number;
}

export interface DecisionAttempt {
  raw: string;
  error?: string;
  /** The model's reasoning text, when it reasoned before answering. */
  reasoning?: string;
}

/**
 * Tokens as the server reported them. A missing field means the server didn't say, never zero;
 * a missing `TokenUsage` means it reported nothing at all.
 */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** The part of completionTokens spent reasoning (only some servers report it). */
  reasoningTokens?: number;
}

/** Whether reasoning models should reason before answering. Absent = the model's own default. */
export type Reasoning = "on" | "off";

export interface DecisionResult {
  decision: Decision;
  /** Every attempt, including invalid ones that were retried. */
  attempts: DecisionAttempt[];
  latencyMs: number;
  usage?: TokenUsage;
}

export interface DecisionModel {
  /** Name used in logs and the trace's meta. */
  readonly id: string;
  /** Whether this model should be asked for a "reason" before each action (undefined = config default). */
  readonly requireReason?: boolean;
  decide(req: DecisionRequest): Promise<DecisionResult>;
  /**
   * Whether the model is loaded on its server (false: the next call waits for it to load).
   * Undefined, or no method, when that can't be known.
   */
  isLoaded?(signal?: AbortSignal): Promise<boolean | undefined>;
}

/** The model could not produce a valid decision (after retries). Fails the step. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly attempts: DecisionAttempt[] = [],
    /** Tokens spent on the failed attempts. */
    readonly usage?: TokenUsage,
  ) {
    super(message);
  }
}

/** Adds b to a; a field stays undefined only if neither side reported it. */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!b) return a;
  if (!a) return { ...b };
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    promptTokens: sum(a.promptTokens, b.promptTokens),
    completionTokens: sum(a.completionTokens, b.completionTokens),
    reasoningTokens: sum(a.reasoningTokens, b.reasoningTokens),
  };
}
