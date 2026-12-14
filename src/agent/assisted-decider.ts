/**
 * The AI, asking a person for help when it is lost.
 *
 * The AI decides as usual. One decision goes to the person, in the browser (a HumanDecider, so
 * the same overlay as recording), when:
 *
 *   gave-up  the AI replied "fail": the person does the step's next action, or confirms the failure
 *   stuck    the explorer would fail the step: too many attempts in a row didn't work (`Situation.stuck`)
 *   asked    the AI replied {"action":"help","question":…} (offered at most `maxAsksPerStep` times a step)
 *
 * The person does one action and the AI goes on from there. They keep the turn while their action
 * didn't work (they see why), or when they asked for the step to be done after it (Ctrl+Enter).
 *
 * Every decision stays one line of the decision log: a handed-over one is the AI's call (if there
 * was one) with the person's decision and why they were asked.
 */
import type { HumanDecider, HelpAsked } from "../human/decider.ts";
import type { DecisionLogEntry } from "../llm/log.ts";
import type { AiDecider } from "./ai-decider.ts";
import type { Decided, Decider, DeciderHooks, Situation } from "./decider.ts";

type LogEntry = Omit<DecisionLogEntry, "ts" | "runId" | "stepId" | "turn">;

export interface AssistedDeciderOptions {
  /** How many times a step the AI may ask with {"action":"help"} (it may still give up or get stuck). Default 3. */
  maxAsksPerStep?: number;
}

export class AssistedDecider implements Decider {
  readonly kind = "ai";
  readonly asksForHelp = true;
  readonly id: string;
  readonly promptVariant: string;
  /** The step whose turn the person has, and why they were asked. */
  private helping?: { stepId: string; why: HelpAsked };
  private readonly asks = new Map<string, number>();

  constructor(
    readonly ai: AiDecider,
    readonly human: HumanDecider,
    private readonly opts: AssistedDeciderOptions = {},
  ) {
    this.id = ai.id;
    this.promptVariant = ai.promptVariant;
  }

  async decide(s: Situation, hooks: DeciderHooks): Promise<Decided> {
    const h = this.helping;
    // The person keeps the turn while their last action didn't work, or to finish the step after it.
    if (h && h.stepId === s.stepId && (s.state.lastError !== undefined || this.human.finishing(s.stepId))) {
      return this.byPerson(s, hooks, h.why);
    }
    this.helping = undefined;
    if (s.stuck) return this.handOver(s, hooks, { trigger: "stuck", message: s.stuck });

    const asked = this.asks.get(s.stepId) ?? 0;
    let aiLog: LogEntry | undefined;
    const res = await this.ai.decideOrAsk(s, { ...hooks, log: (e) => (aiLog = e) }, { help: asked < (this.opts.maxAsksPerStep ?? 3) });
    if ("help" in res) {
      this.asks.set(s.stepId, asked + 1);
      return this.handOver(s, hooks, { trigger: "asked", message: res.help }, aiLog);
    }
    if (res.decision.action === "fail") return this.handOver(s, hooks, { trigger: "gave-up", message: res.decision.reason }, aiLog);
    if (aiLog) hooks.log(aiLog);
    return { ...res, by: "ai" };
  }

  private handOver(s: Situation, hooks: DeciderHooks, why: HelpAsked, aiLog?: LogEntry): Promise<Decided> {
    this.helping = { stepId: s.stepId, why };
    hooks.helpRequested(why.trigger, why.message);
    return this.byPerson(s, hooks, why, aiLog);
  }

  /** The person decides; one log line, with the AI's call if it made one. */
  private async byPerson(s: Situation, hooks: DeciderHooks, why: HelpAsked, aiLog?: LogEntry): Promise<Decided> {
    let humanLog: LogEntry | undefined;
    try {
      const res = await this.human.decide(s, { ...hooks, log: (e) => (humanLog = e) }, why);
      const help = { trigger: why.trigger, message: why.message, ...(aiLog?.decision ? { aiReply: aiLog.decision } : {}) };
      const entry: LogEntry = aiLog
        ? { ...aiLog, decision: humanLog?.decision, latencyMs: aiLog.latencyMs + (humanLog?.latencyMs ?? 0), decidedBy: "human", help }
        : { ...humanLog!, decidedBy: "human", help };
      hooks.log(entry);
      return { ...res, by: "human" };
    } catch (e) {
      // Stopped while the person was at it: the AI's call is still this decision's line.
      if (aiLog) hooks.log(aiLog);
      throw e;
    }
  }
}
