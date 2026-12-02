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
