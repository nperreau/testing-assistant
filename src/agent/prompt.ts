/**
 * Builds the messages for one decision. The system prompt is a fixed, versioned file so local
 * servers can reuse their prompt cache across calls.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChatMessage } from "../llm/types.ts";

const PROMPTS_DIR = new URL("../../prompts/", import.meta.url);

export function loadSystemPrompt(variant: string): string {
  return readFileSync(fileURLToPath(new URL(`${variant}.md`, PROMPTS_DIR)), "utf8").trim();
}

export interface PromptInput {
  system: string;
  url: string;
  title: string;
  /** The test's site (baseURL): where a goto with a path goes. */
  site?: string;
  stepText: string;
  /** All step texts of the test and the index of the current one, so the model knows what comes later. */
  allSteps?: string[];
  currentStep?: number;
  variables: string[];
  /** One line per action already done in this step, e.g. `fill textbox "Email" = {{EMAIL}}`. */
  done: string[];
  /**
   * Attempts for this step that failed since the last action that worked, one line each with why,
   * e.g. `assert visible "Save" → no element contains the text "Save"`. Without this list the model
   * only sees the latest error and goes back and forth between two failing attempts.
   */
  failed?: string[];
  lastError?: string;
  snapshot: string;
  /** The step may use another language or wording than the page: say so right under the step. */
  translate?: boolean;
  requireReason?: boolean;
  /**
   * Vision models: "attached" = a screenshot of the page goes with this message (the caller adds
   * it); "on-request" = the model may ask for one. Absent: no screenshots.
   */
  screenshot?: "attached" | "on-request";
  /** A person watches the run: the model may ask them to do the next action ({"action":"help"}). */
  help?: boolean;
}

export const TRANSLATE_NOTE =
  "The step may name things in another language or with other words than the page. " +
  "Find the element on the page that matches; to check a text, use the element's ref or the text exactly as the page shows it, not the step's words.";

export const SCREENSHOT_ATTACHED_NOTE =
  "The attached screenshot shows the visible part of the page. Use it to see what the page looks like; act only on refs from the page text above. " +
  "Grey boxes on it hide secret values.";

export const SCREENSHOT_ON_REQUEST_NOTE =
  'If the page text is not enough to decide (icons without names, pictures, where things are on screen), you may reply {"action":"screenshot"} ' +
  "once to see the visible part of the page first.";

/** Repeated right after the question: small models weigh the end of the prompt most. */
export const SCREENSHOT_ASK_HINT = 'If you need to see the page to decide, reply {"action":"screenshot"} instead.';

export const HELP_NOTE =
  'A person is watching this run. If you can\'t work out how to do the current step (the element it needs isn\'t on the page, or you can\'t tell which one it is), ' +
  'reply {"action":"help","question":"..."} instead of guessing: they will do the next action, then you go on.';

/** The follow-up to {"action":"screenshot"}, with the picture (or without it, when none could be taken). */
export const SCREENSHOT_REPLY = "Here is the screenshot of the visible part of the page. Act only on refs from the page text. Reply with the next action (one JSON object).";
export const SCREENSHOT_UNAVAILABLE = "No screenshot can be taken of this page. Reply with the next action from the page text (one JSON object).";

/** Everything about the situation, without the prompt variant's system text and settings. */
export type PromptState = Omit<PromptInput, "system" | "requireReason" | "screenshot" | "help">;

/** What a goto with a path does, shown with the real address: models guess less with an example. */
export function siteLine(site: string): string {
  const base = site.endsWith("/") ? site : `${site}/`;
  const example = URL.canParse("/login", base) ? new URL("/login", base).href : undefined;
  return `Site: ${site}${example ? ` (a goto with a path opens it on this site: "/login" opens ${example})` : ""}`;
}

/** The URL line; a blank page is said to be one, so the model doesn't take it for a broken site. */
export function urlLine(url: string): string {
  return url === "about:blank" ? "URL: about:blank (an empty page: no site is open yet)" : `URL: ${url}`;
}

export function buildMessages(p: PromptInput): ChatMessage[] {
  const plan =
    p.allSteps && p.currentStep !== undefined
      ? [
          "Test steps:",
          ...p.allSteps.map((s, i) =>
            i < p.currentStep! ? `  ${i + 1}. (done) ${s}` : i === p.currentStep ? `  ${i + 1}. >>> CURRENT: ${s}` : `  ${i + 1}. (later, not now) ${s}`,
          ),
          "",
        ]
      : [];
  // Order matters for small models: the page first, then the state of the current step, then the
  // question. The "is it done already?" check sits right before the answer.
  const parts = [
    urlLine(p.url),
    ...(p.site ? [siteLine(p.site)] : []),
    `Title: ${p.title}`,
    "",
    "Page:",
    p.snapshot,
    "",
    ...(p.screenshot === "attached" ? [SCREENSHOT_ATTACHED_NOTE, ""] : p.screenshot === "on-request" ? [SCREENSHOT_ON_REQUEST_NOTE, ""] : []),
    ...(p.help ? [HELP_NOTE, ""] : []),
    ...plan,
    `Variables: ${p.variables.length ? p.variables.map((v) => `{{${v}}}`).join(", ") : "none"}`,
    `Last error: ${p.lastError ?? "none"}`,
    "",
    `Current step: ${p.stepText}`,
    ...(p.translate ? [TRANSLATE_NOTE] : []),
    "Already done for this step:",
    p.done.length ? p.done.map((d) => `- ${d}`).join("\n") : "- nothing yet",
    ...(p.failed?.length ? ["Tried for this step and didn't work (don't repeat these):", ...p.failed.map((f) => `- ${f}`)] : []),
    "",
    p.done.length
      ? `Does "Already done" complete the current step ("${p.stepText}")? If yes, reply {"action":"done"}. ` +
        "If not, reply with the one next action for this step only."
      : p.failed?.length
        ? `Reply with a different action for the current step, ${p.help ? `{"action":"help","question":"..."} to ask the person, ` : ""}` +
          `or {"action":"fail","reason":"..."} if it can't be done on this page.`
        : "Reply with the first action for the current step (one JSON object).",
    // Only in the first message of a decision: once the model has asked, it gets the picture and
    // a follow-up message without this offer.
    ...(p.screenshot === "on-request" ? [SCREENSHOT_ASK_HINT] : []),
  ];
  if (p.requireReason) {
    parts.push('Start the JSON with "reason": first say whether the current step is already complete, then why you choose this action.');
  }
  return [
    { role: "system", content: p.system },
    { role: "user", content: parts.join("\n") },
  ];
}
