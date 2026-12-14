/**
 * What the model may return: exactly one action per call.
 * `ref` is a ref from the current page snapshot (e.g. "e6", "f2e28").
 */
import { z } from "zod";
import { AssertKind } from "../trace/trace.schema.ts";

const ref = z.string().min(1).describe("Element ref from the snapshot, e.g. e6");

/**
 * With `requireReason`, every action starts with a short "reason". Small models often choose
 * better after writing one sentence first (e.g. whether the step is already complete), at a
 * token cost. A per-model setting, to be decided by benchmark.
 */
function build<R extends z.ZodType<string | undefined>>(reason: R) {
  return z.discriminatedUnion("action", [
    z.object({ reason, action: z.literal("goto"), url: z.string().min(1) }),
    z.object({ reason, action: z.literal("click"), ref }),
    z.object({ reason, action: z.literal("fill"), ref, value: z.string() }),
    z.object({ reason, action: z.literal("select"), ref, option: z.string() }),
    z.object({ reason, action: z.literal("check"), ref, checked: z.boolean() }),
    z.object({ reason, action: z.literal("press"), key: z.string().min(1), ref: ref.optional() }),
    z.object({
      reason,
      action: z.literal("assert"),
      kind: AssertKind,
      ref: ref.optional(),
      expected: z.string().optional(),
    }),
    z.object({ reason, action: z.literal("done") }),
    z.object({ action: z.literal("fail"), reason: z.string().min(1) }),
  ]);
}

export const DecisionSchema = build(z.string().optional().describe("One short sentence: why this action."));
export const ReasonedDecisionSchema = build(
  z.string().min(1).describe("First: is the current step already complete? Then: why this action."),
);

export type Decision = z.infer<typeof DecisionSchema>;
export type ActingDecision = Exclude<Decision, { action: "done" } | { action: "fail" }>;

/**
 * Replies the AI decider may offer on top of the actions, and answers itself (see ai-decider.ts).
 * Neither is an action of the test, so they stay out of `Decision`.
 *
 * - "screenshot" ("Send screenshots: on request"): the model asks to see the page, once per decision.
 * - "help" (runs with a person to ask): the model asks the person to do the next action.
 */
const look = <R extends z.ZodType<string | undefined>>(reason: R) => z.object({ reason, action: z.literal("screenshot") });
// Small models sometimes leave the question out, or write it as a "reason": still a request for help.
const help = z.object({
  action: z.literal("help"),
  question: z.string().optional().describe("What you can't work out, for the person who will do the next action."),
  reason: z.string().optional(),
});

/** The decision schema with the extra replies offered for this call. */
export function replySchema(o: { reasoned: boolean; screenshot?: boolean; help?: boolean }) {
  const base = o.reasoned ? ReasonedDecisionSchema : DecisionSchema;
  if (!o.screenshot && !o.help) return base;
  const reason = o.reasoned ? z.string().min(1).describe("Why the page text isn't enough.") : z.string().optional();
  return z.discriminatedUnion("action", [...base.options, ...(o.screenshot ? [look(reason)] : []), ...(o.help ? [help] : [])]);
}

export type ExtraReply = { action: "screenshot"; reason?: string } | z.infer<typeof help>;
export type HelpRequest = z.infer<typeof help>;
