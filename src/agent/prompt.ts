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
  stepText: string;
  /** All step texts of the test and the index of the current one, so the model knows what comes later. */
  allSteps?: string[];
  currentStep?: number;
  variables: string[];
  /** One line per action already done in this step, e.g. `fill textbox "Email" = {{EMAIL}}`. */
  done: string[];
  lastError?: string;
  snapshot: string;
  requireReason?: boolean;
}

/** Everything about the situation, without the prompt variant's system text and settings. */
export type PromptState = Omit<PromptInput, "system" | "requireReason">;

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
    `URL: ${p.url}`,
    `Title: ${p.title}`,
    "",
    "Page:",
    p.snapshot,
    "",
    ...plan,
    `Variables: ${p.variables.length ? p.variables.map((v) => `{{${v}}}`).join(", ") : "none"}`,
    `Last error: ${p.lastError ?? "none"}`,
    "",
    `Current step: ${p.stepText}`,
    "Already done for this step:",
    p.done.length ? p.done.map((d) => `- ${d}`).join("\n") : "- nothing yet",
    "",
    p.done.length
      ? `Does "Already done" complete the current step ("${p.stepText}")? If yes, reply {"action":"done"}. ` +
        "If not, reply with the one next action for this step only."
      : "Reply with the first action for the current step (one JSON object).",
  ];
  if (p.requireReason) {
    parts.push('Start the JSON with "reason": first say whether the current step is already complete, then why you choose this action.');
  }
  return [
    { role: "system", content: p.system },
    { role: "user", content: parts.join("\n") },
  ];
}
