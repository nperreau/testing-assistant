/**
 * Who decides the next action: the boundary between the explorer and whoever picks.
 *
 * The explorer shows a decider the situation (the page, its snapshot, the step and how it is going)
 * and gets back one decision: an action on a snapshot ref, "done" or "fail". Everything after that
 * (ref → verified locator, acting, settling, recording, replay) is the same whoever decided, so an
 * AI pick and a human pick give the same kind of trace.
 *
 *   AiDecider        asks a DecisionModel (an LLM, the scripted model, the benchmark's reference)
 *   HumanDecider     a person picks in the browser, through a CaptureChannel (src/human/)
 *   AssistedDecider  the AI, handing a turn to the person when it is stuck (assisted-decider.ts)
 */
import type { Page } from "playwright";
import type { Snapshot } from "../browser/snapshot.ts";
import type { DecisionLogEntry } from "../llm/log.ts";
import type { ChatImage, TokenUsage } from "../llm/types.ts";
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
  snapshot: Snapshot;
  /** The live page. */
  page: Page;
  /** Stop: the decider gives up waiting and throws. */
  signal?: AbortSignal;
  /**
   * Only for deciders that ask for help: the explorer would have failed the step here (too many
   * attempts in a row didn't work), and says why. Someone else should decide this time.
   */
  stuck?: string;
}

/** Why the AI handed a turn to the person: it gave up ("fail"), kept failing, or asked. */
export type HelpTrigger = "gave-up" | "stuck" | "asked";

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
   * A screenshot of the visible part of the page for a vision model, with whatever shows a secret
   * masked, and saved with the run's screenshots. Undefined when it couldn't be taken safely.
   */
  screenshot(): Promise<ChatImage | undefined>;
  /**
   * Takes the step's recorded action at `index` (0-based, as in `Situation.actions`) out of the
   * test. The page keeps its effect. Returns what the step has recorded now, or undefined when
   * there is no such action.
   */
  removeAction(index: number): { done: string[]; actions: TraceAction[] } | undefined;
  /** The AI handed this decision to the person (deciders that ask for help): counted, and shown in the chat. */
  helpRequested(trigger: HelpTrigger, message: string): void;
}

export interface Decided {
  decision: Decision;
  /**
   * The snapshot the decision's ref belongs to, when the decider took a newer one than it was
   * shown (the page changed while it was deciding). Absent: the one in the situation.
   */
  snapshot?: Snapshot;
  /** Who decided, when a decider has both (an AI that asks for help). Absent: the decider's `kind`. */
  by?: "ai" | "human";
}

export interface Decider {
  /** Name for logs and the trace's meta, e.g. "Ollama · qwen3:8b". */
  readonly id: string;
  readonly kind: "ai" | "human";
  /** The prompt variant, for deciders that use one (recorded in the trace's meta). */
  readonly promptVariant?: string;
  /**
   * The decider can hand a turn to a person: instead of failing a step after too many attempts in
   * a row, the explorer asks it once more, with `Situation.stuck` saying why.
   */
  readonly asksForHelp?: boolean;
  /**
   * The next decision. Throws `DecideError` when no decision could be had (the step fails with
   * its message), and anything else when the run was stopped (`signal`) or something broke.
   */
  decide(s: Situation, hooks: DeciderHooks): Promise<Decided>;
}

/** The decider could not come up with a decision. Fails the step with this message. */
export class DecideError extends Error {}
