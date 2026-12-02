/**
 * Turns benchmark results into numbers and a Markdown report.
 */
import type { CaseRun, PointResult } from "./run.ts";

const pct = (n: number, d: number) => (d === 0 ? "–" : `${Math.round((100 * n) / d)}%`);
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const fmt = (x: number, digits = 1) => (Number.isFinite(x) ? x.toFixed(digits) : "–");

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

const label = (r: { model: string; prompt: string; requireReason: boolean }) =>
  `${r.model} · ${r.prompt}${r.requireReason ? " · reason" : ""}`;

// ======================= e2e =======================

export interface E2ESummary {
  label: string;
  runs: number;
  casesPassed: number;
  steps: number;
  stepsCorrect: number;
  overshoot: number;
  wrong: number;
  missing: number;
  explorerFailed: number;
  decisions: number;
  firstTryValid: number;
  retriesPerDecision: number;
  rejectionsPerStep: number;
  actions: number;
  fragile: number;
  locatorKinds: Record<string, number>;
  medianDecisionSec: number;
  avgPromptTokens: number;
  totalSec: number;
  errors: number;
}

export function summarizeE2E(runs: CaseRun[]): E2ESummary[] {
  return [...groupBy(runs, label)].map(([lbl, rs]) => {
    const steps = rs.flatMap((r) => r.steps);
    const ran = steps.filter((s) => s.explorer !== "not-run");
    const d = rs.map((r) => r.decisions);
    const kinds: Record<string, number> = {};
    for (const r of rs) for (const [k, v] of Object.entries(r.locatorKinds)) kinds[k] = (kinds[k] ?? 0) + v;
    const decisions = d.reduce((n, x) => n + x.count, 0);
    return {
      label: lbl,
      runs: rs.length,
      casesPassed: rs.filter((r) => r.passed).length,
      steps: steps.length,
      stepsCorrect: steps.filter((s) => s.correct).length,
      overshoot: steps.filter((s) => s.reason === "extra").length,
      wrong: steps.filter((s) => s.reason === "wrong").length,
      missing: steps.filter((s) => s.reason === "missing").length,
      explorerFailed: steps.filter((s) => s.reason === "explorer-failed").length,
      decisions,
      firstTryValid: d.reduce((n, x) => n + x.firstTryValid, 0),
      retriesPerDecision: decisions ? (d.reduce((n, x) => n + x.attempts, 0) - decisions) / decisions : NaN,
      rejectionsPerStep: ran.length ? rs.reduce((n, r) => n + r.rejections, 0) / ran.length : NaN,
      actions: rs.reduce((n, r) => n + r.actions, 0),
      fragile: rs.reduce((n, r) => n + r.fragile, 0),
      locatorKinds: kinds,
      medianDecisionSec: median(d.flatMap((x) => x.latencyMs)) / 1000,
      avgPromptTokens: avg(d.flatMap((x) => x.promptTokens)),
      totalSec: rs.reduce((n, r) => n + r.durationMs, 0) / 1000,
      errors: rs.filter((r) => r.error).length,
    };
  });
}

export function e2eReport(runs: CaseRun[], meta: { started: string; cases: { id: string; difficulty: number; tags: string[] }[]; runsPerCase: number }): string {
  const sums = summarizeE2E(runs);
  const out: string[] = [];
  out.push(`# Benchmark: end-to-end`, "");
  out.push(`${meta.started} · ${meta.cases.length} cases · ${meta.runsPerCase} run(s) per case`, "");
  out.push(
    "A case passes when every step does exactly what its golden says (no missing, wrong or extra actions) and the replay passes.",
    "",
  );

  out.push("## Summary", "");
  out.push("| Model · prompt | Cases passed | Steps correct | Extra actions | Wrong | Missing | Step failed | Valid JSON 1st try | Retries / decision | Rejections / step | Fragile locators | s / decision (median) | Prompt tokens / decision | Time |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    out.push(
      `| ${s.label} | ${s.casesPassed}/${s.runs} (${pct(s.casesPassed, s.runs)}) | ${pct(s.stepsCorrect, s.steps)} | ${s.overshoot} | ${s.wrong} | ${s.missing} | ${s.explorerFailed} | ` +
        `${pct(s.firstTryValid, s.decisions)} | ${fmt(s.retriesPerDecision, 2)} | ${fmt(s.rejectionsPerStep, 2)} | ${pct(s.fragile, s.actions)} | ` +
        `${fmt(s.medianDecisionSec)} | ${fmt(s.avgPromptTokens, 0)} | ${fmt(s.totalSec, 0)} s |`,
    );
  }
  out.push("");
  out.push("Locator kinds used: " + sums.map((s) => `${s.label}: ${Object.entries(s.locatorKinds).map(([k, v]) => `${k} ${v}`).join(", ") || "–"}`).join(" · "), "");

  out.push("## Cases", "", "Passed runs / runs.", "");
  const labels = sums.map((s) => s.label);
  out.push(`| Case | Difficulty | Tags | ${labels.join(" | ")} |`);
  out.push(`|---|---|---|${labels.map(() => "---").join("|")}|`);
  for (const c of meta.cases) {
    const cells = labels.map((l) => {
      const rs = runs.filter((r) => r.case === c.id && label(r) === l);
      const p = rs.filter((r) => r.passed).length;
      return `${p === rs.length && rs.length ? "✓" : p === 0 ? "✗" : "~"} ${p}/${rs.length}`;
    });
    out.push(`| ${c.id} | ${c.difficulty} | ${c.tags.join(", ")} | ${cells.join(" | ")} |`);
  }
  out.push("");

  const failures = runs.filter((r) => !r.passed);
  if (failures.length) {
    out.push("## Failures", "");
    for (const r of failures) {
      out.push(`- **${label(r)}** · ${r.case} #${r.run}${r.error ? `: error: ${r.error.split("\n")[0]}` : ""}`);
      for (const s of r.steps.filter((x) => !x.correct && x.reason !== "not-run")) {
        out.push(`  - ${s.id} (${s.reason}): ${(s.detail ?? "").split("\n")[0]}`);
      }
      if (r.replayPassed === false) out.push("  - replay failed");
    }
    out.push("");
  }
  return out.join("\n");
}

// ======================= decisions =======================

export interface DecisionSummary {
  label: string;
  total: number;
  correct: number;
  actionPoints: number;
  actionCorrect: number;
  donePoints: number;
  doneCorrect: number;
  overshoot: number;
  prematureDone: number;
  gaveUp: number;
  wrong: number;
  invalid: number;
  firstTryValid: number;
  medianSec: number;
  avgPromptTokens: number;
}

export function summarizeDecisions(results: PointResult[]): DecisionSummary[] {
  return [...groupBy(results, label)].map(([lbl, rs]) => {
    const act = rs.filter((r) => r.expected === "action");
    const done = rs.filter((r) => r.expected === "done");
    const count = (o: string) => rs.filter((r) => r.outcome === o).length;
    return {
      label: lbl,
      total: rs.length,
      correct: count("correct"),
      actionPoints: act.length,
      actionCorrect: act.filter((r) => r.outcome === "correct").length,
      donePoints: done.length,
      doneCorrect: done.filter((r) => r.outcome === "correct").length,
      overshoot: count("overshoot"),
      prematureDone: count("premature-done"),
      gaveUp: count("gave-up"),
      wrong: count("wrong"),
      invalid: count("invalid"),
      firstTryValid: rs.filter((r) => r.outcome !== "invalid" && r.attempts === 1).length,
      medianSec: median(rs.map((r) => r.latencyMs).filter((x) => x > 0)) / 1000,
      avgPromptTokens: avg(rs.map((r) => r.promptTokens ?? NaN).filter(Number.isFinite)),
    };
  });
}

export function decisionsReport(results: PointResult[], meta: { started: string; points: number; runs: number }): string {
  const sums = summarizeDecisions(results);
  const out: string[] = [];
  out.push(`# Benchmark: decisions`, "");
  out.push(`${meta.started} · ${meta.points} recorded decision points · ${meta.runs} run(s)`, "");
  out.push(
    "Each decision point is a recorded situation (page, step, what was already done) with every acceptable answer. " +
      "\"Stops correctly\" = answering `done` exactly when the step is complete; \"extra action\" = acting when it was already complete.",
    "",
  );
  out.push("## Summary", "");
  out.push("| Model · prompt | Correct | Next action right | Stops correctly | Extra action | Stopped too early | Gave up | Wrong action | Invalid output | Valid JSON 1st try | s / decision (median) | Prompt tokens |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    out.push(
      `| ${s.label} | ${pct(s.correct, s.total)} | ${pct(s.actionCorrect, s.actionPoints)} | ${pct(s.doneCorrect, s.donePoints)} | ${s.overshoot} | ${s.prematureDone} | ${s.gaveUp} | ${s.wrong} | ${s.invalid} | ` +
        `${pct(s.firstTryValid, s.total)} | ${fmt(s.medianSec, 2)} | ${fmt(s.avgPromptTokens, 0)} |`,
    );
  }
  out.push("");

  out.push("## By case", "", "Correct decisions / decision points.", "");
  const labels = sums.map((s) => s.label);
  const cases = [...new Set(results.map((r) => r.case))];
  out.push(`| Case | ${labels.join(" | ")} |`);
  out.push(`|---|${labels.map(() => "---").join("|")}|`);
  for (const c of cases) {
    const cells = labels.map((l) => {
      const rs = results.filter((r) => r.case === c && label(r) === l);
      return `${rs.filter((r) => r.outcome === "correct").length}/${rs.length}`;
    });
    out.push(`| ${c} | ${cells.join(" | ")} |`);
  }
  out.push("");

  const misses = results.filter((r) => r.outcome !== "correct");
  if (misses.length) {
    out.push("## Misses", "");
    for (const r of misses.slice(0, 200)) {
      out.push(`- **${label(r)}** · ${r.case} ${r.stepId} #${r.index} (expected ${r.expected}): ${r.outcome}: \`${(r.answer ?? "").slice(0, 140)}\``);
    }
    if (misses.length > 200) out.push(`- … ${misses.length - 200} more`);
    out.push("");
  }
  return out.join("\n");
}
