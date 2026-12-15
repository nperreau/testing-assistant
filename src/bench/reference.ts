/**
 * The reference model: answers every decision from the case's golden, resolving bench ids to
 * snapshot refs on the live page. Two uses:
 *  - self-check: it must score 100% end-to-end, which proves the cases and the scoring are right;
 *  - recording decision points (situation + every acceptable answer) for the offline decision bench.
 */
import type { Page } from "playwright";
import type { Decision } from "../agent/actions.schema.ts";
import type { PromptState } from "../agent/prompt.ts";
import { refLocator } from "../browser/refs.ts";
import type { Snapshot } from "../browser/snapshot.ts";
import type { DecisionModel, DecisionRequest, DecisionResult } from "../llm/types.ts";
import type { GoldenAction, GoldenStep } from "./golden.ts";

/** One acceptable answer at a decision point. `refs` empty = a text-only assertion is expected. */
export type Acceptable =
  | { action: "done" }
  | { action: "goto"; url: string }
  | { action: "click"; refs: string[] }
  | { action: "fill"; refs: string[]; value: string }
  | { action: "select"; refs: string[]; option: string }
  | { action: "check"; refs: string[]; checked: boolean }
  | { action: "press"; refs: string[]; key: string }
  | { action: "assert"; refs: string[]; kinds?: string[]; expected?: string };

export interface DecisionPoint {
  case: string;
  stepId: string;
  /** Decision number within the step (0-based). */
  index: number;
  input: PromptState;
  acceptable: Acceptable[];
}

/** bench id → refs (several elements may share one only by mistake; keep all). */
export async function benchIdsToRefs(page: Page, snap: Snapshot): Promise<Map<string, string[]>> {
  const refs = [...snap.byRef.keys()];
  const ids = await Promise.all(
    refs.map((r) =>
      refLocator(page, r)
        .evaluate((el) => el.getAttribute("data-bench-id"), undefined, { timeout: 1000 })
        .catch(() => null),
    ),
  );
  const map = new Map<string, string[]>();
  ids.forEach((id, i) => {
    if (id) map.set(id, [...(map.get(id) ?? []), refs[i]!]);
  });
  return map;
}

function toAcceptable(g: GoldenAction, refsOf: (ids?: string[]) => string[]): Acceptable {
  switch (g.type) {
    case "goto":
      return { action: "goto", url: g.url };
    case "click":
      return { action: "click", refs: refsOf(g.target) };
    case "fill":
      return { action: "fill", refs: refsOf(g.target), value: g.value };
    case "select":
      return { action: "select", refs: refsOf(g.target), option: g.option };
    case "check":
      return { action: "check", refs: refsOf(g.target), checked: g.checked };
    case "press":
      return { action: "press", refs: refsOf(g.target), key: g.key };
    case "assert":
      return { action: "assert", refs: refsOf(g.target), kinds: g.kinds, expected: g.expected };
  }
}

function toDecision(a: Acceptable): Decision {
  switch (a.action) {
    case "done":
      return { action: "done" };
    case "goto":
      return { action: "goto", url: a.url };
    case "click":
      return { action: "click", ref: a.refs[0]! };
    case "fill":
      return { action: "fill", ref: a.refs[0]!, value: a.value };
    case "select":
      return { action: "select", ref: a.refs[0]!, option: a.option };
    case "check":
      return { action: "check", ref: a.refs[0]!, checked: a.checked };
    case "press":
      return { action: "press", key: a.key, ref: a.refs[0] };
    case "assert": {
      const kind = (a.kinds?.[0] ?? "visible") as "visible";
      // Target not on the page yet (slow content): assert on the text instead.
      return a.refs[0] ? { action: "assert", kind, ref: a.refs[0], expected: a.expected } : { action: "assert", kind: "visible", expected: a.expected };
    }
  }
}

export class ReferenceModel implements DecisionModel {
  readonly id = "reference";
  readonly requireReason = false;
  private readonly progress = new Map<string, { done: number; calls: number }>();

  constructor(
    private readonly caseId: string,
    private readonly golden: Record<string, GoldenStep>,
    private readonly onPoint?: (p: DecisionPoint) => void,
  ) {}

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const started = Date.now();
    const { stepId, snapshot, page, input } = req.context;
    if (!page) throw new Error("the reference model needs the live page");
    const groups = this.golden[stepId] ?? [];
    const st = this.progress.get(stepId) ?? { done: 0, calls: 0 };
    this.progress.set(stepId, st);

    // Which group are we in, and which of its actions are left? (Emitted in listed order.)
    let before = 0;
    let remaining: GoldenAction[] = [];
    for (const g of groups) {
      if (st.done < before + g.length) {
        remaining = g.slice(st.done - before);
        break;
      }
      before += g.length;
    }

    let acceptable: Acceptable[];
    if (remaining.length === 0) {
      acceptable = [{ action: "done" }];
    } else {
      const map = await benchIdsToRefs(page, snapshot);
      const refsOf = (ids?: string[]) => (ids ?? []).flatMap((id) => map.get(id) ?? []);
      acceptable = remaining.map((g) => toAcceptable(g, refsOf));
      const first = acceptable[0]!;
      if ("refs" in first && first.refs.length === 0 && first.action !== "assert") {
        throw new Error(`${this.caseId} ${stepId}: golden target ${describeTargets(remaining[0]!)} is not on the page`);
      }
    }

    if (input) this.onPoint?.({ case: this.caseId, stepId, index: st.calls, input, acceptable });
    st.calls++;
    const decision = toDecision(acceptable[0]!);
    if (decision.action !== "done") st.done++;
    const raw = JSON.stringify(decision);
    return { decision: req.schema.parse(decision), attempts: [{ raw }], latencyMs: Date.now() - started };
  }
}

function describeTargets(g: GoldenAction): string {
  return "target" in g && g.target ? g.target.join("|") : g.type;
}

// ---------- scoring one decision against the acceptable answers ----------

export type DecisionOutcome = "correct" | "overshoot" | "premature-done" | "gave-up" | "wrong";

const norm = (s: string) => s.toLowerCase().replace(/["'“”]/g, "").replace(/\s+/g, " ").trim();
const agrees = (a: string, b: string) => {
  const x = norm(a);
  const y = norm(b);
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
};
const pathOf = (u: string) => {
  const p = new URL(u, "http://x").pathname;
  return p.length > 1 ? p.replace(/\/$/, "") : p;
};

/**
 * Whether a click on `ref` leaves its box ticked, from the snapshot the decision was made on: the
 * explorer records such a click as a check with that state. Undefined when the snapshot can't say.
 */
function clickLeavesChecked(ref: string, snapshot: string | undefined): boolean | undefined {
  const line = snapshot?.split("\n").find((l) => l.includes(`[ref=${ref}]`));
  if (!line || !/^\s*- (checkbox|radio|switch|menuitemcheckbox|menuitemradio)\b/.test(line)) return undefined;
  if (line.includes("[checked=mixed]")) return undefined;
  const ticked = line.includes("[checked]");
  return /^\s*- (radio|menuitemradio)\b/.test(line) ? true : !ticked;
}

function matches(d: Decision, a: Acceptable, snapshot?: string): boolean {
  const refOk = (ref: string | undefined, refs: string[]) => ref !== undefined && refs.includes(ref);
  if (a.action === "check" && d.action === "click" && refOk(d.ref, a.refs)) return clickLeavesChecked(d.ref, snapshot) === a.checked;
  if (d.action !== a.action) return false;
  switch (a.action) {
    case "done":
      return true;
    case "goto":
      return d.action === "goto" && pathOf(d.url) === pathOf(a.url);
    case "click":
      return d.action === "click" && refOk(d.ref, a.refs);
    case "fill":
      return d.action === "fill" && refOk(d.ref, a.refs) && d.value.trim() === a.value.trim();
    case "select":
      return d.action === "select" && refOk(d.ref, a.refs) && norm(d.option) === norm(a.option);
    case "check":
      return d.action === "check" && refOk(d.ref, a.refs) && d.checked === a.checked;
    case "press":
      return d.action === "press" && norm(d.key) === norm(a.key) && (a.refs.length === 0 || refOk(d.ref, a.refs));
    case "assert": {
      if (d.action !== "assert") return false;
      if (a.kinds && !a.kinds.includes(d.kind)) return false;
      const textOk = !a.expected || !d.expected || agrees(a.expected, d.expected);
      if (d.ref !== undefined) return a.refs.includes(d.ref) && textOk;
      // A text-only assertion is fine when it names the expected text.
      return !!a.expected && !!d.expected && agrees(a.expected, d.expected);
    }
  }
}

/** `snapshot`: the page text the decision was made on (a click on a box counts as the check it records). */
export function scoreDecision(d: Decision, acceptable: Acceptable[], snapshot?: string): DecisionOutcome {
  const expectsDone = acceptable.length === 1 && acceptable[0]!.action === "done";
  if (d.action === "fail") return "gave-up";
  if (expectsDone) return d.action === "done" ? "correct" : "overshoot";
  if (d.action === "done") return "premature-done";
  return acceptable.some((a) => matches(d, a, snapshot)) ? "correct" : "wrong";
}
