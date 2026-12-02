/**
 * `probe`: checks what a model endpoint actually supports, with one realistic decision per
 * JSON strategy. Tells you which strategy to configure, and whether the model answers sensibly.
 */
import { DecisionSchema } from "../agent/actions.schema.ts";
import { buildMessages, loadSystemPrompt } from "../agent/prompt.ts";
import { indexByRef, parseAriaSnapshot, renderSnapshot } from "../browser/snapshot.ts";
import { ProviderError } from "./backends/openai-compatible.ts";
import type { LlmDecisionModel } from "./decide.ts";
import { ModelError } from "./types.ts";

const LOGIN_PAGE = `
- main [ref=e2]:
  - heading "Sign in" [level=1] [ref=e3]
  - form "Sign in" [ref=e4]:
    - generic [ref=e5]: Email
    - textbox "Email" [ref=e6]
    - generic [ref=e7]: Password
    - textbox "Password" [ref=e8]
    - paragraph [ref=e9]:
      - button "Sign in" [ref=e10]
  - paragraph [ref=e11]:
    - link "Forgot password?" [ref=e12] [cursor=pointer]:
      - /url: /forgot
`;

export const PROBE_STRATEGIES = ["native-schema", "json-mode", "prompt-only"] as const;
export type ProbeStrategy = (typeof PROBE_STRATEGIES)[number];

export interface ProbeResult {
  strategy: ProbeStrategy;
  /** valid = a schema-valid action came back; correct = it is the expected action. */
  outcome: "correct" | "valid-but-wrong" | "invalid" | "rejected" | "error";
  attempts: number;
  latencyMs: number;
  answer?: string;
  detail?: string;
}

export function probeMessages(promptVariant: string) {
  const roots = parseAriaSnapshot(LOGIN_PAGE);
  return buildMessages({
    system: loadSystemPrompt(promptVariant),
    url: "http://localhost:3000/login",
    title: "Sign in",
    stepText: "Log in with email {{EMAIL}} and password {{PASSWORD}}",
    variables: ["EMAIL", "PASSWORD"],
    done: [],
    snapshot: renderSnapshot({ url: "", title: "", roots, byRef: indexByRef(roots) }, { compact: true, maxTokens: 6000 }),
  });
}

export async function probeStrategy(
  model: LlmDecisionModel,
  strategy: ProbeStrategy,
  promptVariant: string,
): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const res = await model.decideWith(probeMessages(promptVariant), DecisionSchema);
    const d = res.decision;
    const correct = d.action === "fill" && d.ref === "e6" && d.value === "{{EMAIL}}";
    // Filling the password first is also a reasonable first move.
    const alsoFine = d.action === "fill" && d.ref === "e8" && d.value === "{{PASSWORD}}";
    return {
      strategy,
      outcome: correct || alsoFine ? "correct" : "valid-but-wrong",
      attempts: res.attempts.length,
      latencyMs: res.latencyMs,
      answer: JSON.stringify(d),
    };
  } catch (e) {
    const latencyMs = Date.now() - started;
    if (e instanceof ModelError) {
      const rejected = e.message.startsWith("request rejected");
      return {
        strategy,
        outcome: rejected ? "rejected" : "invalid",
        attempts: e.attempts.length,
        latencyMs,
        detail: rejected ? e.message : `last reply: ${e.attempts.at(-1)?.raw.slice(0, 160)}`,
      };
    }
    if (e instanceof ProviderError) throw e;
    return { strategy, outcome: "error", attempts: 0, latencyMs, detail: (e as Error).message };
  }
}
