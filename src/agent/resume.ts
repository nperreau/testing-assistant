/**
 * Resuming a run that didn't complete: which of its steps can be replayed instead of explored again.
 *
 * Built from the run's events, not its trace: a run that ended with an error has no trace, but
 * its events still hold every action it recorded and which steps passed.
 */
import type { TraceAction } from "../trace/trace.schema.ts";
import type { ExploreEvent } from "./explore.ts";

export interface ResumableStep {
  id: string;
  text: string;
  actions: TraceAction[];
}

/**
 * The earlier run's passed steps that the test still starts with: from step 1, as long as each one
 * passed in that run and has the same id and text in the test now. Stops at the first that
 * doesn't, so a reworded or inserted step is explored again, with everything after it.
 */
export function resumableSteps(events: readonly ExploreEvent[], testSteps: readonly { id: string; text: string }[]): ResumableStep[] {
  const removed = new Set(events.flatMap((e) => (e.type === "action-removed" ? [e.actionId] : [])));
  const ran = new Map<string, { text: string; actions: TraceAction[]; passed: boolean }>();
  for (const e of events) {
    if (e.type === "step-started") ran.set(e.stepId, { text: e.text, actions: [], passed: false });
    else if (e.type === "action" && !removed.has(e.actionId)) ran.get(e.stepId)?.actions.push(e.trace);
    else if (e.type === "step-finished") {
      const s = ran.get(e.stepId);
      if (s) s.passed = e.status === "passed";
    }
  }
  const out: ResumableStep[] = [];
  for (const step of testSteps) {
    const r = ran.get(step.id);
    if (!r?.passed || r.text !== step.text) break;
    out.push({ id: step.id, text: step.text, actions: r.actions });
  }
  return out;
}
