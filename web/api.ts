/**
 * Talking to the local server. Every call carries the session token from the page.
 */
import type { UiEvent } from "../src/server/runs.ts";
import type { Profile, ProviderModels, PublicSettings, Settings } from "../src/server/settings.ts";
import type { ModelInfo } from "../src/server/profiles.ts";
import type { CheckResult } from "../src/server/capabilities.ts";
import type { RunMeta, SaveTest, TestDto, TestSummary } from "../src/server/workspace.ts";
import type { Trace } from "../src/trace/trace.schema.ts";
import type { DecisionLogEntry } from "../src/llm/log.ts";
import type { StepDraft } from "../src/agent/draft-steps.ts";
import type { ImportedTest } from "../src/squash/convert.ts";
import type { SquashImportResult } from "../src/server/workspace.ts";
import type { BrowserOption, InstallState } from "../src/browser/browsers.ts";

export type { BrowserOption, InstallState, ImportedTest, SquashImportResult, StepDraft, UiEvent, ModelInfo, Profile, ProviderModels, CheckResult, PublicSettings, Settings, RunMeta, SaveTest, TestDto, TestSummary, Trace, DecisionLogEntry };
export type Provider = PublicSettings["providers"][number];
export interface SquashConnectInput {
  url: string;
  auth: "token" | "basic";
  username?: string;
  /** Empty: keep the stored token/password. */
  secret?: string;
}
export interface SquashImportOptions {
  checks: boolean;
  prerequisite: boolean;
}
export type SquashPreview = {
  results: ({ ok: true; test: ImportedTest; existing: { id: string; name: string }[] } | { ok: false; testCaseId: number; error: string })[];
  unknown: string[];
};
export type SquashImported = {
  results: ((SquashImportResult & { ok: true }) | { ok: false; testCaseId: number; error: string })[];
  settings: PublicSettings;
};

/**
 * Who decides the run's actions: a model profile, or the person, in the browser. `askHuman`: the
 * model hands the person a turn in the browser when it is stuck.
 */
export type RunChoice = { profileId: string; askHuman?: boolean } | { decider: "human" };

export interface RunOptions {
  headed: boolean;
  /** Pause after each step until Continue is pressed. */
  stepByStep?: boolean;
  /** A run of this test that didn't complete: replay the steps it passed before `fromStep`, then explore the rest. */
  resumeFrom?: string;
  /** With `resumeFrom`: the step to start exploring at (1-based). */
  fromStep?: number;
}

const TOKEN = document.querySelector<HTMLMetaElement>('meta[name="ui-token"]')?.content ?? "";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: { "x-ui-token": TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string })?.error ?? `HTTP ${res.status}`);
  return data as T;
}

const t = (s: string) => encodeURIComponent(s);

export const api = {
  state: () =>
    call<{ workspace: string; tests: TestSummary[]; settings: PublicSettings; activeRun: RunMeta | null }>("GET", "state"),
  models: () => call<ProviderModels[]>("GET", "models"),
  checkProvider: (provider: Provider, apiKey?: string) => call<ProviderModels>("POST", "providers/check", { provider, apiKey }),
  saveSettings: (settings: Settings, apiKeys: Record<string, string>) => call<PublicSettings>("PUT", "settings", { settings, apiKeys }),
  /** Turns pasted text into a draft of steps (not saved). Can take a while on local models. */
  draftSteps: (text: string, profileId: string, baseURL: string | undefined, signal?: AbortSignal) =>
    call<StepDraft & { warnings: string[] }>("POST", "draft-steps", { text, profileId, baseURL }, signal),
  /**
   * What a provider's model can do: its server's description plus a live test, cached per model
   * (`refresh` tests again). The test may load the model.
   */
  checkModel: (providerId: string, model: string, refresh: boolean, signal?: AbortSignal) =>
    call<CheckResult>("POST", "models/check", { providerId, model, refresh }, signal),
  /** Adds (and saves) a profile for a provider's model, with what checkModel finds. */
  addProfile: (providerId: string, model: string) =>
    call<{ settings: PublicSettings; profileId: string; error: string | null }>("POST", "profiles", { providerId, model }),
  connectProvider: (url: string, name?: string, apiKey?: string) =>
    call<{ settings: PublicSettings; providerId: string; models: { id: string; detail?: string }[]; suggestedModel?: string }>(
      "POST",
      "providers/connect",
      { url, name, apiKey },
    ),

  /** Browsers to explore with, and the progress of a Playwright browser install. */
  browsers: () => call<{ browsers: BrowserOption[]; install: InstallState | null }>("GET", "browsers"),
  installBrowser: (browser: string) => call<{ install: InstallState | null }>("POST", "browsers/install", { browser }),
  cancelInstall: () => call<{ cancelled: boolean }>("POST", "browsers/cancel"),

  /** Checks and saves the Squash TM connection. */
  squashConnect: (input: SquashConnectInput) => call<PublicSettings>("PUT", "squash", input),
  /** Reads test cases (ids or links) without saving anything. */
  squashPreview: (refs: string, opts: SquashImportOptions) => call<SquashPreview>("POST", "squash/preview", { refs, ...opts }),
  squashImport: (items: { testCaseId: number; datasetId?: number }[], baseURL: string, opts: SquashImportOptions) =>
    call<SquashImported>("POST", "squash/import", { items, baseURL, ...opts }),

  tests: () => call<TestSummary[]>("GET", "tests"),
  createTest: (name: string, baseURL?: string) => call<{ id: string }>("POST", "tests", { name, baseURL }),
  test: (id: string) => call<TestDto>("GET", `tests/${t(id)}`),
  saveTest: (id: string, body: SaveTest) => call<TestDto>("PUT", `tests/${t(id)}`, body),
  deleteTest: (id: string) => call<{ ok: true }>("DELETE", `tests/${t(id)}`),
  renameTest: (id: string, name: string) => call<{ ok: true }>("PATCH", `tests/${t(id)}`, { name }),
  duplicateTest: (id: string) => call<{ id: string }>("POST", `tests/${t(id)}/duplicate`),

  runs: (testId: string) => call<RunMeta[]>("GET", `tests/${t(testId)}/runs`),
  startRun: (testId: string, choice: RunChoice, opts: RunOptions) =>
    call<RunMeta>("POST", `tests/${t(testId)}/runs`, { ...choice, ...opts }),
  /** How many of a run's first steps a new run could replay instead of exploring again (0: none). */
  resumable: (testId: string, runId: string) => call<{ steps: number; total: number }>("GET", `tests/${t(testId)}/runs/${t(runId)}/resumable`),
  stopRun: (testId: string, runId: string) => call<{ stopped: boolean }>("POST", `tests/${t(testId)}/runs/${t(runId)}/stop`),
  /** Lets a paused step-by-step run go on; `toEnd` stops the pausing. */
  continueRun: (testId: string, runId: string, toEnd = false) =>
    call<{ continued: boolean }>("POST", `tests/${t(testId)}/runs/${t(runId)}/continue`, { toEnd }),
  trace: (testId: string, runId: string) => call<Trace>("GET", `tests/${t(testId)}/runs/${t(runId)}/trace`),
  decision: (testId: string, runId: string, n: number) =>
    call<DecisionLogEntry>("GET", `tests/${t(testId)}/runs/${t(runId)}/decisions/${n}`),

  shotUrl: (testId: string, runId: string, file: string) =>
    `/api/tests/${t(testId)}/runs/${t(runId)}/shots/${t(file)}?token=${TOKEN}`,

  /** Streams a run's events (past ones first). Returns a function that stops listening. */
  events(testId: string, runId: string, onEvent: (e: UiEvent) => void, onEnd: () => void): () => void {
    const es = new EventSource(`/api/tests/${t(testId)}/runs/${t(runId)}/events?token=${TOKEN}`);
    es.onmessage = (m) => onEvent(JSON.parse(m.data) as UiEvent);
    es.addEventListener("end", () => {
      es.close();
      onEnd();
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) onEnd();
    };
    return () => es.close();
  },
};
