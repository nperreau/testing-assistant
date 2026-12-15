/**
 * Runs explorations for the UI: one at a time (one browser, usually one local GPU).
 * Every event is kept in memory for live listeners and appended to the run's events.jsonl,
 * so a finished run's chat can be shown again later. "thinking" (the reply being written) and
 * "activity" (what the run is busy with) are the exception: they only go to live listeners, and
 * only the latest of each is kept.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { AiDecider } from "../agent/ai-decider.ts";
import { AssistedDecider } from "../agent/assisted-decider.ts";
import type { Decider } from "../agent/decider.ts";
import { explore, type ExploreEvent } from "../agent/explore.ts";
import { resumableSteps, type ResumableStep } from "../agent/resume.ts";
import { SetupError } from "../browser/perform.ts";
import { HumanDecider, type CaptureChannel } from "../human/decider.ts";
import { OverlayChannel } from "../human/overlay.ts";
import { ProviderError } from "../llm/backends/openai-compatible.ts";
import { loadTest, TestFileError } from "../testfile.ts";
import { modelFor, type ModelChoice, type SettingsStore } from "./settings.ts";
import { ValidationError, type RunMeta, type Workspace } from "./workspace.ts";

/**
 * Who decides a run's actions: a model (by profile), or the person, in the browser. `askHuman`:
 * the model hands a turn to the person in the browser when it is stuck.
 */
export type RunChoice = (ModelChoice & { askHuman?: boolean }) | { decider: "human" };

/** Events as the UI sees them: the explorer's, plus the server's own. */
export type UiEvent = (ExploreEvent | { type: "run-error"; message: string } | { type: "run-closed"; meta: RunMeta }) & { ts: string };

type Listener = (e: UiEvent) => void;

interface ActiveRun {
  meta: RunMeta;
  events: UiEvent[];
  listeners: Set<Listener>;
  abort: AbortController;
  done: Promise<void>;
  /** Step by step: still pausing between steps ("Run to the end" turns it off). */
  stepByStep: boolean;
  /** Set while paused between steps; calling it lets the run go on. */
  resume?: () => void;
  /** The reply being written right now, for listeners that join mid-reply. */
  thinking?: UiEvent;
  /** What the run is busy with right now, for listeners that join mid-way. */
  activity?: UiEvent;
}

export class Busy extends Error {}

export class RunManager {
  private active?: ActiveRun;

  constructor(
    private readonly ws: Workspace,
    private readonly settings: SettingsStore,
    private readonly opts: {
      config: { promptVariant: string; maxSnapshotTokens: number };
      /**
       * How human runs (and assisted ones, when the AI asks for help) get the person's picks.
       * Default: the overlay, in a visible browser. Tests pass a scripted person and a hidden browser.
       */
      human?: { channel(): CaptureChannel; headed: boolean };
    },
  ) {
    ws.isActive = (runId) => this.active?.meta.runId === runId && this.active.meta.status === "running";
  }

  get current(): RunMeta | undefined {
    return this.active?.meta.status === "running" ? this.active.meta : undefined;
  }

  /**
   * How far a run that didn't complete can be resumed: the steps it passed that the test still
   * starts with (see `resumableSteps`), 0 for none. A new run can start at any step from 1 to
   * `steps + 1` (at most `total`), replaying the ones before it.
   */
  resumable(testId: string, runId: string): { steps: number; total: number } {
    const test = loadTest(this.ws.testPath(testId));
    return { steps: this.resumeSteps(testId, runId, test.steps).length, total: test.steps.length };
  }

  private resumeSteps(testId: string, runId: string, steps: { id: string; text: string }[]): ResumableStep[] {
    const meta = this.ws.runs(testId).find((r) => r.runId === runId);
    if (!meta || meta.status === "running" || meta.status === "complete") return [];
    return resumableSteps(this.events(testId, runId) as ExploreEvent[], steps);
  }

  /**
   * `stepByStep` pauses after each step until `continue` is called. A human run always shows the
   * browser: that's where the person picks. `resumeFrom`, a run of this test that didn't complete:
   * the steps before `fromStep` (1-based; default: the first step it didn't pass) are replayed as
   * it recorded them, and the rest explored. From step 1 is a plain run.
   */
  start(testId: string, choice: RunChoice, headed: boolean, stepByStep = false, resumeFrom?: string, fromStep?: number): RunMeta {
    if (this.current) throw new Busy(`a run is already going (${this.current.testName}); stop it first`);
    const s = this.settings.get();
    const testPath = this.ws.testPath(testId);
    this.ws.loadEnv();
    const test = loadTest(testPath);
    let resume: { runId: string; steps: ResumableStep[] } | undefined;
    if (resumeFrom) {
      const steps = this.resumeSteps(testId, resumeFrom, test.steps);
      if (!steps.length) throw new ValidationError("that run has no passed steps the test still starts with: nothing to resume");
      const last = Math.min(steps.length + 1, test.steps.length);
      const from = fromStep ?? last;
      if (!Number.isInteger(from) || from < 1 || from > last) {
        throw new ValidationError(`that run can be resumed from step 1 to ${last}, not ${from}`);
      }
      if (from > 1) resume = { runId: resumeFrom, steps: steps.slice(0, from - 1) };
    }
    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
    const dir = this.ws.runDir(testId, runId);
    mkdirSync(join(dir, "shots"), { recursive: true });

    const warnings: string[] = [];
    let decider: Decider;
    let resolved: ReturnType<typeof modelFor>["resolved"];
    if ("decider" in choice) {
      // The overlay's Stop ends the run as the app's Stop does.
      decider = new HumanDecider(this.opts.human?.channel() ?? new OverlayChannel({ onStop: () => this.stop(runId) }));
      headed = this.opts.human?.headed ?? true;
    } else {
      const built = modelFor(choice, s, (m) => warnings.push(m));
      resolved = built.resolved;
      if ("profileId" in choice) this.settings.setLastProfile(choice.profileId);
      const ai = new AiDecider(built.model, {
        promptVariant: this.opts.config.promptVariant,
        requireReason: built.model.requireReason ?? s.requireReason,
        streamReplies: true,
        screenshots: resolved?.screenshots,
      });
      decider = ai;
      if (choice.askHuman) {
        // The person helps in the browser window: it has to be visible from the start.
        decider = new AssistedDecider(ai, new HumanDecider(this.opts.human?.channel() ?? new OverlayChannel({ onStop: () => this.stop(runId) })));
        headed = this.opts.human?.headed ?? true;
      }
    }
    const reasoning = resolved?.reasoning;

    const meta: RunMeta = {
      runId,
      testId,
      testName: test.file.name,
      model: decider.id,
      ...(decider.kind === "human" ? { decider: "human" as const } : {}),
      ...(decider.asksForHelp ? { askHuman: true as const } : {}),
      startedAt: new Date().toISOString(),
      status: "running",
      stepsTotal: test.steps.length,
      ...(reasoning ? { reasoning } : {}),
      ...(resolved ? { profile: resolved } : {}),
      ...(stepByStep ? { stepByStep: true as const } : {}),
      ...(resume ? { resumedFrom: { runId: resume.runId, steps: resume.steps.length } } : {}),
      owner: { host: hostname(), pid: process.pid },
    };
    const run: ActiveRun = {
      meta,
      events: [],
      listeners: new Set(),
      abort: new AbortController(),
      done: Promise.resolve(),
      stepByStep,
    };
    this.active = run;
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));

    const push = (e: ExploreEvent | { type: "run-error"; message: string } | { type: "run-closed"; meta: RunMeta }) => {
      const ev = { ...e, ts: new Date().toISOString() } as UiEvent;
      if (ev.type === "thinking") {
        run.thinking = ev;
      } else if (ev.type === "activity") {
        run.activity = ev;
      } else {
        // A warning comes in the middle of something; anything else ends what was going on.
        if (ev.type !== "warning") {
          run.thinking = undefined;
          run.activity = undefined;
        }
        run.events.push(ev);
        appendFileSync(join(dir, "events.jsonl"), JSON.stringify(ev) + "\n");
      }
      for (const l of run.listeners) l(ev);
      // Warnings raised while the model works (truncation, strategy step-down) go into the chat too.
      while (warnings.length) push({ type: "warning", message: warnings.shift()! });
    };

    run.done = (async () => {
      try {
        const result = await explore({
          test,
          decider,
          runId,
          signal: run.abort.signal,
          screenshotDir: join(dir, "shots"),
          channel: s.channel || undefined,
          headed,
          maxSnapshotTokens: this.opts.config.maxSnapshotTokens,
          maxActionsPerStep: s.maxActionsPerStep,
          maxFailuresInARow: s.maxFailuresInARow,
          navigationTimeout: s.pageLoadTimeout * 1000,
          runsDir: this.ws.runsDir(testId),
          onEvent: push,
          pauseAfterStep: stepByStep ? () => this.pause(run) : undefined,
          resume,
        });
        writeFileSync(join(dir, "trace.json"), JSON.stringify(result.trace, null, 2) + "\n");
        meta.stepsPassed = result.trace.steps.filter((x) => x.status === "passed").length;
        meta.status = run.abort.signal.aborted ? "stopped" : result.trace.status;
      } catch (e) {
        const known = e instanceof ProviderError || e instanceof SetupError || e instanceof TestFileError;
        const message = known ? (e as Error).message : `unexpected error: ${(e as Error).stack ?? e}`;
        if (run.abort.signal.aborted && !known) {
          // Stopped mid-way: whatever broke after that is a consequence of the stop, not an error.
          meta.status = "stopped";
        } else {
          meta.status = "error";
          meta.error = message.split("\n")[0];
          push({ type: "run-error", message });
        }
      } finally {
        run.resume = undefined;
        meta.finishedAt = new Date().toISOString();
        writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
        push({ type: "run-closed", meta: { ...meta } });
        run.listeners.clear();
      }
    })();
    return { ...meta };
  }

  stop(runId: string): boolean {
    if (this.active?.meta.runId !== runId || this.active.meta.status !== "running") return false;
    this.active.abort.abort();
    return true;
  }

  /**
   * Lets a paused step-by-step run go on to its next step. With `toEnd`, it stops pausing.
   * False when that run isn't paused (a second click does nothing).
   */
  continue(runId: string, toEnd = false): boolean {
    const a = this.active;
    if (a?.meta.runId !== runId || a.meta.status !== "running" || !a.resume) return false;
    if (toEnd) a.stepByStep = false;
    const go = a.resume;
    a.resume = undefined;
    go();
    return true;
  }

  /** Waits for `continue` or Stop. Once "Run to the end" was pressed, doesn't pause. */
  private pause(run: ActiveRun): Promise<void> | undefined {
    const signal = run.abort.signal;
    if (!run.stepByStep || signal.aborted) return undefined;
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        run.resume = undefined;
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      run.resume = done;
    });
  }

  /** Waits for the active run (tests). */
  async idle() {
    await this.active?.done;
  }

  /**
   * Past events, then live ones until the run closes. Returns an unsubscribe function.
   * For finished runs, reads events.jsonl.
   */
  subscribe(testId: string, runId: string, listener: Listener, onEnd: () => void): () => void {
    const a = this.active;
    if (a && a.meta.runId === runId && a.meta.testId === testId) {
      for (const e of a.events) listener(e);
      if (a.activity) listener(a.activity);
      if (a.thinking) listener(a.thinking);
      if (a.meta.status !== "running") {
        onEnd();
        return () => {};
      }
      const l: Listener = (e) => {
        listener(e);
        if (e.type === "run-closed") onEnd();
      };
      a.listeners.add(l);
      return () => a.listeners.delete(l);
    }
    for (const e of this.events(testId, runId)) listener(e);
    onEnd();
    return () => {};
  }

  events(testId: string, runId: string): UiEvent[] {
    const p = join(this.ws.runDir(testId, runId), "events.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as UiEvent);
  }
}
