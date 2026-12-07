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
