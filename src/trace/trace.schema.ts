/**
 * The action trace: the explorer's output and the compiler's input.
 * Never contains real variable values, only `{{VAR}}` placeholders.
 */
import { z } from "zod";
import { LocatorSchema } from "./locator.ts";
import { HttpAuthSchema, SetupRequestSchema } from "../testfile.ts";

export const FingerprintSchema = z.object({
  tag: z.string(),
  role: z.string().optional(),
  name: z.string().optional(),
  attrs: z.record(z.string(), z.string()),
  /** Ancestors from the snapshot, nearest first, e.g. `form "Sign in"`. */
  ancestors: z.array(z.string()),
  text: z.string().optional(),
});

export const TargetSchema = z.object({
  locator: LocatorSchema,
  alternates: z.array(LocatorSchema),
  fragile: z.boolean(),
  fingerprint: FingerprintSchema.optional(),
});

export const AssertKind = z.enum(["visible", "hidden", "text", "value", "url"]);

export const SuggestedAssertionSchema = z.object({
  kind: AssertKind,
  expected: z.string(),
});

export const ObservedSchema = z.object({
  url: z.string().optional(),
  urlChanged: z.string().optional(),
  appeared: z.array(z.string()).optional(),
  disappeared: z.array(z.string()).optional(),
});

const id = { id: z.string() };
const outcome = {
  observed: ObservedSchema.optional(),
  suggestedAssertions: z.array(SuggestedAssertionSchema).optional(),
  /** In a run where the AI asked for help: the person picked this action, not the AI. */
  decidedBy: z.literal("human").optional(),
};

export const TraceActionSchema = z.discriminatedUnion("type", [
  z.object({ ...id, type: z.literal("goto"), url: z.string(), ...outcome }),
  z.object({ ...id, type: z.literal("click"), target: TargetSchema, ...outcome }),
  z.object({ ...id, type: z.literal("fill"), target: TargetSchema, value: z.string(), ...outcome }),
  z.object({ ...id, type: z.literal("select"), target: TargetSchema, option: z.string(), ...outcome }),
  z.object({ ...id, type: z.literal("check"), target: TargetSchema, checked: z.boolean(), ...outcome }),
  z.object({ ...id, type: z.literal("press"), key: z.string(), target: TargetSchema.optional(), ...outcome }),
  z.object({
    ...id,
    type: z.literal("assert"),
    kind: AssertKind,
    target: TargetSchema.optional(),
    expected: z.string().optional(),
    ...outcome,
  }),
]);

export const StepSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: z.enum(["passed", "failed", "not-run"]),
  failure: z.string().optional(),
  actions: z.array(TraceActionSchema),
});

export const TraceSchema = z.object({
  version: z.literal(1),
  name: z.string(),
  /** `complete` only if every step passed and the replay passed. */
  status: z.enum(["complete", "incomplete"]),
  baseURL: z.string(),
  variables: z.record(z.string(), z.object({ secret: z.boolean() })),
  preconditions: z.object({
    useState: z.string().nullable(),
    /** The page opened before the first step, as the test file says (a path is on baseURL). */
    startURL: z.string().optional(),
    setup: z.array(SetupRequestSchema),
    /** Browser sign-in: names of the variables holding the user name and password. */
    httpAuth: HttpAuthSchema.optional(),
    /**
     * Where the pages may go, as the test file says (absent in traces from before: the defaults
     * then apply, the site's own host only and no plain http).
     */
    navigation: z.object({ allowedDomains: z.array(z.string()), blockHttp: z.boolean() }).optional(),
  }),
  saveState: z.string().nullable(),
  replay: z
    .object({ passed: z.boolean(), failedAction: z.string().optional(), error: z.string().optional() })
    .nullable(),
  meta: z.object({
    createdAt: z.string(),
    /** Who decided the actions: the model's name, or the human decider's. */
    model: z.string(),
    /** Absent in traces from before deciders: those were all "ai". */
    decider: z.enum(["ai", "human"]).optional(),
    /** The AI could hand a turn to a person when it was stuck (their actions have `decidedBy: "human"`). */
    assisted: z.literal(true).optional(),
    /** Only for deciders that use a prompt. */
    promptVariant: z.string().optional(),
    tool: z.string(),
    playwright: z.string(),
    browser: z.string(),
  }),
  steps: z.array(StepSchema),
});

export type Fingerprint = z.infer<typeof FingerprintSchema>;
export type Target = z.infer<typeof TargetSchema>;
export type Observed = z.infer<typeof ObservedSchema>;
export type SuggestedAssertion = z.infer<typeof SuggestedAssertionSchema>;
export type TraceAction = z.infer<typeof TraceActionSchema>;
export type Step = z.infer<typeof StepSchema>;
export type Trace = z.infer<typeof TraceSchema>;
