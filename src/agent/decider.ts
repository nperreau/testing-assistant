/**
 * Who decides the next action: the boundary between the explorer and whoever picks.
 *
 * The explorer shows a decider the situation (the page, its snapshot, the step and how it is going)
 * and gets back one decision: an action on a snapshot ref, "done" or "fail". Everything after that
 * (ref → verified locator, acting, settling, recording, replay) is the same whoever decided, so an
 * AI pick and a human pick give the same kind of trace.
 *
 *   AiDecider     asks a DecisionModel (an LLM, the scripted model, the benchmark's reference)
 *   HumanDecider  a person picks in the browser, through a CaptureChannel (src/human/)
 *   (later)       an AI that asks a human when it is stuck
 */
import type { Page } from "playwright";
import type { Snapshot } from "../browser/snapshot.ts";
import type { DecisionLogEntry } from "../llm/log.ts";
import type { TokenUsage } from "../llm/types.ts";
import type { TraceAction } from "../trace/trace.schema.ts";
import type { Decision } from "./actions.schema.ts";
import type { ActivityPhase, ExploreEvent } from "./explore.ts";
import type { PromptState } from "./prompt.ts";

/** What the decider is shown for one decision. */
export interface Situation {
  stepId: string;
  stepText: string;
  /** Counts the decisions within the step, from 1. */
  turn: number;
  /** Index of this decision in the run (0-based): its line in the decision log, and the id events use. */
  decision: number;
  /** The situation as data: URL, steps, what was done and what failed, the last error, variables, the rendered snapshot. */
  state: PromptState;
  /** The actions recorded so far in this step, in order (the same as `state.done`, as recorded). */
  actions: readonly TraceAction[];
  /** The steps before this one that recorded actions. */
  earlier: readonly EarlierStep[];
  snapshot: Snapshot;
  /** The live page. */
  page: Page;
  /** Stop: the decider gives up waiting and throws. */
  signal?: AbortSignal;
}

/** A step before the current one, with what it recorded. */
export interface EarlierStep {
  stepId: string;
  /** 1-based. */
  number: number;
  text: string;
  /** One line per recorded action, in order (like `PromptState.done`). */
  done: string[];
}

/** What the run has recorded so far: this step's actions, and the steps before it that recorded some. */
export interface Recorded {
  done: string[];
  actions: TraceAction[];
  earlier: EarlierStep[];
}

/** What a decider may do to the run while it decides. Everything it emits or logs is redacted by the explorer. */
export interface DeciderHooks {
  emit(e: ExploreEvent): void;
  activity(phase: ActivityPhase, label: string): void;
  /** One line per decision, failed ones included, so that line N is decision N. */
  log(entry: Omit<DecisionLogEntry, "ts" | "runId" | "stepId" | "turn">): void;
  /** A call to a model was made, with the tokens its server reported (for the run's stats). */
  modelCall(usage: TokenUsage | undefined): void;
  /** A new snapshot of the page, taken and redacted the way the explorer takes them (the page changed meanwhile). */
  snapshot(): Promise<Snapshot>;
  /**
   * Takes the action at `index` (0-based) recorded in step `stepId` (this one or an earlier one) out
   * of the test. The page keeps its effect. Returns what is recorded now, or undefined when there is
   * no such action.
   */
  removeAction(stepId: string, index: number): Recorded | undefined;
}

export interface Decided {
  decision: Decision;
  /**
   * The snapshot the decision's ref belongs to, when the decider took a newer one than it was
   * shown (the page changed while it was deciding). Absent: the one in the situation.
   */
  snapshot?: Snapshot;
}

export interface Decider {
  /** Name for logs and the trace's meta, e.g. "Ollama · qwen3:8b". */
  readonly id: string;
  readonly kind: "ai" | "human";
  /** The prompt variant, for deciders that use one (recorded in the trace's meta). */
  readonly promptVariant?: string;
  /**
   * The next decision. Throws `DecideError` when no decision could be had (the step fails with
   * its message), and anything else when the run was stopped (`signal`) or something broke.
   */
  decide(s: Situation, hooks: DeciderHooks): Promise<Decided>;
}

/** The decider could not come up with a decision. Fails the step with this message. */
export class DecideError extends Error {}
