/**
 * Decision log: one JSONL line per model call. Everything passes through the run's Redactor.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Redactor } from "../redact.ts";
import type { ChatMessage, DecisionAttempt } from "./types.ts";

export interface DecisionLogEntry {
  ts: string;
  runId: string;
  stepId: string;
  turn: number;
  model: string;
  /** Only for deciders that use a prompt. */
  promptVariant?: string;
  messages: ChatMessage[];
  attempts: DecisionAttempt[];
  decision?: unknown;
  error?: string;
  latencyMs: number;
  usage?: unknown;
  /** The AI handed this decision to the person: `decision` is theirs. */
  decidedBy?: "human";
  /** Why the person was asked (trigger, the AI's question or reason, or what kept failing) and the AI's own reply, if it made one. */
  help?: { trigger: string; message: string; aiReply?: unknown };
}

export class DecisionLog {
  constructor(
    readonly path: string,
    private readonly redactor: Redactor,
  ) {
    mkdirSync(dirname(path), { recursive: true });
  }

  write(entry: DecisionLogEntry) {
    appendFileSync(this.path, this.redactor.redact(JSON.stringify(entry)) + "\n");
  }
}
