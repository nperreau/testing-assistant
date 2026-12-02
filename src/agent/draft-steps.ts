/**
 * Writing test steps from pasted text (a manual test case, a user story, acceptance criteria,
 * a bug report…). One model call returns a draft; the person reviews it before it is saved.
 *
 * The reply is cleaned up here rather than trusted: placeholder names are normalised, every
 * placeholder a step uses gets a variable, and a value the model put back into a step is
 * replaced by its placeholder again.
 */
import { z } from "zod";
import type { LlmDecisionModel } from "../llm/decide.ts";
import type { ChatMessage } from "../llm/types.ts";
import { stripListMarker } from "./step-text.ts";

/** What the model may return. Lenient: small models write null for "nothing". */
export const DraftReplySchema = z.object({
  name: z.string().nullish(),
  baseURL: z.string().nullish(),
  steps: z.array(z.string()).min(1, "list at least one step"),
  variables: z
    .array(z.object({ name: z.string(), secret: z.boolean().nullish(), value: z.string().nullish() }))
    .nullish(),
  skipped: z.array(z.string()).nullish(),
});
export type DraftReply = z.infer<typeof DraftReplySchema>;

export interface DraftVariable {
  name: string;
  secret: boolean;
  /** The value found in the text, if any. Goes to the workspace's .env, never into the test file. */
  value?: string;
}

export interface StepDraft {
  name?: string;
  baseURL?: string;
  steps: string[];
  variables: DraftVariable[];
  /** Parts of the text that can't be done in a browser. */
  skipped: string[];
}

/** Longest text accepted (characters). */
export const MAX_DRAFT_TEXT = 100_000;

const SYSTEM = `You turn a description of a manual test (a test case, a user story, acceptance criteria, a bug report, notes) into the steps of an automated browser test.

An AI agent will later carry out each step on the live website, one step at a time, by clicking, typing, choosing options and checking what the page shows. Write steps it can follow.

Reply with exactly one JSON object:
{
  "name": "a few words saying what the test checks",
  "baseURL": "https://the-site.example" or null,
  "steps": ["Go to /login", "..."],
  "variables": [{"name": "PASSWORD", "secret": true, "value": "the value from the text, or null"}],
  "skipped": ["anything from the text a browser can't do"]
}

Steps:
- One thing a person does per step, in plain words. Examples: "Log in with email {{EMAIL}} and password {{PASSWORD}}", "Choose Paris Beauvais as the departure airport", "Click Search".
- The first step opens a page: "Go to /path" (relative to the site), or "Go to https://..." for a full address on another site.
- Turn every expected result into its own check step that starts with "Verify", quoting the exact text when the source gives it. Example: Verify the heading "Welcome" is visible.
- Keep the order of the source. Keep every concrete value (names, dates, amounts, options) exactly as written.
- Write the steps in the language of the source text.
- Don't invent steps, pages or values the text doesn't give.
- Leave out what a browser can't do (waiting for a person, reading an email inbox, looking in a database, a phone call) and list it under "skipped".

Variables:
- Replace passwords, sign-in usernames and emails, tokens, codes, card numbers and other secret or personal values with a placeholder such as {{EMAIL}} or {{PASSWORD}} (capital letters, digits, underscore).
- List each placeholder under "variables": "secret": true for passwords, tokens, codes and card numbers. "value": the value from the text, or null when the text doesn't give one.
- Ordinary test data (a product, a city, a date, a name to type into a form) stays in the step as written.

"baseURL": the website's address when the text names one, else null.`;

export function draftMessages(text: string, baseURL?: string): ChatMessage[] {
  const site = baseURL ? `The test's site is ${baseURL}: write paths on it as "Go to /path".\n\n` : "";
  return [
    { role: "system", content: SYSTEM },
    { role: "user", content: `${site}Text:\n<<<\n${text.trim()}\n>>>` },
  ];
}

/** Output budget and context for a text of this size (bigger than for a single action). */
export function draftBudget(text: string, current: { maxTokens?: number; contextLength?: number }) {
  const maxTokens = Math.max(current.maxTokens ?? 0, 6144);
  const promptTokens = Math.ceil((SYSTEM.length + text.length) / 3.5) + 200;
  const needed = Math.ceil((promptTokens + maxTokens) / 4096) * 4096;
  return {
    maxTokens,
    // Only used by Ollama, which otherwise cuts the prompt silently.
    contextLength: Math.min(Math.max(current.contextLength ?? 8192, needed), 65536),
    timeoutMs: 300_000,
  };
}

const SECRET_NAME = /pass|secret|token|key|pin|otp|cvv|cvc|card|iban/i;
const PLACEHOLDER_LOOSE = /\{\{\s*([^{}]+?)\s*\}\}/g;

function varName(raw: string): string {
  let n = raw.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!n) n = "VALUE";
  if (/^[0-9]/.test(n)) n = `_${n}`;
  return n;
}

function toBaseURL(raw: string | null | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (!u.hostname.includes(".") && u.hostname !== "localhost") return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

export function normalizeDraft(reply: DraftReply): StepDraft {
  const declared = new Map<string, DraftVariable>();
  for (const v of reply.variables ?? []) {
    const name = varName(v.name.replace(/^\{\{|\}\}$/g, ""));
    if (declared.has(name)) continue;
    const value = v.value?.trim();
    declared.set(name, {
      name,
      secret: v.secret ?? SECRET_NAME.test(name),
      ...(value && !/^\{\{.*\}\}$/.test(value) ? { value } : {}),
    });
  }

  let steps = reply.steps
    .map((s) => stripListMarker(s.replace(/\s+/g, " ")))
    .filter(Boolean)
    .map((s) => s.replace(PLACEHOLDER_LOOSE, (_, n: string) => `{{${varName(n)}}}`));

  // A value the model listed but also left in a step goes back behind its placeholder.
  for (const v of declared.values()) {
    if (!v.value || v.value.length < 3) continue;
    steps = steps.map((s) => s.split(v.value!).join(`{{${v.name}}}`));
  }

  const used = [...new Set(steps.flatMap((s) => [...s.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)].map((m) => m[1]!)))];
  const variables = used.map((n) => declared.get(n) ?? { name: n, secret: SECRET_NAME.test(n) });

  const name = reply.name?.trim().replace(/\s+/g, " ").slice(0, 80);
  return {
    ...(name ? { name } : {}),
    ...(toBaseURL(reply.baseURL) ? { baseURL: toBaseURL(reply.baseURL) } : {}),
    steps,
    variables,
    skipped: (reply.skipped ?? []).map((s) => s.trim()).filter(Boolean),
  };
}

/** `signal` cancels the request to the model, even mid-reply. */
export async function draftSteps(model: LlmDecisionModel, text: string, baseURL?: string, signal?: AbortSignal): Promise<StepDraft> {
  const { value } = await model.askJson(
    draftMessages(text, baseURL),
    DraftReplySchema,
    { name: "test_steps", what: "list of steps", retryHint: "with the test's steps" },
    undefined,
    signal,
  );
  const draft = normalizeDraft(value);
  if (!draft.steps.length) throw new Error("the model returned no steps");
  return draft;
}
