/**
 * The AI decider: the situation becomes a prompt, a DecisionModel answers.
 *
 * Owns everything about asking a model: the prompt variant and its system text, the reply schema
 * (with or without a "reason"), screenshots for vision models, whether the model must load first,
 * the live view of a reply being written, the decision log, and token counts.
 */
import type { ZodType } from "zod";
import { addUsage, ModelError, withoutImageData, type ChatImage, type ChatMessage, type DecisionAttempt, type DecisionModel, type TokenUsage } from "../llm/types.ts";
import { replySchema, type Decision, type ExtraReply } from "./actions.schema.ts";
import { DecideError, type Decided, type Decider, type DeciderHooks, type Situation } from "./decider.ts";
import { buildMessages, loadSystemPrompt, SCREENSHOT_REPLY, SCREENSHOT_UNAVAILABLE } from "./prompt.ts";

/** How often the reply being written is sent to the UI. */
const LIVE_INTERVAL_MS = 200;

/** When a vision model gets a screenshot of the page: never, when it asks for one, or with every decision. */
export type ScreenshotMode = "off" | "on-request" | "always";

export interface AiDeciderOptions {
  /** Default "v1". */
  promptVariant?: string;
  /** Require a "reason" before every action (see actions.schema.ts). Default: the model's own setting, else false. */
  requireReason?: boolean;
  /** Stream model replies and emit "thinking" events as they arrive (the UI's live view). */
  streamReplies?: boolean;
  /** Only for models that can see images. Default "off". */
  screenshots?: ScreenshotMode;
}

export class AiDecider implements Decider {
  readonly kind = "ai";
  readonly id: string;
  readonly promptVariant: string;
  private readonly requireReason: boolean;
  private readonly system: string;
  private readonly screenshots: ScreenshotMode;
  private warnedNoShot = false;

  constructor(
    readonly model: DecisionModel,
    private readonly opts: AiDeciderOptions = {},
  ) {
    this.id = model.id;
    this.promptVariant = opts.promptVariant ?? "v1";
    this.requireReason = opts.requireReason ?? model.requireReason ?? false;
    this.system = loadSystemPrompt(this.promptVariant);
    this.screenshots = opts.screenshots ?? "off";
  }

  async decide(s: Situation, hooks: DeciderHooks): Promise<Decided> {
    const r = await this.decideOrAsk(s, hooks);
    if ("help" in r) throw new Error("help wasn't offered"); // unreachable: the schema doesn't allow it
    return r;
  }

  /**
   * The next decision, or, with `help` (a person watches the run), the model's request for the
   * person to do the next action instead: `{ help: question }`. Logged as one decision either way.
   */
  async decideOrAsk(s: Situation, hooks: DeciderHooks, opts: { help?: boolean } = {}): Promise<Decided | { help: string }> {
    // A server that refused a picture won't take the next one either.
    const mode = this.model.imagesRefused ? "off" : this.screenshots;
    let shot: ChatImage | undefined;
    if (mode === "always") {
      hooks.activity("reading", "Taking a screenshot for the model…");
      shot = await hooks.screenshot();
      if (!shot) this.noShot(hooks);
    }
    let messages = buildMessages({
      system: this.system,
      requireReason: this.requireReason,
      ...s.state,
      ...(shot ? { screenshot: "attached" as const } : mode === "on-request" ? { screenshot: "on-request" as const } : {}),
      ...(opts.help ? { help: true } : {}),
    });
    if (shot) messages = attach(messages, shot);

    // The model can only answer with a decision its schema allows: "screenshot" is offered once,
    // "help" whenever a person can be asked. A cast, as models are typed to return decisions; the
    // extra replies never leave this class.
    const schema = (screenshot: boolean) =>
      replySchema({ reasoned: this.requireReason, screenshot, help: !!opts.help }) as unknown as ZodType<Decision>;

    // Totals over the decision's model calls (two when the model asked to see the page).
    const attempts: DecisionAttempt[] = [];
    let usage: TokenUsage | undefined;
    let latencyMs = 0;
    let askedForScreenshot: "sent" | "unavailable" | undefined;
    const log = (extra: { decision?: Decision | ExtraReply; error?: string }) =>
      hooks.log({ model: this.id, promptVariant: this.promptVariant, messages: withoutImageData(messages), attempts, latencyMs, usage, ...extra });
    const decided = (failed?: boolean) => {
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
        ...(askedForScreenshot ? { askedForScreenshot } : {}),
      });
    };

    // Asked first, so a model that has to load says "Waking up" from the start, not "Thinking".
    const loaded = await this.model.isLoaded?.(s.signal).catch(() => undefined);
    hooks.emit({ type: "deciding", stepId: s.stepId, turn: s.turn });
    if (loaded === false) hooks.activity("waking", "Waking up…");

    const ask = async (schema: ZodType<Decision>): Promise<Decision | ExtraReply> => {
      let lastLive = 0;
      try {
        const res = await this.model.decide({
          messages,
          schema,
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
                  attempt: attempts.length + p.attempt,
                  reasoning: p.reasoning.slice(-20_000),
                  answer: p.answer,
                  tokens: p.tokens,
                });
              }
            : undefined,
        });
        attempts.push(...res.attempts);
        usage = addUsage(usage, res.usage);
        latencyMs += res.latencyMs;
        hooks.modelCall(res.usage);
        return res.decision as Decision | ExtraReply;
      } catch (e) {
        if (e instanceof ModelError) {
          attempts.push(...e.attempts);
          usage = addUsage(usage, e.usage);
          hooks.modelCall(e.usage);
        }
        throw e;
      }
    };

    try {
      let decision: Decision | ExtraReply = await ask(schema(mode === "on-request"));
      if (decision.action === "screenshot") {
        hooks.activity("reading", "Taking a screenshot for the model…");
        const image = this.model.imagesRefused ? undefined : await hooks.screenshot();
        if (!image) this.noShot(hooks);
        askedForScreenshot = image ? "sent" : "unavailable";
        messages = [
          ...messages,
          { role: "assistant", content: attempts.at(-1)?.raw ?? JSON.stringify(decision) },
          image ? { role: "user", content: SCREENSHOT_REPLY, images: [image] } : { role: "user", content: SCREENSHOT_UNAVAILABLE },
        ];
        decision = await ask(schema(false));
      }
      log({ decision });
      decided();
      if (decision.action === "help") return { help: decision.question?.trim() || decision.reason?.trim() || "The AI asked for help without saying what it needs." };
      if (decision.action === "screenshot") throw new Error("a second screenshot wasn't offered"); // unreachable
      return { decision };
    } catch (e) {
      // Stopped while the model was answering: its request was cancelled; the explorer handles it.
      if (s.signal?.aborted || !(e instanceof ModelError)) throw e;
      log({ error: e.message });
      decided(true);
      throw new DecideError(`model error: ${e.message}`);
    }
  }

  /** Once a run: a screenshot couldn't be taken (or not safely), so the model went without. */
  private noShot(hooks: DeciderHooks) {
    if (this.warnedNoShot) return;
    this.warnedNoShot = true;
    hooks.emit({
      type: "warning",
      message:
        "A screenshot of the page couldn't be taken for the model (or its secrets couldn't be checked to hide them), so it decided from the page text alone. " +
        "Later turns try again.",
    });
  }
}

/** The messages with the picture on the last user message (the one describing the page). */
function attach(messages: ChatMessage[], image: ChatImage): ChatMessage[] {
  const i = messages.findLastIndex((m) => m.role === "user");
  return messages.map((m, j) => (j === i ? { ...m, images: [image] } : m));
}
