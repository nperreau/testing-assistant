/**
 * The AI decider: the situation becomes a prompt, a DecisionModel answers.
 *
 * Owns everything about asking a model: the prompt variant and its system text, the reply schema
 * (with or without a "reason"), whether the model must load first, the live view of a reply being
 * written, the decision log, and token counts.
 */
import { ModelError, type DecisionAttempt, type DecisionModel, type TokenUsage } from "../llm/types.ts";
import { DecisionSchema, ReasonedDecisionSchema } from "./actions.schema.ts";
import { DecideError, type Decided, type Decider, type DeciderHooks, type Situation } from "./decider.ts";
import { buildMessages, loadSystemPrompt } from "./prompt.ts";

/** How often the reply being written is sent to the UI. */
const LIVE_INTERVAL_MS = 200;

export interface AiDeciderOptions {
  /** Default "v1". */
  promptVariant?: string;
  /** Require a "reason" before every action (see actions.schema.ts). Default: the model's own setting, else false. */
  requireReason?: boolean;
  /** Stream model replies and emit "thinking" events as they arrive (the UI's live view). */
  streamReplies?: boolean;
}

export class AiDecider implements Decider {
  readonly kind = "ai";
  readonly id: string;
  readonly promptVariant: string;
  private readonly requireReason: boolean;
  private readonly system: string;

  constructor(
    readonly model: DecisionModel,
    private readonly opts: AiDeciderOptions = {},
  ) {
    this.id = model.id;
    this.promptVariant = opts.promptVariant ?? "v1";
    this.requireReason = opts.requireReason ?? model.requireReason ?? false;
    this.system = loadSystemPrompt(this.promptVariant);
  }

  async decide(s: Situation, hooks: DeciderHooks): Promise<Decided> {
    const messages = buildMessages({ system: this.system, requireReason: this.requireReason, ...s.state });
    const common = { model: this.id, promptVariant: this.promptVariant, messages };

    const decided = (usage: TokenUsage | undefined, latencyMs: number, attempts: DecisionAttempt[], failed?: boolean) => {
      hooks.modelCall(usage);
      const reasoning = attempts
        .map((a) => a.reasoning)
        .filter(Boolean)
        .join("\n\n— retry —\n\n");
      hooks.emit({
        type: "decided",
        stepId: s.stepId,
        decision: s.decision,
        latencyMs,
        ...(usage ? { usage } : {}),
        ...(reasoning ? { reasoning: reasoning.slice(0, 20_000) } : {}),
        ...(failed ? { failed } : {}),
      });
    };

    // Asked first, so a model that has to load says "Waking up" from the start, not "Thinking".
    const loaded = await this.model.isLoaded?.(s.signal).catch(() => undefined);
    hooks.emit({ type: "deciding", stepId: s.stepId, turn: s.turn });
    if (loaded === false) hooks.activity("waking", "Waking up…");

    let lastLive = 0;
    try {
      const res = await this.model.decide({
        messages,
        schema: this.requireReason ? ReasonedDecisionSchema : DecisionSchema,
        context: { stepId: s.stepId, stepText: s.stepText, snapshot: s.snapshot, input: s.state, page: s.page },
        signal: s.signal,
        onProgress: this.opts.streamReplies
          ? (p) => {
              // Every piece would be too many events: a few per second is enough to watch.
              const now = Date.now();
              if (now - lastLive < LIVE_INTERVAL_MS && p.tokens > 1) return;
              lastLive = now;
              hooks.emit({
                type: "thinking",
                stepId: s.stepId,
                decision: s.decision,
                attempt: p.attempt,
                reasoning: p.reasoning.slice(-20_000),
                answer: p.answer,
                tokens: p.tokens,
              });
            }
          : undefined,
      });
      hooks.log({ ...common, attempts: res.attempts, decision: res.decision, latencyMs: res.latencyMs, usage: res.usage });
      decided(res.usage, res.latencyMs, res.attempts);
      return { decision: res.decision };
    } catch (e) {
      // Stopped while the model was answering: its request was cancelled; the explorer handles it.
      if (s.signal?.aborted || !(e instanceof ModelError)) throw e;
      hooks.log({ ...common, attempts: e.attempts, error: e.message, latencyMs: 0, usage: e.usage });
      decided(e.usage, 0, e.attempts, true);
      throw new DecideError(`model error: ${e.message}`);
    }
  }
}
