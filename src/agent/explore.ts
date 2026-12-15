/**
 * The explorer: test steps in, verified action trace out.
 *
 * Per decision: snapshot → model picks one action → harness checks it → builds a verified
 * locator → acts → waits for the page to settle → verifies → records.
 *
 * Never prints. Everything the outside world sees goes out as events, through the Redactor.
 */
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { BlockedError, blockedAdvice, blockedMessage, guardContext, navigationPolicy, pageBlocked, type Blocked } from "../browser/guard.ts";
import { highlightTarget, measure, type Box, type Highlight } from "../browser/highlight.ts";
import { launchBrowser } from "../browser/launch.ts";
import { screenshotForModel } from "../browser/model-shot.ts";
import { LocatorError, synthesizeTarget, textTarget } from "../browser/locators.ts";
import { execute, live, LoadTimeoutError, openStartPage, runSetup, SetupError, shortError, VerifyError, type ExecContext } from "../browser/perform.ts";
import { RefError, resolveRef } from "../browser/refs.ts";
import { diff, DEFAULT_SETTLE, hasEffect, navigationWatcher, observe, settle, type SettleOptions } from "../browser/settle.ts";
import { describe, isInIframe, renderSnapshotWithInfo, takeSnapshot, type Snapshot } from "../browser/snapshot.ts";
import { DecisionLog } from "../llm/log.ts";
import type { TokenUsage } from "../llm/types.ts";
import { Redactor } from "../redact.ts";
import { httpCredentials, placeholdersIn, substitute, type LoadedTest } from "../testfile.ts";
import { toCode, type Locator as Locator_ } from "../trace/locator.ts";
import { summarize } from "../trace/summarize.ts";
import { replay } from "../trace/replay.ts";
import type { Observed, Step, SuggestedAssertion, Target, Trace, TraceAction } from "../trace/trace.schema.ts";
import type { ActingDecision } from "./actions.schema.ts";
import { DecideError, type Decider, type DeciderHooks, type HelpTrigger } from "./decider.ts";
import type { PromptState } from "./prompt.ts";

export const TOOL_VERSION = "0.1.0";
const PLAYWRIGHT_VERSION = (createRequire(import.meta.url)("playwright/package.json") as { version: string }).version;

export type ExploreEvent =
  | {
      type: "run-started";
      runId: string;
      name: string;
      model: string;
      /** Who picks the actions (absent in runs from before deciders: the AI). */
      decider?: "ai" | "human";
      /** The AI may hand a turn to the person in the browser when it is stuck. */
      assisted?: true;
      browser: string;
      logPath: string;
      /** Resumed from an earlier run: its first `steps` steps are replayed, not explored again. */
      resumedFrom?: { runId: string; steps: number };
    }
  | { type: "warning"; message: string }
  /** The run's browser is being downloaded first (Playwright's Chromium, Firefox or WebKit). */
  | { type: "browser-install"; browser: string; title?: string; percent: number; total?: string; status: "running" | "done" | "failed" }
  | { type: "step-started"; stepId: string; text: string }
  /** The model is being asked for the next decision (`turn` counts within the step). */
  | { type: "deciding"; stepId: string; turn: number }
  /**
   * The reply being written, while it streams in (only from an AiDecider with `streamReplies`), at most a few times a
   * second. Live only: the UI server doesn't save these; "decided" has the final reply.
   */
  | {
      type: "thinking";
      stepId: string;
      decision: number;
      /** 0 for the first try, 1+ for retries after an invalid reply. */
      attempt: number;
      /** The reasoning so far (its last 20,000 characters). */
      reasoning: string;
      /** The answer so far. */
      answer: string;
      /** Pieces received so far: about one token each on local servers. */
      tokens: number;
    }
  /**
   * The model answered (or gave up after retries). `usage` is absent when the server reported no
   * token counts. Comes before the action / rejection it led to.
   */
  | {
      type: "decided";
      stepId: string;
      decision: number;
      usage?: TokenUsage;
      latencyMs: number;
      /** The model's reasoning text, when it reasoned. */
      reasoning?: string;
      failed?: boolean;
      /** The model asked to see the page ({"action":"screenshot"}): whether it got the picture. */
      askedForScreenshot?: "sent" | "unavailable";
    }
  | {
      type: "action";
      stepId: string;
      actionId: string;
      summary: string;
      observed?: Observed;
      fragile: boolean;
      /** The model's own explanation, when it gave one. */
      reason?: string;
      /** The person decided it, in a run where the AI asked them for help. */
      by?: "human";
      /** Index of the decision in the decision log (0-based), to look up the prompt. Absent for replayed actions. */
      decision?: number;
      /** Recorded in an earlier run and replayed here (resuming), not decided again. */
      replayed?: true;
      /** File name of a screenshot taken after the action (in `screenshotDir`). */
      screenshot?: string;
      /** Where the action's element is on a screenshot (this one, or one from just before the action). */
      highlight?: Highlight;
      /** The recorded action itself (locator, value, fingerprint, observed effect). */
      trace: TraceAction;
    }
  | { type: "rejected"; stepId: string; message: string; attempted?: string; reason?: string; decision: number; by?: "human" }
  /**
   * The AI handed decision `decision` to the person in the browser (assisted runs): it gave up,
   * kept failing, or asked. `message` is its reason or question, or what kept failing.
   */
  | { type: "help-requested"; stepId: string; decision: number; trigger: HelpTrigger; message: string }
  /** A recorded action was taken out of the test (a person removed it while recording). The page keeps its effect. */
  | { type: "action-removed"; stepId: string; actionId: string; summary: string }
  | { type: "step-finished"; stepId: string; status: Step["status"]; failure?: string; screenshot?: string }
  /** Step-by-step runs: waiting for the go-ahead before the next step. */
  | { type: "paused"; afterStepId: string; next: { stepId: string; text: string } }
  | { type: "resumed" }
  | { type: "replay-started" }
  | { type: "replay-finished"; passed: boolean; failedAction?: string; error?: string }
  | { type: "state-saved"; path: string }
  | { type: "run-finished"; status: Trace["status"]; stats: ExploreStats }
  /**
   * What the run is busy with right now, for the live status line ("Waking up…",
   * "Navigating to /login…"). Live only, like "thinking": the UI server doesn't save these, and
   * the next saved event other than a warning ends it.
   */
  | { type: "activity"; phase: ActivityPhase; label: string };

export type ActivityPhase =
  | "browser"
  | "setup"
  | "reading"
  | "waking"
  | "thinking"
  /** A human decider waits for the person. */
  | "waiting"
  | "navigating"
  | "acting"
  | "settling"
  | "replaying"
  | "closing";



export interface ExploreStats {
  actions: number;
  fragileLocators: number;
  /** Decisions asked of the decider: line N of the decision log is decision N. */
  decisions: number;
  /** Calls to a model (AI deciders only). */
  modelCalls: number;
  rejections: number;
  durationMs: number;
  /** Token totals over the calls the server reported (see uncountedCalls). */
  promptTokens: number;
  completionTokens: number;
  /** Only when the server reported reasoning tokens. */
  reasoningTokens?: number;
  /** Model calls whose prompt or reply tokens the server didn't report. */
  uncountedCalls: number;
  /** Assisted runs: decisions the AI handed to the person. */
  helpRequests?: number;
}

export interface ExploreOptions {
  test: LoadedTest;
  /** Who picks each action: an AI (`AiDecider`), a person (`HumanDecider`), or an AI that asks one for help (`AssistedDecider`). */
  decider: Decider;
  channel?: string;
  headed?: boolean;
  maxActionsPerStep?: number;
  /**
   * Fail the step after this many attempts in a row that didn't work (default 4). A decider that
   * asks for help hands the next decision to the person instead.
   */
  maxFailuresInARow?: number;
  maxSnapshotTokens?: number;
  compactSnapshot?: boolean;
  testIdAttribute?: string;
  actionTimeout?: number;
  assertTimeout?: number;
  /** How long a goto may take to get the page, ms (default 30000). */
  navigationTimeout?: number;
  settle?: SettleOptions;
  runsDir?: string;
  onEvent?: (e: ExploreEvent) => void;
  /** Use this id for the run (and its decision-log folder) instead of a generated one. */
  runId?: string;
  /** Stops the run, cutting off a reply the model is still writing. Steps not reached stay "not-run". */
  signal?: AbortSignal;
  /** Save a JPEG of the page after every action and at failed steps, in this folder. */
  screenshotDir?: string;
  /** Called with each verified action right before it runs (the benchmark uses it to see which element was targeted). */
  beforeAction?: (action: TraceAction, page: Page) => Promise<void>;
  /**
   * Step by step: called after each step that another step follows, with the browser still open.
   * Returning a promise pauses the run until it settles (it should also settle when `signal`
   * aborts); returning nothing goes straight on.
   */
  pauseAfterStep?: (step: { stepId: string; next: { stepId: string; text: string } }) => Promise<void> | undefined;
  /**
   * Resume an earlier run: the actions it recorded for the test's first steps, replayed on the page
   * (no decider) before exploring the rest. `steps[i]` must be the test's step i (see `resumableSteps`).
   */
  resume?: { runId: string; steps: { id: string; actions: TraceAction[] }[] };
}

export interface ExploreResult {
  trace: Trace;
  runId: string;
  logPath: string;
  stats: ExploreStats;
}

/** A problem with the model's proposed action. Goes back to the model as "Last error". */
class HarnessError extends Error {}
/** A failure that may pass when the same action is tried again (a page that loaded too slowly). */
class RetryableError extends HarnessError {}
/** Stop was pressed while an action or the settle after it was still going. */
class StoppedError extends Error {}

/**
 * Settles with `p`, or rejects with StoppedError as soon as `signal` aborts. The abandoned promise
 * is left to fail when the browser closes, so its rejection is swallowed.
 */
function untilStopped<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  p.catch(() => {});
  if (signal.aborted) return Promise.reject(new StoppedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new StoppedError());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const FILL_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const SELECT_ROLES = new Set(["combobox", "listbox"]);
const CHECK_ROLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);

export async function explore(opts: ExploreOptions): Promise<ExploreResult> {
  const started = Date.now();
  const { test, decider } = opts;
  const maxActions = opts.maxActionsPerStep ?? 8;
  const maxFailures = opts.maxFailuresInARow ?? 4;
  const settleOpts = opts.settle ?? DEFAULT_SETTLE;
  const redactor = new Redactor(test.values);
  const emit = (e: ExploreEvent) => opts.onEvent?.(redactor.redactDeep(e));

  for (const name of Redactor.tooShort(test.values)) {
    emit({ type: "warning", message: `{{${name}}} is shorter than 3 characters and can't be hidden from the model by value.` });
  }

  const runId = opts.runId ?? `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const logPath = join(opts.runsDir ?? "runs", runId, "decisions.jsonl");
  const log = new DecisionLog(logPath, redactor);
  const stats: ExploreStats = {
    actions: 0, fragileLocators: 0, decisions: 0, modelCalls: 0, rejections: 0, durationMs: 0,
    promptTokens: 0, completionTokens: 0, uncountedCalls: 0,
    ...(decider.asksForHelp ? { helpRequests: 0 } : {}),
  };
  const modelCall = (usage: TokenUsage | undefined) => {
    stats.modelCalls++;
    if (usage?.promptTokens === undefined || usage.completionTokens === undefined) stats.uncountedCalls++;
    stats.promptTokens += usage?.promptTokens ?? 0;
    stats.completionTokens += usage?.completionTokens ?? 0;
    if (usage?.reasoningTokens !== undefined) stats.reasoningTokens = (stats.reasoningTokens ?? 0) + usage.reasoningTokens;
  };

  const activity = (phase: ActivityPhase, label: string) => emit({ type: "activity", phase, label });

  activity("browser", "Starting the browser…");
  const { browser, description } = await launchBrowser({
    channel: opts.channel,
    headed: opts.headed,
    onWarning: (message) => emit({ type: "warning", message }),
    onInstall: (st) => emit({ type: "browser-install", browser: st.browser, title: st.title, percent: st.percent, total: st.total, status: st.status }),
  });

  const trace: Trace = {
    version: 1,
    name: test.file.name,
    status: "incomplete",
    baseURL: test.file.baseURL,
    variables: Object.fromEntries(Object.keys(test.file.variables).map((k) => [k, { secret: test.secrets.has(k) }])),
    preconditions: {
      useState: test.file.useState ?? null,
      ...(test.file.startURL ? { startURL: test.file.startURL } : {}),
      setup: test.file.setup,
      ...(test.file.httpAuth ? { httpAuth: test.file.httpAuth } : {}),
      navigation: { allowedDomains: test.file.allowedDomains, blockHttp: test.file.settings.blockHttp },
    },
    saveState: test.file.saveState ?? null,
    replay: null,
    meta: {
      createdAt: new Date().toISOString(),
      model: decider.id,
      decider: decider.kind,
      ...(decider.asksForHelp ? { assisted: true as const } : {}),
      ...(decider.promptVariant ? { promptVariant: decider.promptVariant } : {}),
      tool: TOOL_VERSION,
      playwright: PLAYWRIGHT_VERSION,
      browser: description,
    },
    steps: test.steps.map((s) => ({ id: s.id, text: s.text, status: "not-run", actions: [] })),
  };

  const resume = opts.resume?.steps.length ? opts.resume : undefined;
  emit({
    type: "run-started",
    runId,
    name: test.file.name,
    model: decider.id,
    decider: decider.kind,
    ...(decider.asksForHelp ? { assisted: true as const } : {}),
    browser: description,
    logPath,
    ...(resume ? { resumedFrom: { runId: resume.runId, steps: resume.steps.length } } : {}),
  });

  try {
    activity("setup", test.useStatePath || test.file.setup?.length ? "Setting up the test…" : "Opening a new page…");
    const context = await browser.newContext({
      storageState: test.useStatePath,
      httpCredentials: httpCredentials(test.file.httpAuth, test.values, test.file.baseURL),
    });
    context.setDefaultTimeout(opts.actionTimeout ?? 5000);
    // Whoever picks the actions, the pages stay on the test's own sites and off plain http.
    const policy = navigationPolicy(test.file.baseURL, test.file.allowedDomains, test.file.settings.blockHttp);
    const guard = await guardContext(context, policy);
    /** Hosts the user was already told about (once each is enough: a page asks for the same ones again and again). */
    const toldBlocked = new Set<string>();
    /** What the browser was stopped from doing since the last call; the page navigation among it, if any. */
    const blockedSince = async (): Promise<Blocked | undefined> => {
      await guard.idle();
      const list = guard.take();
      for (const b of list) {
        const key = `${b.reason} ${b.navigation} ${b.host}`;
        if (toldBlocked.has(key)) continue;
        toldBlocked.add(key);
        emit({ type: "warning", message: blockedAdvice(b) });
      }
      return pageBlocked(list);
    };
    await runSetup(context, test.file.setup, test.file.baseURL, test.values);
    const page = await context.newPage();
    // A person recording takes no time limit on their own actions or page loads: a slow site just
    // takes longer, and Stop still ends the run. Assertions stay bounded (a false one would never
    // return), and the replay afterwards keeps every limit.
    const human = decider.kind === "human";
    const ctx: ExecContext = {
      page,
      baseURL: test.file.baseURL,
      values: test.values,
      assertTimeout: opts.assertTimeout ?? 5000,
      navigationTimeout: human ? 0 : opts.navigationTimeout,
      ...(human ? { actionTimeout: 0 } : {}),
      policy,
    };

    const startURL = test.file.startURL;
    if (startURL) {
      activity("setup", `Opening the start page ${startURL}…`);
      const nav = navigationWatcher(page);
      try {
        await openStartPage(ctx, startURL, opts.navigationTimeout);
        await settle(page, settleOpts);
      } finally {
        nav.stop();
      }
      const left = await blockedSince();
      if (left) throw new SetupError(`the start page ${startURL} didn't open: ${blockedMessage(left, policy)}`);
    }

    let stopped = false;
    /** Steps already dealt with by replaying an earlier run's actions. */
    let replayedSteps = 0;
    if (resume) {
      // The earlier run's actions, as recorded, with every time limit on (even when a person
      // records the rest): a recorded action that no longer works must fail, not wait forever.
      const rctx: ExecContext = { ...ctx, navigationTimeout: opts.navigationTimeout, actionTimeout: undefined };
      const total = resume.steps.reduce((n, s) => n + s.actions.length, 0);
      let n = 0;
      for (const [i, recorded] of resume.steps.entries()) {
        const step = trace.steps[i];
        if (!step || step.id !== recorded.id) throw new Error(`resume: step ${recorded.id} is not the test's step ${i + 1}`);
        if (opts.signal?.aborted) break;
        replayedSteps++;
        emit({ type: "step-started", stepId: step.id, text: step.text });
        try {
          for (const action of recorded.actions) {
            activity("replaying", `Replaying recorded action ${++n} of ${total}…`);
            const nav = navigationWatcher(page);
            try {
              await untilStopped(
                (async () => {
                  await execute(rctx, action);
                  await settle(page, settleOpts);
                })(),
                opts.signal,
              );
            } catch (e) {
              if (e instanceof StoppedError) throw e;
              throw new HarnessError(`the action recorded in the earlier run no longer works (${summarize(action)}): ${redactor.redact(shortError(e))}`);
            } finally {
              nav.stop();
            }
            const left = await blockedSince();
            if (left) throw new HarnessError(`the action recorded in the earlier run no longer works (${summarize(action)}): ${blockedMessage(left, policy)}`);
            step.actions.push(action);
            stats.actions++;
            const fragile = "target" in action && !!action.target?.fragile;
            if (fragile) stats.fragileLocators++;
            const screenshot = await shoot(page, opts.screenshotDir, action.id);
            emit({
              type: "action",
              stepId: step.id,
              actionId: action.id,
              summary: summarize(action),
              observed: action.observed,
              fragile,
              replayed: true,
              screenshot,
              trace: action,
            });
          }
          step.status = "passed";
        } catch (e) {
          step.status = "failed";
          if (e instanceof StoppedError) {
            step.failure = "stopped by the user";
            stopped = true;
          } else if (e instanceof HarnessError) {
            step.failure = e.message;
          } else throw e;
        }
        const endShot = step.status === "failed" ? await shoot(page, opts.screenshotDir, `${step.id}-failed`) : undefined;
        emit({ type: "step-finished", stepId: step.id, status: step.status, failure: step.failure, screenshot: endShot });
        if (step.status === "failed") {
          // The page is somewhere in the middle of that step: the decider takes over after it, if at all.
          if (test.file.settings.onStepFailure === "stop") stopped = true;
          break;
        }
      }
      if (opts.signal?.aborted) stopped = true;
    }

    /** Pages whose snapshot was cut to fit the budget (the user is warned once per page). */
    const cutPages = new Set<string>();
    for (const step of trace.steps.slice(replayedSteps)) {
      if (stopped) break;
      emit({ type: "step-started", stepId: step.id, text: step.text });

      const done: string[] = [];
      let lastError: string | undefined;
      /** Why the last action failed, until one works ("done" is refused meanwhile). */
      let actionError: string | undefined;
      /** Attempts that failed since the last action that worked, so the model doesn't go back to them. */
      const failed: { attempted: string; error: string }[] = [];
      let failuresInARow = 0;
      let last: { key: string; effect: boolean } | undefined;
      let finished = false;
      /** Actions made in this step, removed ones included: ids stay unique (screenshots are named after them). */
      let made = 0;
      /** Turns allowed: a removed action gives its turn back, and so does a turn the AI handed to the person. */
      let limit = maxActions;
      /** The decider asks for help: why the step would have failed, for its next decision. */
      let stuck: string | undefined;

      for (let turn = 1; turn <= limit + 1 && !finished; turn++) {
        if (opts.signal?.aborted) {
          step.status = "failed";
          step.failure = "stopped by the user";
          stopped = true;
          break;
        }
        // Stuck on its last turn: the person still gets the turn they were promised.
        if (turn > limit && !stuck) {
          step.status = "failed";
          step.failure = `no "done" after ${maxActions} actions${lastError ? `; last error: ${lastError}` : ""}`;
          break;
        }

        activity("reading", "Reading the page…");
        const snap = await takeSnapshot(page, redactor);
        const maxSnapshotTokens = opts.maxSnapshotTokens ?? 6000;
        const rendered = renderSnapshotWithInfo(snap, {
          compact: opts.compactSnapshot ?? true,
          maxTokens: maxSnapshotTokens,
          viewport: page.viewportSize(),
        });
        const { totalLines, offscreenLines, cutLines } = rendered.info;
        if (cutLines > 0 && !cutPages.has(snap.url)) {
          // Once per page: the same page is usually cut again on every turn.
          cutPages.add(snap.url);
          const shown = totalLines - offscreenLines - cutLines;
          emit({
            type: "warning",
            message:
              `Page too big for the model: it saw only ${shown} of the ${totalLines} lines of ${snap.url} ` +
              `(budget ${maxSnapshotTokens} tokens${offscreenLines ? `; already limited to the visible part of the page` : ""}). ` +
              `It can't see or use the ${cutLines} lines cut at the end. ` +
              `Raise maxSnapshotTokens in explorer.config.yaml if the step needs them (the model's context must have room for it).`,
          });
        }
        const input: PromptState = {
          url: snap.url,
          title: snap.title,
          site: test.file.baseURL,
          stepText: step.text,
          allSteps: trace.steps.map((s) => s.text),
          currentStep: trace.steps.indexOf(step),
          variables: Object.keys(test.values),
          done: [...done],
          failed: failed.map((f) => `${f.attempted} → ${f.error}`),
          lastError,
          snapshot: rendered.text,
          translate: test.file.settings.translate,
        };
        const decisionIndex = stats.decisions;
        stats.decisions++;
        const hooks: DeciderHooks = {
          emit,
          activity,
          log: (entry) => log.write({ ts: new Date().toISOString(), runId, stepId: step.id, turn, ...entry }),
          modelCall,
          snapshot: () => takeSnapshot(page, redactor),
          // One per decision at most: named after it, so the decision log can point to it.
          screenshot: () => screenshotForModel(page, redactor, opts.screenshotDir, `decision-${decisionIndex}`),
          helpRequested: (trigger, message) => {
            stats.helpRequests = (stats.helpRequests ?? 0) + 1;
            emit({ type: "help-requested", stepId: step.id, decision: decisionIndex, trigger, message: redactor.redact(message) });
          },
          removeAction: (index) => {
            const [removed] = step.actions.splice(index, 1);
            if (!removed) return undefined;
            done.splice(index, 1);
            stats.actions--;
            if ("target" in removed && removed.target?.fragile) stats.fragileLocators--;
            // "You just did exactly this" was about the removed action: doing it again is fine.
            last = undefined;
            limit++;
            emit({ type: "action-removed", stepId: step.id, actionId: removed.id, summary: summarize(removed) });
            return { done: [...done], actions: [...step.actions] };
          },
        };
        let decision;
        /** The snapshot the decision's refs belong to. */
        let decidedOn = snap;
        /** Who decided: the AI or the person (in an assisted run, either). */
        let by: "ai" | "human" = decider.kind;
        try {
          const res = await decider.decide(
            {
              stepId: step.id, stepText: step.text, turn, decision: decisionIndex, state: input, actions: [...step.actions], snapshot: snap, page, signal: opts.signal,
              ...(stuck ? { stuck } : {}),
            },
            hooks,
          );
          stuck = undefined;
          decision = res.decision;
          if (res.snapshot) decidedOn = res.snapshot;
          if (res.by) by = res.by;
          // The person's turns don't use up the AI's.
          if (decider.asksForHelp && by === "human") limit++;
        } catch (e) {
          if (opts.signal?.aborted) {
            // Stop pressed while the decider was at it (e.g. a model's request was cancelled).
            step.status = "failed";
            step.failure = "stopped by the user";
            stopped = true;
            break;
          }
          if (!(e instanceof DecideError)) throw e;
          step.status = "failed";
          step.failure = e.message;
          break;
        }
        /** The person decided, in a run where the AI asked them for help: marked as theirs. */
        const helped = !!decider.asksForHelp && by === "human";

        if (decision.action === "done") {
          if (actionError !== undefined) {
            // The previous action failed; "done" now would record a step that didn't happen.
            lastError = `the last action failed (${firstLine(actionError)}); fix it, or reply with "fail" if the step can't be done`;
            stats.rejections++;
            emit({ type: "rejected", stepId: step.id, message: lastError, attempted: "done", decision: decisionIndex });
            continue;
          }
          if (step.actions.length === 0) {
            // Nothing recorded: the replay won't check this step at all. Fine when an earlier step
            // already did it, but often the model just skipped it.
            const n = trace.steps.indexOf(step) + 1;
            emit({
              type: "warning",
              message:
                `Step ${n} passed without any action: ${by === "human" ? "it was marked done" : "the model said it was already done"}` +
                `${decision.reason ? ` (“${decision.reason}”)` : ""}. ` +
                `Nothing was recorded for it, so the test won't check it. ` +
                `If the step wasn't really done, reword it or add an assertion step.`,
            });
          }
          step.status = "passed";
          finished = true;
          break;
        }
        if (decision.action === "fail") {
          step.status = "failed";
          step.failure = redactor.redact(`${by === "human" ? "gave up" : "model gave up"}: ${decision.reason}`);
          break;
        }

        // Only problems caused by the model's choice become feedback ("Last error"). Anything else
        // (snapshot, settle, observe, our own browser-side code) is a harness bug and must surface.
        const attempted = redactor.redact(describeDecision(decision));
        try {
          if (failed.some((f) => f.attempted === attempted)) {
            throw new HarnessError(`you already tried ${attempted} for this step and it didn't work; do something different, or reply "fail" if the step can't be done`);
          }
          if ("ref" in decision && decision.ref) activity("acting", "Finding the element…");
          let action = await toTraceAction(page, ctx, decidedOn, decision, `${step.id}.a${made + 1}`, test, redactor, {
            testIdAttribute: opts.testIdAttribute ?? "data-testid",
          }).catch((e: unknown) => {
            throw e instanceof RefError || e instanceof LocatorError ? new HarnessError(e.message) : e;
          });
          activity(action.type === "goto" ? "navigating" : "acting", actionLabel(action));
          const key = `${action.type}:${"target" in action && action.target ? toCode(action.target.locator) : ""}`;
          if (last && last.key === key && !last.effect && action.type === "click") {
            throw new HarnessError("you just did exactly this and nothing changed on the page; try something else");
          }
          // Models often click a native dropdown before (or instead of) choosing in it: the click
          // chooses nothing, and would stay in the trace as a useless action. Say how instead.
          if (by === "ai" && action.type === "click" && action.target) {
            const options = await nativeDropdownOptions(live(ctx, action.target));
            if (options) {
              const ref = "ref" in decision ? decision.ref : undefined;
              const listed = options.slice(0, 15).map((o) => JSON.stringify(o)).join(", ") + (options.length > 15 ? ", …" : "");
              throw new HarnessError(
                redactor.redact(
                  `that is a native dropdown: clicking it chooses nothing. Use {"action":"select","ref":"${ref}","option":"…"} with one of its options: ${listed}`,
                ),
              );
            }
          }

          await opts.beforeAction?.(action, page);
          // Where the element is now, with a shot to go with it, in case it's gone after the action.
          const boxed = opts.screenshotDir ? highlightTarget(action) : undefined;
          const locateBoxed = () => live(ctx, boxed!);
          const beforeShot = boxed && (await shootBefore(page, locateBoxed));
          const before = await observe(page);
          // What the page was stopped from doing on its own, before this action, is not this action's.
          await blockedSince();
          const nav = navigationWatcher(page);
          let actionFailure: unknown;
          try {
            // Raced against Stop: with no time limit (a person recording), an action on an element
            // that never becomes usable would otherwise wait forever.
            await untilStopped(
              (async () => {
                await execute(ctx, action).catch((e: unknown) => {
                  if (e instanceof LoadTimeoutError) throw new RetryableError(e.message);
                  throw isActionFailure(e) ? new HarnessError(shortError(e)) : e;
                });
                activity("settling", "Waiting for the page to settle…");
                await settle(page, settleOpts);
              })(),
              opts.signal,
            );
          } catch (e) {
            if (e instanceof StoppedError) throw e;
            actionFailure = e;
          } finally {
            nav.stop();
          }
          // The action took the page off the test's sites (a link, a redirect, a form sent elsewhere):
          // the browser stopped it. That says more than whatever error the stopped navigation left.
          const left = await blockedSince();
          if (left) throw new HarnessError(`${blockedMessage(left, policy)}; do something else, or reply "fail" if the step needs that address`);
          if (actionFailure) throw actionFailure;
          const observed = diff(before, await observe(page), redactor);
          // A click that ticked or unticked a box is kept as the state it gave: a replayed click
          // toggles whatever the box is then, a check sets it (and "Already done" says which way).
          if (action.type === "click" && !observed.urlChanged && CHECK_ROLES.has(action.target.fingerprint?.role ?? "")) {
            const checked = await live(ctx, action.target).isChecked({ timeout: 2000 }).catch(() => undefined);
            if (checked !== undefined) action = { id: action.id, type: "check", target: action.target, checked };
          }
          if (action.type !== "assert") {
            action.observed = observed;
            const suggested = suggestAssertions(observed, test.file.baseURL);
            if (suggested.length) action.suggestedAssertions = suggested;
          }

          if (helped) action.decidedBy = "human";
          step.actions.push(action);
          made++;
          stats.actions++;
          const fragile = "target" in action && !!action.target?.fragile;
          if (fragile) stats.fragileLocators++;
          done.push(redactor.redact(doneLine(action)));
          last = { key, effect: hasEffect(observed) };
          lastError = undefined;
          actionError = undefined;
          // The page may have changed: earlier failures say nothing about it any more.
          failed.length = 0;
          failuresInARow = 0;
          // The box goes on the after-shot when the element is still on screen. After a navigation
          // the same locator may find a different element, so then it's the before-shot.
          const afterBox = boxed && !observed.urlChanged ? await measure(page, locateBoxed) : undefined;
          if (opts.screenshotDir) activity("settling", "Taking a screenshot…");
          const screenshot = await shoot(page, opts.screenshotDir, action.id);
          let highlight: Highlight | undefined;
          if (afterBox && screenshot) highlight = { screenshot, ...afterBox, moment: "after" };
          else if (beforeShot) {
            const file = await saveShot(opts.screenshotDir, `${action.id}-before`, beforeShot.image);
            if (file) highlight = { screenshot: file, box: beforeShot.box, viewport: beforeShot.viewport, moment: "before" };
          }
          emit({
            type: "action",
            stepId: step.id,
            actionId: action.id,
            summary: summarize(action),
            observed: action.observed,
            fragile,
            reason: decision.reason,
            decision: decisionIndex,
            ...(helped ? { by: "human" as const } : {}),
            screenshot,
            highlight,
            trace: action,
          });
        } catch (e) {
          if (e instanceof StoppedError) {
            step.status = "failed";
            step.failure = "stopped by the user";
            stopped = true;
            break;
          }
          if (!(e instanceof HarnessError)) throw e;
          lastError = actionError = redactor.redact(shortError(e));
          stats.rejections++;
          // A timeout may pass on the next try: don't forbid repeating it (it still counts below).
          if (!(e instanceof RetryableError) && !failed.some((f) => f.attempted === attempted)) {
            failed.push({ attempted, error: firstLine(lastError) });
          }
          failuresInARow++;
          emit({
            type: "rejected",
            stepId: step.id,
            message: lastError,
            attempted,
            reason: decision.reason,
            decision: decisionIndex,
            ...(helped ? { by: "human" as const } : {}),
          });
          if (failuresInARow >= maxFailures) {
            const why = `${failuresInARow} attempts in a row didn't work; last error: ${lastError}`;
            if (decider.asksForHelp) {
              // Instead of failing the step, the next decision goes to the person.
              stuck = why;
              failuresInARow = 0;
            } else {
              step.status = "failed";
              step.failure = why;
              break;
            }
          }
        }
      }

      const endShot = step.status === "failed" ? await shoot(page, opts.screenshotDir, `${step.id}-failed`) : undefined;
      emit({ type: "step-finished", stepId: step.id, status: step.status, failure: step.failure, screenshot: endShot });
      if (step.status === "failed" && test.file.settings.onStepFailure === "stop") stopped = true;

      const next = trace.steps[trace.steps.indexOf(step) + 1];
      if (opts.pauseAfterStep && next && !stopped && !opts.signal?.aborted) {
        const info = { stepId: step.id, next: { stepId: next.id, text: next.text } };
        const wait = opts.pauseAfterStep(info);
        if (wait) {
          emit({ type: "paused", afterStepId: info.stepId, next: info.next });
          await wait;
          // Stopped while paused: the steps left stay "not-run".
          if (opts.signal?.aborted) break;
          emit({ type: "resumed" });
        }
      }
    }
    await context.close();

    if (trace.steps.every((s) => s.status === "passed")) {
      emit({ type: "replay-started" });
      const total = trace.steps.reduce((n, s) => n + s.actions.length, 0);
      let replayed = 0;
      if (total) activity("replaying", `Replaying action 1 of ${total}…`);
      const result = await replay(trace, {
        browser,
        values: test.values,
        redactor,
        useStatePath: test.useStatePath,
        saveStatePath: test.saveStatePath,
        actionTimeout: opts.actionTimeout,
        assertTimeout: opts.assertTimeout,
        navigationTimeout: opts.navigationTimeout,
        settle: settleOpts,
        onAction: () => {
          replayed++;
          if (replayed < total) activity("replaying", `Replaying action ${replayed + 1} of ${total}…`);
        },
      });
      trace.replay = result;
      emit({ type: "replay-finished", ...result });
      if (result.passed) {
        trace.status = "complete";
        if (test.saveStatePath) emit({ type: "state-saved", path: test.saveStatePath });
      }
    }
  } finally {
    activity("closing", "Closing the browser…");
    await browser.close();
  }

  stats.durationMs = Date.now() - started;
  emit({ type: "run-finished", status: trace.status, stats });
  return { trace: redactor.redactDeep(trace), runId, logPath, stats };
}

/** Viewport screenshot for the UI; never fails the run. */
/** The option labels of a native single-choice <select>; null for any other element (or if it's gone). */
async function nativeDropdownOptions(loc: Locator): Promise<string[] | null> {
  return loc
    .evaluate((el) => (el instanceof HTMLSelectElement && !el.multiple && el.size <= 1 ? [...el.options].map((o) => o.label.trim()) : null), undefined, { timeout: 2000 })
    .catch(() => null);
}

async function shoot(page: Page, dir: string | undefined, name: string): Promise<string | undefined> {
  if (!dir) return undefined;
  const file = `${name}.jpg`;
  try {
    await page.screenshot({ path: join(dir, file), type: "jpeg", quality: 60, timeout: 5000 });
    return file;
  } catch {
    return undefined;
  }
}

/** The element's box and a shot of the page, kept in memory: only saved if the box can't go on the after-shot. */
async function shootBefore(page: Page, locate: () => Locator): Promise<{ image: Buffer; box: Box; viewport: Highlight["viewport"] } | undefined> {
  const m = await measure(page, locate);
  if (!m) return undefined;
  try {
    return { image: await page.screenshot({ type: "jpeg", quality: 60, timeout: 5000 }), ...m };
  } catch {
    return undefined;
  }
}

async function saveShot(dir: string | undefined, name: string, image: Buffer): Promise<string | undefined> {
  if (!dir) return undefined;
  const file = `${name}.jpg`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), image);
    return file;
  } catch {
    return undefined;
  }
}

function firstLine(text: string, max = 200): string {
  const line = text.split("\n")[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** What the model asked for, in one line (for rejected attempts). */
function describeDecision(d: ActingDecision): string {
  const parts: string[] = [d.action];
  if ("ref" in d && d.ref) parts.push(`[ref=${d.ref}]`);
  if (d.action === "goto") parts.push(d.url);
  if (d.action === "fill") parts.push(`= ${d.value}`);
  if (d.action === "select") parts.push(`= ${d.option}`);
  if (d.action === "check") parts.push(`= ${d.checked}`);
  if (d.action === "press") parts.push(d.key);
  if (d.action === "assert") parts.push(d.kind, ...(d.expected !== undefined ? [`"${d.expected}"`] : []));
  return parts.join(" ");
}

/**
 * Did the action itself fail in a way the model can fix (element not editable, timeout, strict-mode
 * violation, assertion not met)? JS errors from browser-side code are harness bugs, not feedback.
 */
function isActionFailure(e: unknown): boolean {
  if (e instanceof VerifyError || e instanceof BlockedError) return true;
  if (!(e instanceof Error)) return false;
  // Playwright colours matcher messages when stdout is a terminal.
  const msg = e.message.replace(/\u001b\[[0-9;]*m/g, "").trimStart();
  if (/\b(ReferenceError|TypeError|SyntaxError)\b/.test(msg)) return false;
  return e.name === "TimeoutError" || /^(Error: )?(locator|page|keyboard|expect\(|elementHandle)/.test(msg);
}

async function toTraceAction(
  page: Page,
  ctx: ExecContext,
  snap: Snapshot,
  d: ActingDecision,
  id: string,
  test: LoadedTest,
  redactor: Redactor,
  synth: { testIdAttribute: string },
): Promise<TraceAction> {
  // Variables must be declared.
  const texts = [
    "value" in d ? d.value : undefined,
    "expected" in d ? d.expected : undefined,
    "url" in d ? d.url : undefined,
    "option" in d ? d.option : undefined,
  ];
  for (const t of texts) {
    for (const name of t ? placeholdersIn(t) : []) {
      if (!(name in test.values)) {
        throw new HarnessError(
          `unknown variable {{${name}}}; available: ${Object.keys(test.values).map((v) => `{{${v}}}`).join(", ") || "none"}`,
        );
      }
    }
  }

  const target = async (ref: string, roles?: Set<string>, verb?: string, forAssertion = false): Promise<Target> => {
    const node = snap.byRef.get(ref);
    if (!node) throw new HarnessError(`ref ${ref} is not on the current page; use a ref from the page shown`);
    if (isInIframe(node)) throw new HarnessError(`ref ${ref} is inside an iframe, which is not supported yet`);
    if (roles && !roles.has(node.role)) {
      throw new HarnessError(`can't ${verb} ${describe(node)} [ref=${ref}]: it is a ${node.role}`);
    }
    const handle = await resolveRef(page, ref);
    try {
      return await synthesizeTarget(page, ref, node, handle, redactor, { ...synth, forAssertion });
    } finally {
      await handle.dispose();
    }
  };

  switch (d.action) {
    case "goto":
      return { id, type: "goto", url: d.url };
    case "click":
      return { id, type: "click", target: await target(d.ref) };
    case "fill":
      return { id, type: "fill", target: await target(d.ref, FILL_ROLES, "fill"), value: d.value };
    case "select":
      return { id, type: "select", target: await target(d.ref, SELECT_ROLES, "select an option in"), option: d.option };
    case "check":
      return { id, type: "check", target: await target(d.ref, CHECK_ROLES, "check"), checked: d.checked };
    case "press":
      return { id, type: "press", key: d.key, target: d.ref ? await target(d.ref) : undefined };
    case "assert": {
      const needs = (cond: boolean, msg: string) => {
        if (!cond) throw new HarnessError(msg);
      };
      if (d.kind === "url") needs(d.expected !== undefined, 'a "url" assertion needs "expected"');
      if (d.kind === "text" || d.kind === "value") {
        needs(d.ref !== undefined && d.expected !== undefined, `a "${d.kind}" assertion needs "ref" and "expected"`);
      }
      if (d.kind === "visible" || d.kind === "hidden") {
        needs(d.ref !== undefined || d.expected !== undefined, `a "${d.kind}" assertion needs "ref" or "expected"`);
      }
      let t: Target | undefined;
      if (d.ref) t = await target(d.ref, undefined, undefined, true);
      else if (d.kind === "visible" && d.expected !== undefined) {
        t = redactor.redactDeep(await textTarget(page, substitute(d.expected, ctx.values), ctx.assertTimeout));
      } else if (d.kind === "hidden" && d.expected !== undefined) {
        t = { locator: { kind: "text", text: d.expected }, alternates: [], fragile: false };
      }
      return { id, type: "assert", kind: d.kind, target: t, expected: d.expected };
    }
  }
}

/** The status line while an action runs. Never shows typed values: only the element and the URL. */
function actionLabel(a: TraceAction): string {
  const el = "target" in a && a.target ? targetName(a.target) : "";
  switch (a.type) {
    case "goto":
      return `Navigating to ${clip(a.url, 60)}…`;
    case "click":
      return `Clicking ${el || "the element"}…`;
    case "fill":
      return `Typing into ${el || "the field"}…`;
    case "select":
      return `Choosing an option in ${el || "the list"}…`;
    case "check":
      return `${a.checked ? "Checking" : "Unchecking"} ${el || "the box"}…`;
    case "press":
      return `Pressing ${a.key}…`;
    case "assert":
      return "Checking the page…";
  }
}

function targetName(t: NonNullable<Extract<TraceAction, { type: "click" }>["target"]>): string {
  const f = t.fingerprint;
  const name = f?.name?.trim() || f?.text?.trim();
  if (name) return `“${clip(name.replace(/\s+/g, " "), 40)}”`;
  return f?.role ? `the ${f.role}` : "";
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * An action as the model reads it under "Already done": the element in the page's own words
 * (`click button "Theme Light"`), as the snapshot shows elements. In Playwright code the model took
 * these lines for something else (seen with Qwen3.5-9B: "they're trying to use getByRole selectors
 * which aren't refs") and did the step again.
 */
function doneLine(a: TraceAction): string {
  const el = "target" in a && a.target ? elementWords(a.target) : "";
  switch (a.type) {
    case "goto":
      return `goto ${a.url}`;
    case "click":
      return `click ${el}`;
    case "fill":
      return `fill ${el} = ${a.value}`;
    case "select":
      return `select ${el} = ${a.option}`;
    case "check":
      return `check ${el} = ${a.checked}`;
    case "press":
      return `press ${a.key}${el ? ` on ${el}` : ""}`;
    case "assert":
      return `assert ${a.kind}${el ? ` ${el}` : ""}${a.expected !== undefined ? ` "${a.expected}"` : ""}`;
  }
}

/**
 * `button "Theme Light"`, as in the snapshot, with where it is when the locator needed that
 * (`button "Add to cart" in listitem "Blue Mug"`); the locator's code when it had no role or name.
 */
function elementWords(t: NonNullable<Extract<TraceAction, { type: "click" }>["target"]>): string {
  const f = t.fingerprint;
  const name = (f?.name?.trim() || f?.text?.trim())?.replace(/\s+/g, " ");
  const el = f?.role && name ? `${f.role} ${JSON.stringify(clip(name, 80))}` : name ? JSON.stringify(clip(name, 80)) : undefined;
  if (!el) return toCode(t.locator);
  const l = t.locator;
  if (l.kind === "within") return `${el} in ${locatorWords(l.container)}`;
  if (l.kind === "nth") return `${el} (number ${l.index + 1} of its kind)`;
  return el;
}

/** A locator in the snapshot's words, for the container of a scoped one. */
function locatorWords(l: Locator_): string {
  switch (l.kind) {
    case "role":
      return l.name ? `${l.role} ${JSON.stringify(clip(l.name, 60))}` : l.role;
    case "label":
    case "placeholder":
    case "text":
      return JSON.stringify(clip(l.text, 60));
    case "within":
      return `${locatorWords(l.inner)} in ${locatorWords(l.container)}`;
    default:
      return toCode(l);
  }
}

/** Candidate assertions from what an action visibly did. For human review only. */
function suggestAssertions(o: Observed, baseURL: string): SuggestedAssertion[] {
  const out: SuggestedAssertion[] = [];
  if (o.urlChanged) {
    const u = new URL(o.urlChanged);
    const base = new URL(baseURL);
    out.push({ kind: "url", expected: u.origin === base.origin ? u.pathname + u.search : u.href });
  }
  for (const x of o.appeared ?? []) {
    const m = /^(heading|alert|status|dialog|alertdialog) (".*")$/.exec(x);
    if (m) out.push({ kind: "visible", expected: JSON.parse(m[2]!) as string });
  }
  return out;
}
