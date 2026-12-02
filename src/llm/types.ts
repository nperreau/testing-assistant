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
}

export interface DecisionAttempt {
  raw: string;
  error?: string;
}

export interface DecisionResult {
  decision: Decision;
  /** Every attempt, including invalid ones that were retried. */
  attempts: DecisionAttempt[];
  latencyMs: number;
  usage?: { promptTokens?: number; completionTokens?: number };
}

export interface DecisionModel {
  /** Name used in logs and the trace's meta. */
  readonly id: string;
  /** Whether this model should be asked for a "reason" before each action (undefined = config default). */
  readonly requireReason?: boolean;
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

/** The model could not produce a valid decision (after retries). Fails the step. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly attempts: DecisionAttempt[] = [],
  ) {
    super(message);
  }
}
