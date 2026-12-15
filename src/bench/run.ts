/**
 * Benchmark runners.
 *
 *  e2e        full explorations on the fixture site, scored step by step against the goldens
 *  decisions  recorded decision points re-asked offline (no browser), scored per decision
 *  record     runs the reference model end-to-end and writes the decision points
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { startSite } from "../../bench/site/server.ts";
import { DecisionSchema, ReasonedDecisionSchema } from "../agent/actions.schema.ts";
import { AiDecider } from "../agent/ai-decider.ts";
import { explore } from "../agent/explore.ts";
import { buildMessages, loadSystemPrompt } from "../agent/prompt.ts";
import { ProviderError } from "../llm/backends/openai-compatible.ts";
import type { DecisionLogEntry } from "../llm/log.ts";
import { ModelError, type DecisionModel } from "../llm/types.ts";
import { loadTest, substituteDeep } from "../testfile.ts";
import { toPlaywright } from "../trace/locator.ts";
import type { Trace, TraceAction } from "../trace/trace.schema.ts";
import { matchStep, type BenchCase, type ObservedAction } from "./golden.ts";
import { ReferenceModel, scoreDecision, type DecisionOutcome, type DecisionPoint } from "./reference.ts";

export interface ModelSpec {
  label: string;
  /** A model for one case run. The reference model needs the case; LLMs ignore it. */
  make(c: BenchCase, onPoint?: (p: DecisionPoint) => void): DecisionModel;
}

export const REFERENCE: ModelSpec = {
  label: "reference",
  make: (c, onPoint) => new ReferenceModel(c.id, c.golden, onPoint),
};

export interface CommonOptions {
  models: ModelSpec[];
  prompts: string[];
  /** undefined = each model's own setting (config default otherwise). */
  requireReason?: boolean;
  defaultRequireReason: boolean;
  onProgress?: (line: string) => void;
}

const reasonFor = (o: CommonOptions, m: DecisionModel) => o.requireReason ?? m.requireReason ?? o.defaultRequireReason;

// ======================= end-to-end =======================

export interface E2EOptions extends CommonOptions {
  cases: BenchCase[];
  runs: number;
  channel?: string;
  outDir: string;
  maxSnapshotTokens?: number;
  maxActionsPerStep?: number;
  maxFailuresInARow?: number;
  navigationTimeout?: number;
  onPoint?: (p: DecisionPoint) => void;
}

export interface StepResult {
  id: string;
  explorer: "passed" | "failed" | "not-run";
  correct: boolean;
  reason?: "missing" | "wrong" | "extra" | "explorer-failed" | "not-run";
  detail?: string;
}

export interface DecisionStats {
  count: number;
  firstTryValid: number;
  attempts: number;
  invalid: number;
  latencyMs: number[];
  promptTokens: number[];
}

export interface CaseRun {
  model: string;
  prompt: string;
  requireReason: boolean;
  case: string;
  run: number;
  passed: boolean;
  status: Trace["status"] | "error";
  replayPassed: boolean | null;
  steps: StepResult[];
  actions: number;
  rejections: number;
  fragile: number;
  locatorKinds: Record<string, number>;
  decisions: DecisionStats;
  durationMs: number;
  error?: string;
}

/** data-bench-id of the element a trace action targets (closest tagged ancestor-or-self). */
async function benchIdOf(page: Page, action: TraceAction, values: Record<string, string>): Promise<string | null> {
  if (!("target" in action) || !action.target) return null;
  const loc = toPlaywright(page, substituteDeep(action.target.locator, values)).first();
  return loc
    .evaluate((el) => el.closest("[data-bench-id]")?.getAttribute("data-bench-id") ?? null, undefined, { timeout: 2000 })
    .catch(() => null);
}

function observe(action: TraceAction, benchId: string | null): ObservedAction {
  const base = { type: action.type, ...("target" in action && action.target ? { benchId } : {}) };
  switch (action.type) {
    case "goto":
      return { ...base, url: action.url };
    case "fill":
      return { ...base, value: action.value };
    case "select":
      return { ...base, option: action.option };
    case "check":
      return { ...base, checked: action.checked };
    case "press":
      return { ...base, key: action.key };
    case "assert":
      return { ...base, kind: action.kind, expected: action.expected };
    default:
      return base;
  }
}

export function decisionStats(logPath: string): DecisionStats {
  const s: DecisionStats = { count: 0, firstTryValid: 0, attempts: 0, invalid: 0, latencyMs: [], promptTokens: [] };
  if (!existsSync(logPath)) return s;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as DecisionLogEntry & { usage?: { promptTokens?: number } };
    s.count++;
    s.attempts += e.attempts.length;
    if (e.error) s.invalid++;
    else if (e.attempts.length === 1) s.firstTryValid++;
    if (e.latencyMs) s.latencyMs.push(e.latencyMs);
    const pt = e.usage?.promptTokens;
    if (pt) s.promptTokens.push(pt / Math.max(1, e.attempts.length));
  }
  return s;
}

function locatorKind(action: TraceAction): string | undefined {
  if (!("target" in action) || !action.target) return undefined;
  const k = action.target.locator.kind;
  return k === "within" ? "scoped" : k;
}

export async function runE2E(opts: E2EOptions): Promise<CaseRun[]> {
  const site = await startSite();
  const out: CaseRun[] = [];
  const say = opts.onProgress ?? (() => {});
  try {
    for (const spec of opts.models) {
      let aborted: string | undefined;
      for (const prompt of opts.prompts) {
        for (const c of opts.cases) {
          for (let run = 1; run <= opts.runs; run++) {
            const model = spec.make(c, opts.onPoint);
            const requireReason = reasonFor(opts, model);
            const base = { model: spec.label, prompt, requireReason, case: c.id, run };
            if (aborted) {
              out.push(emptyRun(base, c, `skipped: ${aborted}`));
              continue;
            }
            site.reset();
            const test = loadTest(c.path, { baseURL: site.url });
            const benchIds = new Map<string, string | null>();
            const started = Date.now();
            try {
              const r = await explore({
                test,
                decider: new AiDecider(model, { promptVariant: prompt, requireReason }),
                channel: opts.channel,
                maxSnapshotTokens: opts.maxSnapshotTokens,
                maxActionsPerStep: opts.maxActionsPerStep,
                maxFailuresInARow: opts.maxFailuresInARow,
                navigationTimeout: opts.navigationTimeout,
                runsDir: join(opts.outDir, "runs", safe(spec.label), safe(prompt)),
                beforeAction: async (action, page) => {
                  benchIds.set(action.id, await benchIdOf(page, action, test.values));
                },
              });
              const steps: StepResult[] = r.trace.steps.map((s) => {
                const observed = s.actions.map((a) => observe(a, benchIds.get(a.id) ?? null));
                if (s.status === "not-run") return { id: s.id, explorer: s.status, correct: false, reason: "not-run" };
                const v = matchStep(c.golden[s.id]!, observed, site.url);
                // The golden verdict names the real problem (an overshoot usually ends as an explorer
                // failure at the action cap); "explorer-failed" is left for steps whose actions matched.
                if (!v.ok) {
                  const detail = s.status === "failed" ? `${v.detail} (step failed: ${s.failure})` : v.detail;
                  return { id: s.id, explorer: s.status, correct: false, reason: v.reason, detail };
                }
                if (s.status === "failed") {
                  return { id: s.id, explorer: s.status, correct: false, reason: "explorer-failed", detail: s.failure };
                }
                return { id: s.id, explorer: s.status, correct: true };
              });
              const actions = r.trace.steps.flatMap((s) => s.actions);
              const kinds: Record<string, number> = {};
              for (const a of actions) {
                const k = locatorKind(a);
                if (k) kinds[k] = (kinds[k] ?? 0) + 1;
              }
              const passed = steps.every((s) => s.correct) && r.trace.replay?.passed === true;
              out.push({
                ...base,
                passed,
                status: r.trace.status,
                replayPassed: r.trace.replay?.passed ?? null,
                steps,
                actions: r.stats.actions,
                rejections: r.stats.rejections,
                fragile: r.stats.fragileLocators,
                locatorKinds: kinds,
                decisions: decisionStats(r.logPath),
                durationMs: Date.now() - started,
              });
              const last = out.at(-1)!;
              const ok = last.steps.filter((s) => s.correct).length;
              say(
                `  ${last.passed ? "✓" : "✗"} ${spec.label} · ${prompt} · ${c.id} #${run}   ${ok}/${steps.length} steps   ` +
                  `${(last.durationMs / 1000).toFixed(1)} s${last.passed ? "" : `   ${firstProblem(last)}`}`,
              );
            } catch (e) {
              const msg = (e as Error).message;
              if (e instanceof ProviderError) aborted = msg;
              out.push({ ...emptyRun(base, c, msg), durationMs: Date.now() - started });
              say(`  ✗ ${spec.label} · ${prompt} · ${c.id} #${run}   error: ${msg.split("\n")[0]}`);
            }
          }
        }
      }
    }
  } finally {
    await site.close();
  }
  return out;
}

function emptyRun(base: Omit<CaseRun, "passed" | "status" | "replayPassed" | "steps" | "actions" | "rejections" | "fragile" | "locatorKinds" | "decisions" | "durationMs">, c: BenchCase, error: string): CaseRun {
  return {
    ...base,
    passed: false,
    status: "error",
    replayPassed: null,
    steps: Object.keys(c.golden).map((id) => ({ id, explorer: "not-run", correct: false, reason: "not-run" })),
    actions: 0,
    rejections: 0,
    fragile: 0,
    locatorKinds: {},
    decisions: { count: 0, firstTryValid: 0, attempts: 0, invalid: 0, latencyMs: [], promptTokens: [] },
    durationMs: 0,
    error,
  };
}

function firstProblem(r: CaseRun): string {
  const s = r.steps.find((x) => !x.correct);
  if (s) return `${s.id}: ${(s.detail ?? s.reason ?? "").split("\n")[0]}`;
  if (r.replayPassed === false) return "replay failed";
  return "";
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_");

// ======================= decision points =======================

export const DEFAULT_POINTS = "bench/decisions/points.jsonl";
/** The fixture site's address in recorded points (its real port changes on every start). */
export const RECORD_ORIGIN = "http://127.0.0.1:3000";

/** Runs the reference model on every case and writes the decision points (site origin normalised). */
export async function recordPoints(
  cases: BenchCase[],
  file: string,
  opts: { channel?: string; outDir: string; onProgress?: (l: string) => void },
): Promise<DecisionPoint[]> {
  const points: DecisionPoint[] = [];
  const runs = await runE2E({
    cases,
    models: [REFERENCE],
    prompts: ["v1"],
    runs: 1,
    channel: opts.channel,
    outDir: opts.outDir,
    defaultRequireReason: false,
    onProgress: opts.onProgress,
    onPoint: (p) => points.push(p),
  });
  const failed = runs.filter((r) => !r.passed);
  if (failed.length) {
    throw new Error(`the reference model failed on ${failed.map((r) => r.case).join(", ")}: fix the case or the golden before recording`);
  }
  mkdirSync(join(file, ".."), { recursive: true });
  // The fixture site listens on 127.0.0.1 with a random port; make points independent of it.
  const lines = points.map((p) => JSON.stringify(p).replace(/http:\/\/127\.0\.0\.1:\d+/g, RECORD_ORIGIN));
  writeFileSync(file, lines.join("\n") + "\n");
  return points;
}

export function loadPoints(file: string): DecisionPoint[] {
  if (!existsSync(file)) throw new Error(`${file} not found: run "explorer bench record" first`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as DecisionPoint);
}

export interface PointResult {
  model: string;
  prompt: string;
  requireReason: boolean;
  case: string;
  stepId: string;
  index: number;
  expected: "action" | "done";
  outcome: DecisionOutcome | "invalid";
  answer?: string;
  attempts: number;
  latencyMs: number;
  promptTokens?: number;
}

export async function runDecisions(points: DecisionPoint[], opts: CommonOptions & { runs: number }): Promise<PointResult[]> {
  const out: PointResult[] = [];
  const say = opts.onProgress ?? (() => {});
  for (const spec of opts.models) {
    if (spec.label === "reference") throw new Error("the reference model needs a live page; use it with --mode e2e");
    for (const prompt of opts.prompts) {
      const system = loadSystemPrompt(prompt);
      const model = spec.make({ id: "", path: "", name: "", difficulty: 1, tags: [], golden: {} });
      const requireReason = reasonFor(opts, model);
      const schema = requireReason ? ReasonedDecisionSchema : DecisionSchema;
      let correct = 0;
      let n = 0;
      for (let run = 1; run <= opts.runs; run++) {
        for (const p of points) {
          // Points recorded before the prompt showed the site don't have it: it was the fixture site.
          const messages = buildMessages({ system, requireReason, site: RECORD_ORIGIN, ...p.input });
          const expected = p.acceptable.length === 1 && p.acceptable[0]!.action === "done" ? "done" : "action";
          const base = { model: spec.label, prompt, requireReason, case: p.case, stepId: p.stepId, index: p.index, expected } as const;
          const emptySnap = { url: p.input.url, title: p.input.title, roots: [], byRef: new Map() };
          try {
            const r = await model.decide({
              messages,
              schema,
              context: { stepId: p.stepId, stepText: p.input.stepText, snapshot: emptySnap, input: p.input },
            });
            const outcome = scoreDecision(r.decision, p.acceptable, p.input.snapshot);
            out.push({
              ...base,
              outcome,
              answer: JSON.stringify(r.decision),
              attempts: r.attempts.length,
              latencyMs: r.latencyMs,
              promptTokens: r.usage?.promptTokens ? r.usage.promptTokens / r.attempts.length : undefined,
            });
            if (outcome === "correct") correct++;
          } catch (e) {
            if (!(e instanceof ModelError)) throw e;
            out.push({ ...base, outcome: "invalid", attempts: e.attempts.length, latencyMs: 0, answer: e.attempts.at(-1)?.raw });
          }
          n++;
        }
      }
      say(`  ${spec.label} · ${prompt}${requireReason ? " · reason" : ""}: ${correct}/${n} decisions correct`);
    }
  }
  return out;
}
