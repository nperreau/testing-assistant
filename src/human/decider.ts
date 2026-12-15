/**
 * The human decider: a person picks each action instead of a model.
 *
 * Each turn it marks the page's elements with their snapshot refs (tags.ts), shows the person the
 * step and how it is going through a CaptureChannel (the overlay in the browser, or code in
 * tests), and waits for their answer: an action on an element, "done" or "fail". The answer is
 * the same Decision an AI gives, so the explorer builds the same verified locators from it.
 */
import type { Page } from "playwright";
import { z } from "zod";
import { DecisionSchema, type Decision } from "../agent/actions.schema.ts";
import { DecideError, type Decided, type Decider, type DeciderHooks, type HelpTrigger, type Situation } from "../agent/decider.ts";
import type { Snapshot } from "../browser/snapshot.ts";
import { summarize } from "../trace/summarize.ts";
import type { TraceAction } from "../trace/trace.schema.ts";
import { choicesFor, type ElementChoices } from "./choices.ts";
import { tagRefs } from "./tags.ts";

/** What the person is shown for one decision. */
export interface HumanTurn {
  stepId: string;
  stepText: string;
  /** 1-based. */
  stepNumber: number;
  stepCount: number;
  /** Counts the decisions within the step, from 1. */
  turn: number;
  url: string;
  /** Actions already done in this step, one line each. */
  done: string[];
  /** The last action recorded in this step, as recorded (with its locator), and whether that locator is fragile. */
  lastRecorded?: { summary: string; fragile: boolean };
  /** Attempts in this step that didn't work, with why. */
  failed: string[];
  /** Why the last attempt didn't work: the harness's rejection, or a problem with the answer itself. */
  lastError?: string;
  /** Variables the person can use in values, e.g. `{{PASSWORD}}`. */
  variables: string[];
  /** The AI is exploring and handed this turn to the person: why. They do the next action, then the AI goes on. */
  help?: HelpAsked;
}

/** Why the AI asks the person for help, as the person is shown it. */
export interface HelpAsked {
  trigger: HelpTrigger;
  /** The AI's question or reason for giving up, or what kept failing. */
  message: string;
}

/** What the capture UI may ask while the person decides. */
export interface CaptureTools {
  /** The live page, for channels that draw on it (the overlay). */
  page: Page;
  /** What can be done with the element behind `ref`, likely action first. Undefined: not on the page as last seen. */
  choices(ref: string): ElementChoices | undefined;
  /** The page changed (a menu opened, new content came in): see it again and mark its elements. */
  refresh(): Promise<void>;
  /**
   * Takes the action at `index` (0-based, in `HumanTurn.done`) out of the step's recording. Returns
   * the turn's recorded list as it is now, or undefined when there is no such action.
   */
  remove(index: number): Pick<HumanTurn, "done" | "lastRecorded"> | undefined;
}

export interface CaptureChannel {
  /**
   * Shows the turn and resolves with the person's decision (an action whose `ref` comes from the
   * page as marked). Should reject when `signal` aborts; the decider stops waiting then anyway.
   */
  ask(turn: HumanTurn, tools: CaptureTools, signal?: AbortSignal): Promise<Decision>;
  /**
   * The person asked for `stepId` to be done after their last action (the next `ask` answers "done"
   * by itself, if that action worked). An AI that asked for help leaves the next turn to them then.
   */
  finishing?(stepId: string): boolean;
}

export interface HumanDeciderOptions {
  /** Name in the trace and the logs. Default "Human". */
  id?: string;
  /** Unusable answers in a row before the step fails (a broken channel, not a person). Default 20. */
  maxInvalidAnswers?: number;
}

export class HumanDecider implements Decider {
  readonly kind = "human";
  readonly id: string;

  constructor(
    private readonly channel: CaptureChannel,
    private readonly opts: HumanDeciderOptions = {},
  ) {
    this.id = opts.id ?? "Human";
  }

  /** See `CaptureChannel.finishing`. */
  finishing(stepId: string): boolean {
    return this.channel.finishing?.(stepId) ?? false;
  }

  /** `help`: the AI handed this turn to the person (see AssistedDecider). */
  async decide(s: Situation, hooks: DeciderHooks, help?: HelpAsked): Promise<Decided> {
    const started = Date.now();
    let snap: Snapshot = s.snapshot;
    let refreshed = false;
    await tagRefs(s.page, snap);
    const st = s.state;
    // What the step has recorded: the person may remove some of it while deciding.
    let recorded = recordedOf(s.actions);

    const tools: CaptureTools = {
      page: s.page,
      choices: (ref) => {
        const node = snap.byRef.get(ref);
        return node ? choicesFor(node, ref) : undefined;
      },
      refresh: async () => {
        snap = await hooks.snapshot();
        refreshed = true;
        await tagRefs(s.page, snap);
      },
      remove: (index) => {
        const now = hooks.removeAction(index);
        if (!now) return undefined;
        recorded = recordedOf(now.actions);
        return recorded;
      },
    };

    hooks.activity("waiting", "Waiting for you in the browser window…");
    let problem = st.lastError;
    const max = this.opts.maxInvalidAnswers ?? 20;
    for (let invalid = 0; ; invalid++) {
      if (invalid >= max) throw new DecideError(`${max} unusable answers in a row from the capture: ${problem}`);
      const turn: HumanTurn = {
        stepId: s.stepId,
        stepText: s.stepText,
        stepNumber: (st.currentStep ?? 0) + 1,
        stepCount: st.allSteps?.length ?? 1,
        turn: s.turn,
        url: snap.url,
        ...recorded,
        failed: st.failed ?? [],
        ...(problem ? { lastError: problem } : {}),
        variables: st.variables,
        ...(help ? { help } : {}),
      };
      const answer = await abortable(this.channel.ask(turn, tools, s.signal), s.signal);

      const parsed = DecisionSchema.safeParse(answer);
      if (!parsed.success) {
        problem = `that isn't a complete action: ${z.prettifyError(parsed.error).replace(/\n+/g, "; ")}`;
        continue;
      }
      const decision = parsed.data;
      if ("ref" in decision && decision.ref && !snap.byRef.has(decision.ref)) {
        problem = "that element isn't on the page as last seen; point at it again";
        continue;
      }
      hooks.log({ model: this.id, messages: [], attempts: [], decision, latencyMs: Date.now() - started });
      return { decision, by: "human", ...(refreshed ? { snapshot: snap } : {}) };
    }
  }
}

/**
 * The turn's view of what the step has recorded: one line each, with its locator (the person
 * checks what got recorded; the model's own lines name elements as the page does), and the last one.
 */
function recordedOf(actions: readonly TraceAction[]): Pick<HumanTurn, "done" | "lastRecorded"> {
  const done = actions.map(summarize);
  const last = actions.at(-1);
  return last && done.length
    ? { done, lastRecorded: { summary: done.at(-1)!, fragile: "target" in last && !!last.target?.fragile } }
    : { done };
}

/** Rejects as soon as `signal` aborts, whatever the promise does. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
