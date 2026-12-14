/**
 * explorer CLI. See USAGE below.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AiDecider, type ScreenshotMode } from "./agent/ai-decider.ts";
import { AssistedDecider } from "./agent/assisted-decider.ts";
import type { Decider } from "./agent/decider.ts";
import { explore, type ExploreEvent, type ExploreResult } from "./agent/explore.ts";
import { launchBrowser } from "./browser/launch.ts";
import { SetupError } from "./browser/perform.ts";
import { HumanDecider } from "./human/decider.ts";
import { OverlayChannel } from "./human/overlay.ts";
import { ConfigError, createModel, loadConfig, PROVIDERS, type ModelSelection } from "./config.ts";
import { ProviderError } from "./llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "./llm/decide.ts";
import { PROBE_STRATEGIES, probeStrategy } from "./llm/probe.ts";
import { formatDuration } from "./duration.ts";
import { Redactor } from "./redact.ts";
import { loadEnvFiles, loadTest, OnStepFailure, resolveVariables, TestFileError } from "./testfile.ts";
import { replay } from "./trace/replay.ts";
import { TraceSchema } from "./trace/trace.schema.ts";
import { loadCase, type BenchCase } from "./bench/golden.ts";
import { decisionsReport, e2eReport } from "./bench/report.ts";
import { DEFAULT_POINTS, loadPoints, recordPoints, REFERENCE, runDecisions, runE2E, type ModelSpec } from "./bench/run.ts";
import { mkdirSync, readdirSync } from "node:fs";

const USAGE = `Usage:
  explorer explore <test.yaml> <model> [--headed] [--ask-human] [--out trace.json]
                   [--on-step-failure stop|continue] [--base-url URL] [--channel chrome|msedge|firefox|webkit]
                   --ask-human: when the model gives up, keeps failing or asks, you do the next
                   action in the browser window, then it goes on
  explorer explore <test.yaml> --decider human [--out trace.json] [...]
                   record it yourself: pick each action in the browser window (no model)
  explorer replay  <trace.json> [--env FILE] [--headed] [--base-url URL] [--channel chrome|msedge|firefox|webkit]
                   also a file downloaded from the UI ("Download replay JSON"); --env tests/.env
                   gives its variables' values. An incomplete one replays what worked before it stopped
  explorer probe   <model>
  explorer bench   [--mode e2e|decisions] <models> [--cases a,b] [--runs N] [--prompts v1,v2]
                   [--require-reason true|false] [--out DIR]
  explorer bench record          re-record decision points with the reference model
  explorer ui      [--workspace tests] [--port 7357] [--fixture] [--no-open]
                   the web UI: write tests, pick a model, watch the AI explore in a chat

<models> for bench: --models name1,name2 (config names, scripted:<file>, or "reference")
                    and/or --provider <provider> --model id1,id2

<model> is one of:
  --model scripted:<file>                   the scripted fake model (no LLM)
  --model <name>                            a model defined under "models:" in explorer.config.yaml
  --provider <provider> --model <model-id>  a preset or any OpenAI-compatible server, no config needed
  (nothing)                                 "defaultModel" from explorer.config.yaml

Providers: ${Object.keys(PROVIDERS).join(", ")}
  e.g. --provider ollama --model qwen2.5:7b
       --provider openai-compatible --endpoint http://my-box:8000/v1 --model my-model
       --provider anthropic --model claude-opus-5-5   (key: ANTHROPIC_API_KEY, or none after "ant auth login")
  "ollama" uses Ollama's native API: its OpenAI-compatible endpoint cuts prompts to 2048 tokens.

Model options (override the config entry):
  --endpoint URL          server base URL including /v1 (default: the provider's usual local port)
  --json STRATEGY         auto (default) | native-schema | json-mode | prompt-only
  --api-key-env VAR       environment variable that holds the API key (hosted providers)
  --temperature N         default 0; "none" to not send one
  --max-tokens N          default 1024
  --reasoning on|off      reasoning models: think before answering (default: the model's own)
  --screenshots MODE      vision models: off (default) | on-request | always: send a screenshot of the page
  --timeout-ms N          per request, default 120000
  --load-timeout-ms N     added when the model has to load first, default 600000
  --context-length N      Ollama only: context window per request (num_ctx), default 8192`;

const MODEL_OPTIONS = {
  model: { type: "string" },
  provider: { type: "string" },
  endpoint: { type: "string" },
  json: { type: "string" },
  "api-key-env": { type: "string" },
  temperature: { type: "string" },
  "max-tokens": { type: "string" },
  "timeout-ms": { type: "string" },
  "load-timeout-ms": { type: "string" },
  "context-length": { type: "string" },
  reasoning: { type: "string" },
  screenshots: { type: "string" },
} as const;

function modelSelection(o: Record<string, string | boolean | undefined>): ModelSelection {
  const num = (flag: string) => {
    const v = o[flag];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new UsageError(`--${flag} must be a number`);
    return n;
  };
  const str = (flag: string) => (typeof o[flag] === "string" ? (o[flag] as string) : undefined);
  return {
    model: str("model"),
    provider: str("provider"),
    endpoint: str("endpoint"),
    json: str("json"),
    apiKeyEnv: str("api-key-env"),
    temperature: o.temperature === "none" ? null : num("temperature"),
    maxTokens: num("max-tokens"),
    timeoutMs: num("timeout-ms"),
    loadTimeoutMs: num("load-timeout-ms"),
    contextLength: num("context-length"),
    reasoning: reasoningFlag(str("reasoning")),
  };
}

function reasoningFlag(v: string | undefined): "on" | "off" | undefined {
  if (v === undefined || v === "default") return undefined;
  if (v === "on" || v === "off") return v;
  throw new UsageError("--reasoning must be on, off or default");
}

function screenshotsFlag(v: unknown): ScreenshotMode | undefined {
  if (v === undefined) return undefined;
  if (v === "off" || v === "on-request" || v === "always") return v;
  throw new UsageError("--screenshots must be off, on-request or always");
}

const warn = (m: string) => console.log(` ! ${m}`);

/** Install progress of a Playwright browser the run needs. */
function installLine(st: { browser: string; title?: string; percent: number; total?: string; status: string }) {
  if (st.status === "done") return console.log(` Installed Playwright's ${st.browser}.`);
  if (st.status === "running") console.log(` Downloading ${st.title ?? st.browser}: ${st.percent}%${st.total ? ` of ${st.total}` : ""}`);
}

const HELP_LINE = { asked: "The model asks for your help:", "gave-up": "The model gave up:", stuck: "The model is stuck:" } as const;

function render(e: ExploreEvent) {
  switch (e.type) {
    case "run-started":
      console.log(
        `${e.name} — ${e.decider === "human" ? "you pick in the browser window" : `model ${e.model}${e.assisted ? ", asks you when stuck" : ""}`} — ${e.browser}`,
      );
      break;
    case "help-requested":
      console.log(`     ? ${HELP_LINE[e.trigger]} ${e.message.split("\n")[0]} — your turn in the browser window`);
      break;
    case "warning":
      warn(e.message);
      break;
    case "browser-install":
      installLine(e);
      break;
    case "step-started":
      console.log(` ${e.stepId.padEnd(3)} ${e.text}`);
      break;
    case "action": {
      const arrow = e.observed?.urlChanged ? `   → ${new URL(e.observed.urlChanged).pathname}` : "";
      console.log(`     ✓ ${e.summary}${e.fragile ? "   (fragile)" : ""}${e.by === "human" ? "   (by you)" : ""}${arrow}`);
      break;
    }
    case "action-removed":
      console.log(`     ✕ removed: ${e.summary}`);
      break;
    case "rejected":
      console.log(`     ↺ ${e.message.split("\n")[0]}`);
      break;
    case "step-finished":
      if (e.status === "failed") console.log(`     ✗ ${e.failure}`);
      break;
    case "replay-started":
      process.stdout.write(" Replay in fresh browser … ");
      break;
    case "replay-finished":
      console.log(e.passed ? "✓" : `✗ at ${e.failedAction}: ${e.error?.split("\n")[0]}`);
      break;
    case "state-saved":
      console.log(` Saved state to ${e.path}`);
      break;
    case "activity":
      // The rest is quick, or shows in the lines above; a model loading can take a while.
      if (e.phase === "waking" || e.phase === "waiting") console.log(`     … ${e.label}`);
      break;
    case "run-finished":
      break;
  }
}

async function cmdExplore(args: string[]) {
  const { values: o, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...MODEL_OPTIONS,
      decider: { type: "string" },
      headed: { type: "boolean", default: false },
      "ask-human": { type: "boolean", default: false },
      out: { type: "string" },
      "on-step-failure": { type: "string" },
      "base-url": { type: "string" },
      channel: { type: "string" },
    },
  });
  const testPath = positionals[0];
  if (!testPath) throw new UsageError("explore needs a test file");

  const config = loadConfig();
  const onStepFailure = o["on-step-failure"] ? OnStepFailure.parse(o["on-step-failure"]) : undefined;
  const test = loadTest(testPath, { baseURL: o["base-url"], onStepFailure });
  if (o.decider !== undefined && o.decider !== "ai" && o.decider !== "human") throw new UsageError("--decider must be ai or human");
  const human = o.decider === "human";
  if (human && o["ask-human"]) throw new UsageError("--ask-human is for model runs; with --decider human you pick every action anyway");
  const assisted = !human && !!o["ask-human"];
  let decider: Decider;
  // The overlay's Stop: the steps done so far are kept, the rest stay "not-run".
  const stop = new AbortController();
  if (human) {
    decider = new HumanDecider(new OverlayChannel({ onStop: () => stop.abort() }));
  } else {
    const model = createModel(modelSelection(o), config, { onWarning: warn });
    const ai = new AiDecider(model, {
      promptVariant: config.promptVariant,
      requireReason: model.requireReason ?? config.requireReason,
      screenshots: screenshotsFlag(o.screenshots),
    });
    decider = assisted ? new AssistedDecider(ai, new HumanDecider(new OverlayChannel({ onStop: () => stop.abort() }))) : ai;
  }

  const started = Date.now();
  let result: ExploreResult;
  try {
    result = await explore({
      test,
      decider,
      signal: stop.signal,
      // A person picks (or helps) in the browser window: it has to be visible.
      headed: human || assisted || o.headed,
      channel: o.channel ?? config.browser.channel,
      maxSnapshotTokens: config.maxSnapshotTokens,
      maxActionsPerStep: config.maxActionsPerStep,
      maxFailuresInARow: config.maxFailuresInARow,
      navigationTimeout: config.navigationTimeout,
      testIdAttribute: config.testIdAttribute,
      onEvent: render,
    });
  } catch (e) {
    console.error(` Failed after ${formatDuration(Date.now() - started)}`);
    throw e;
  }

  const out = o.out ?? join(test.dir, `${basename(test.path, extname(test.path))}.trace.json`);
  writeFileSync(out, JSON.stringify(TraceSchema.parse(result.trace), null, 2) + "\n");
  const s = result.stats;
  const model = human ? "" : `${s.modelCalls} model calls, ${s.helpRequests ? `${s.helpRequests} asked you for help, ` : ""}`;
  const tokens = human ? "" : `${tokenSummary(s)}, `;
  console.log(
    ` Wrote ${out}${result.trace.status === "incomplete" ? " (incomplete)" : ""}   ` +
      `(${s.actions} actions, ${s.fragileLocators} fragile locators, ${model}` +
      `${s.rejections} rejected, ${tokens}${formatDuration(s.durationMs)})`,
  );
  console.log(` Decision log: ${result.logPath}`);
  return result.trace.status === "complete" ? 0 : 1;
}

function tokenSummary(s: ExploreResult["stats"]): string {
  if (s.modelCalls > 0 && s.uncountedCalls === s.modelCalls) return "tokens not reported by the model";
  const n = (x: number) => x.toLocaleString("en-US");
  const reasoning = s.reasoningTokens ? ` (${n(s.reasoningTokens)} reasoning)` : "";
  const partial = s.uncountedCalls ? ` (${s.uncountedCalls} calls not counted)` : "";
  return `${n(s.promptTokens)} in / ${n(s.completionTokens)} out tokens${reasoning}${partial}`;
}

async function cmdReplay(args: string[]) {
  const { values: o, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      headed: { type: "boolean", default: false },
      "base-url": { type: "string" },
      channel: { type: "string" },
      env: { type: "string" },
    },
  });
  const tracePath = positionals[0];
  if (!tracePath) throw new UsageError("replay needs a trace file");
  const abs = resolve(tracePath);
  const dir = dirname(abs);
  const trace = TraceSchema.parse(JSON.parse(readFileSync(abs, "utf8")));
  const complete = trace.status === "complete";
  if (!complete) {
    const done = trace.steps.filter((s) => s.status === "passed").length;
    const worked = trace.steps.reduce((n, s) => n + s.actions.length, 0);
    if (!worked) throw new TestFileError(`${abs} is incomplete and has no action that worked: nothing to replay`);
    warn(`this trace is incomplete: it replays the ${done} of ${trace.steps.length} steps that passed and the actions that worked in the step that didn't, not the whole test`);
  }

  if (o.env) {
    const envPath = resolve(o.env);
    if (!existsSync(envPath)) throw new UsageError(`--env: no file at ${envPath}`);
    process.loadEnvFile(envPath);
  }
  loadEnvFiles([dir, process.cwd()]);
  let values: Record<string, string>;
  try {
    ({ values } = resolveVariables(
      Object.fromEntries(Object.entries(trace.variables).map(([k, v]) => [k, { from: "env" as const, secret: v.secret }])),
    ));
  } catch (e) {
    // The UI keeps the values in the workspace's .env, not next to a downloaded file.
    if (e instanceof TestFileError && !o.env) throw new TestFileError(`${e.message}; for a file from the UI, add --env tests/.env`);
    throw e;
  }
  // A saved login state is next to the trace, or (a file downloaded from the UI) where the CLI runs.
  const rel = (p: string | null) => {
    if (p === null) return undefined;
    if (isAbsolute(p)) return p;
    const here = resolve(dir, p);
    return existsSync(here) ? here : existsSync(resolve(p)) ? resolve(p) : here;
  };
  const config = loadConfig();
  const { browser, description } = await launchBrowser({
    channel: o.channel ?? config.browser.channel,
    headed: o.headed,
    onWarning: warn,
    onInstall: installLine,
  });
  try {
    console.log(`${trace.name} — replay — ${description}`);
    const result = await replay(trace, {
      browser,
      values,
      redactor: new Redactor(values),
      baseURL: o["base-url"],
      useStatePath: rel(trace.preconditions.useState),
      // Only a whole test's end state is worth saving for the tests that start from it.
      saveStatePath: complete && trace.saveState !== null ? resolve(dir, trace.saveState) : undefined,
      onAction: (id) => console.log(`     ✓ ${id}`),
    });
    console.log(result.passed ? " Passed" : ` ✗ Failed at ${result.failedAction}: ${result.error}`);
    return result.passed ? 0 : 1;
  } finally {
    await browser.close();
  }
}

async function cmdProbe(args: string[]) {
  const { values: o } = parseArgs({ args, options: MODEL_OPTIONS });
  loadEnvFiles([process.cwd()]); // API keys may live in a .env where the CLI runs
  const config = loadConfig();
  const sel = modelSelection(o);
  const forced = sel.json && sel.json !== "auto" ? [sel.json] : [...PROBE_STRATEGIES];

  let id = "";
  const rows: string[] = [];
  let recommended: string | undefined;
  for (const strategy of forced) {
    const model = createModel({ ...sel, json: strategy }, config);
    if (!(model instanceof LlmDecisionModel)) throw new UsageError("probe needs a real model (--provider or a configured LLM)");
    id = model.id;
    if (!rows.length) console.log(`Probing ${id} with one login decision per JSON strategy …`);
    const r = await probeStrategy(model, strategy as (typeof PROBE_STRATEGIES)[number], config.promptVariant);
    const line =
      `  ${r.strategy.padEnd(14)} ${r.outcome.padEnd(16)} ${String(r.attempts).padStart(2)} attempt(s) ` +
      `${(r.latencyMs / 1000).toFixed(1).padStart(6)} s   ${r.answer ?? r.detail ?? ""}`;
    console.log(line);
    rows.push(line);
    if (!recommended && r.outcome === "correct") recommended = r.strategy;
  }
  console.log(
    recommended
      ? ` Use json: ${recommended} for ${id} (first strategy that worked; "auto" finds it too).`
      : ` No strategy produced the expected action. The model may be too weak for this task, or try another prompt variant.`,
  );
  return recommended ? 0 : 1;
}

const SUITE_DIR = "bench/suite";

function loadSuite(only?: string): BenchCase[] {
  const files = readdirSync(SUITE_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
  const all = files.map((f) => loadCase(join(SUITE_DIR, f)));
  if (!only) return all;
  const wanted = only.split(",").map((s) => s.trim());
  const unknown = wanted.filter((w) => !all.some((c) => c.id === w));
  if (unknown.length) throw new UsageError(`unknown case(s): ${unknown.join(", ")}; available: ${all.map((c) => c.id).join(", ")}`);
  return all.filter((c) => wanted.includes(c.id));
}

function benchModels(o: Record<string, string | boolean | undefined>, config: ReturnType<typeof loadConfig>): ModelSpec[] {
  const sel = modelSelection(o);
  const specs: ModelSpec[] = [];
  const fixed = (label: string, m: ReturnType<typeof createModel>): ModelSpec => ({ label, make: () => m });
  for (const name of typeof o.models === "string" ? o.models.split(",").map((s) => s.trim()).filter(Boolean) : []) {
    if (name === "reference") specs.push(REFERENCE);
    else specs.push(fixed(name, createModel({ ...sel, provider: undefined, model: name }, config, { onWarning: warn })));
  }
  if (sel.provider) {
    for (const id of (sel.model ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const m = createModel({ ...sel, model: id }, config, { onWarning: warn });
      specs.push(fixed(m.id, m));
    }
    if (!sel.model) throw new UsageError("--provider needs --model id1,id2");
  }
  if (!specs.length) {
    if (!config.defaultModel) throw new UsageError("bench needs --models and/or --provider --model (or defaultModel in the config)");
    specs.push(fixed(config.defaultModel, createModel({ model: config.defaultModel }, config, { onWarning: warn })));
  }
  return specs;
}

async function cmdBench(args: string[]) {
  const { values: o, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...MODEL_OPTIONS,
      models: { type: "string" },
      mode: { type: "string", default: "e2e" },
      cases: { type: "string" },
      runs: { type: "string", default: "1" },
      prompts: { type: "string" },
      "require-reason": { type: "string" },
      channel: { type: "string" },
      out: { type: "string" },
      points: { type: "string", default: DEFAULT_POINTS },
    },
  });
  loadEnvFiles([process.cwd()]);
  const config = loadConfig();
  const channel = o.channel ?? config.browser.channel;
  const started = new Date();
  const stamp = started.toISOString().replace(/[:.]/g, "-").slice(0, 19);

  if (positionals[0] === "record") {
    const cases = loadSuite(o.cases);
    console.log(`Recording decision points with the reference model on ${cases.length} cases …`);
    const outDir = join("bench", "results", `${stamp}-record`);
    const points = await recordPoints(cases, o.points, { channel, outDir, onProgress: console.log });
    console.log(` Wrote ${points.length} decision points to ${o.points}`);
    return 0;
  }
  if (positionals.length) throw new UsageError(`unknown bench argument "${positionals[0]}"`);

  const models = benchModels(o, config);
  const prompts = (o.prompts ?? config.promptVariant).split(",").map((s) => s.trim());
  const runs = Number(o.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new UsageError("--runs must be a positive integer");
  const rr = o["require-reason"];
  const requireReason = rr === undefined ? undefined : rr === "true" ? true : rr === "false" ? false : undefined;
  if (rr !== undefined && requireReason === undefined) throw new UsageError("--require-reason must be true or false");
  const outDir = o.out ?? join("bench", "results", `${stamp}-${o.mode}`);
  mkdirSync(outDir, { recursive: true });
  const common = { models, prompts, requireReason, defaultRequireReason: config.requireReason, onProgress: console.log };

  let report: string;
  if (o.mode === "e2e") {
    const cases = loadSuite(o.cases);
    console.log(`End-to-end: ${models.map((m) => m.label).join(", ")} × ${prompts.join(", ")} × ${cases.length} cases × ${runs} run(s)`);
    const results = await runE2E({
      ...common,
      cases,
      runs,
      channel,
      outDir,
      maxSnapshotTokens: config.maxSnapshotTokens,
      maxActionsPerStep: config.maxActionsPerStep,
      maxFailuresInARow: config.maxFailuresInARow,
      navigationTimeout: config.navigationTimeout,
    });
    writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
    report = e2eReport(results, { started: started.toISOString(), cases, runsPerCase: runs });
  } else if (o.mode === "decisions") {
    let points = loadPoints(o.points);
    if (o.cases) {
      const wanted = o.cases.split(",");
      points = points.filter((p) => wanted.includes(p.case));
    }
    console.log(`Decisions: ${models.map((m) => m.label).join(", ")} × ${prompts.join(", ")} × ${points.length} points × ${runs} run(s)`);
    const results = await runDecisions(points, { ...common, runs });
    writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
    report = decisionsReport(results, { started: started.toISOString(), points: points.length, runs });
  } else {
    throw new UsageError(`--mode must be e2e or decisions`);
  }
  writeFileSync(join(outDir, "report.md"), report);
  const summary = report.split("\n## ")[1] ?? "";
  console.log("\n## " + summary.trimEnd());
  console.log(`\n Report: ${join(outDir, "report.md")}`);
  return 0;
}

async function cmdUi(args: string[]) {
  const { values: o } = parseArgs({
    args,
    allowNegative: true,
    options: {
      workspace: { type: "string", default: "tests" },
      port: { type: "string", default: "7357" },
      fixture: { type: "boolean", default: false },
      open: { type: "boolean", default: true },
      dev: { type: "boolean", default: false },
    },
  });
  const { startUi } = await import("./server/index.ts");
  const running = await startUi({ workspace: o.workspace, port: Number(o.port), fixture: o.fixture, open: o.open, dev: o.dev });
  console.log(`Testing Assistant: ${running.ui.url}`);
  console.log(`  workspace: ${resolve(o.workspace)}`);
  if (o.fixture) console.log(running.site ? `  fixture site: ${running.site.url}` : "  ! fixture site not started: port 3000 is busy");
  console.log("  Ctrl+C to stop.");
  await new Promise(() => {}); // keep running
  return 0;
}

class UsageError extends Error {}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "explore") process.exitCode = await cmdExplore(rest);
    else if (cmd === "replay") process.exitCode = await cmdReplay(rest);
    else if (cmd === "probe") process.exitCode = await cmdProbe(rest);
    else if (cmd === "bench") process.exitCode = await cmdBench(rest);
    else if (cmd === "ui") process.exitCode = await cmdUi(rest);
    else if (cmd === "help" || cmd === "--help" || cmd === "-h") console.log(USAGE);
    else throw new UsageError(cmd ? `unknown command "${cmd}"` : "no command");
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`${e.message}\n\n${USAGE}`);
      process.exitCode = 2;
    } else if (e instanceof TestFileError || e instanceof SetupError || e instanceof ConfigError || e instanceof ProviderError) {
      console.error(e.message);
      process.exitCode = 2;
    } else if (e instanceof Error && e.name === "ZodError") {
      console.error(`invalid option: ${e.message}`);
      process.exitCode = 2;
    } else {
      throw e;
    }
  }
}

await main();
