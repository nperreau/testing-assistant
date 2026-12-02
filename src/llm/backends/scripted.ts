/**
 * A fake model that replays a fixed list of decisions per step.
 * Tests the whole harness with no LLM, so failures with real models belong to the model.
 *
 * Decisions may name their element by role and name instead of a ref, because refs change
 * between page loads:
 *
 *   { "steps": {
 *       "s2": [
 *         { "action": "fill", "target": { "role": "textbox", "name": "Email" }, "value": "{{EMAIL}}" },
 *         { "action": "click", "target": { "role": "button", "name": "Delete", "inRow": "Bob" } },
 *         { "action": "done" } ] } }
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ancestors, walk, type Snapshot, type SnapNode } from "../../browser/snapshot.ts";
import type { DecisionModel, DecisionRequest, DecisionResult } from "../types.ts";
import { ModelError } from "../types.ts";

const ScriptTarget = z.object({
  role: z.string(),
  name: z.string().optional(),
  /** Only elements inside a table row whose first cell has this text. */
  inRow: z.string().optional(),
});

const ScriptFile = z.object({
  steps: z.record(z.string(), z.array(z.looseObject({ action: z.string(), target: ScriptTarget.optional() }))),
});

type ScriptTarget = z.infer<typeof ScriptTarget>;

function findRef(snap: Snapshot, t: ScriptTarget): string | undefined {
  const matches: SnapNode[] = [];
  for (const n of walk(snap.roots)) {
    if (!n.ref || n.role !== t.role) continue;
    if (t.name !== undefined && n.name !== t.name) continue;
    if (t.inRow !== undefined) {
      const row = ancestors(n).find((a) => a.role === "row");
      const first = row?.children.find((c) => c.role === "cell" || c.role === "gridcell");
      if ((first?.name ?? first?.value) !== t.inRow) continue;
    }
    matches.push(n);
  }
  return matches[0]?.ref;
}

export class ScriptedModel implements DecisionModel {
  readonly id: string;
  readonly requireReason = false;
  private readonly script: z.infer<typeof ScriptFile>;
  private readonly cursor = new Map<string, number>();

  constructor(path: string) {
    this.id = `scripted:${path}`;
    this.script = ScriptFile.parse(JSON.parse(readFileSync(path, "utf8")));
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const started = Date.now();
    const { stepId, snapshot } = req.context;
    const list = this.script.steps[stepId] ?? [];
    const i = this.cursor.get(stepId) ?? 0;
    this.cursor.set(stepId, i + 1);

    const entry = list[i];
    const out: Record<string, unknown> = entry
      ? { ...entry }
      : { action: "fail", reason: `scripted decisions for ${stepId} are exhausted` };

    if (out.target) {
      const t = out.target as ScriptTarget;
      delete out.target;
      const ref = findRef(snapshot, t);
      // An unknown ref is passed through on purpose: the harness must reject it.
      out.ref = ref ?? `missing(${t.role} ${t.name ?? ""})`;
    }

    const raw = JSON.stringify(out);
    const parsed = req.schema.safeParse(out);
    if (!parsed.success) throw new ModelError(`scripted decision is invalid: ${parsed.error.message}`, [{ raw }]);
    return { decision: parsed.data, attempts: [{ raw }], latencyMs: Date.now() - started };
  }
}
