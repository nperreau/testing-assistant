/**
 * The UI server end to end: security checks, test CRUD, settings and keys, and a full run with
 * the scripted model streamed over SSE (no LLM needed).
 */
import { request } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import type { Decision } from "../src/agent/actions.schema.ts";
import { loadConfig } from "../src/config.ts";
import type { CaptureChannel } from "../src/human/decider.ts";
import { refAtPoint } from "../src/human/tags.ts";
import { startUiServer, type UiServer } from "../src/server/http.ts";
import { RunManager } from "../src/server/runs.ts";
import { SettingsStore } from "../src/server/settings.ts";
import { Workspace } from "../src/server/workspace.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");

/**
 * The person in human runs: points at elements, takes the action offered first, and fills in
 * values. What to do next depends only on the step and how many actions it has so far.
 */
const person: CaptureChannel = {
  async ask(turn, tools) {
    const p = tools.page;
    const pick = async (loc: Locator) => {
      const b = (await loc.boundingBox())!;
      const ref = await refAtPoint(p, b.x + b.width / 2, b.y + b.height / 2);
      return tools.choices(ref!)!.choices[0]!.decision;
    };
    switch (`${turn.stepId}:${turn.done.length}`) {
      case "s1:0":
        return { action: "goto", url: "/login" };
      case "s2:0":
        return { ...(await pick(p.getByLabel("Email"))), value: "{{EMAIL}}" } as Decision;
      case "s2:1":
        return { ...(await pick(p.getByLabel("Password"))), value: "{{PASSWORD}}" } as Decision;
      case "s2:2":
        return pick(p.getByRole("button", { name: "Sign in" }));
      case "s3:0":
        return pick(p.getByRole("heading", { name: "Welcome" }));
      default:
        return { action: "done" };
    }
  },
};

let site: RunningSite;
let ui: UiServer;
let runs: RunManager;
let wsDir: string;

beforeAll(async () => {
  site = await startSite();
  const root = mkdtempSync(join(tmpdir(), "explorer-ui-"));
  wsDir = join(root, "tests");
  const ws = new Workspace(wsDir);
  writeFileSync(join(wsDir, ".env"), "EMAIL=alice@example.com\nPASSWORD=hunter2\n");
  ws.loadEnv();
  const login = readFileSync(join(CASES, "login.yaml"), "utf8")
    .replace("http://127.0.0.1:3000", site.url)
    .replace(/^saveState:.*$/m, "");
  writeFileSync(join(wsDir, "login.yaml"), login);
  cpSync(join(CASES, "login.decisions.json"), join(root, "login.decisions.json"));

  const settings = new SettingsStore(join(root, ".explorer"));
  settings.save({ ...settings.get(), channel: loadConfig().browser.channel ?? "chrome" });
  runs = new RunManager(ws, settings, {
    config: { promptVariant: "v1", maxSnapshotTokens: 6000 },
    human: { channel: () => person, headed: false },
  });
  ui = await startUiServer({ ws, settings, runs, port: 0 });
});

afterAll(async () => {
  await ui?.close();
  await site?.close();
});

const api = async (method: string, path: string, body?: unknown, token = ui.token) => {
  const res = await fetch(`${ui.url}api/${path}`, {
    method,
    headers: { "x-ui-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : undefined };
};

type Ev = { type: string; [k: string]: unknown };

/** Collects a live run's events (a paused run's SSE stream never ends, so tests listen directly). */
function collect(runId: string) {
  const events: Ev[] = [];
  let check = () => {};
  runs.subscribe("login", runId, (e) => {
    events.push(e as unknown as Ev);
    check();
  }, () => {});
  return {
    events,
    until: (pred: (es: Ev[]) => boolean) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; last event: ${events.at(-1)?.type}`)), 20_000);
        check = () => {
          if (pred(events)) {
            clearTimeout(timer);
            check = () => {};
            resolve();
          }
        };
        check();
      }),
  };
}

/** Raw request with a chosen Host header (fetch won't let us set it). */
function withHost(host: string): Promise<number> {
  const u = new URL(ui.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: "/", headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("security", () => {
  test("only 127.0.0.1/localhost hosts (blocks DNS rebinding)", async () => {
    expect(await withHost("evil.example:80")).toBe(403);
    expect(await withHost(new URL(ui.url).host)).toBe(200);
  });
  test("the API needs the session token; the page carries it", async () => {
    expect((await api("GET", "state", undefined, "wrong")).status).toBe(401);
    const html = await (await fetch(ui.url)).text();
    expect(html).toContain(ui.token);
  });
  test("state-changing calls must be JSON", async () => {
    const res = await fetch(`${ui.url}api/tests`, { method: "POST", headers: { "x-ui-token": ui.token }, body: "name=x" });
    expect(res.status).toBe(415);
  });
});

describe("tests and settings", () => {
  test("create, edit, validate, delete", async () => {
    const created = await api("POST", "tests", { name: "My Flow" });
    expect(created.status).toBe(201);
    const id = created.data.id as string;
    expect(id).toBe("my-flow");

    const bad = await api("PUT", `tests/${id}`, {
      name: "My Flow",
      baseURL: site.url,
      steps: ["Log in with {{USER}}"],
      variables: [],
      onStepFailure: "stop",
    });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toMatch(/\{\{USER\}\}/);

    const ok = await api("PUT", `tests/${id}`, {
      name: "My Flow",
      baseURL: site.url,
      steps: ["Go to /login", "  ", "Log in with {{USER}} and {{PIN}}"],
      variables: [
        { name: "USER", secret: false, value: "bob" },
        { name: "PIN", secret: true, value: "9999-secret" },
      ],
      onStepFailure: "continue",
    });
    expect(ok.status).toBe(200);
    expect(ok.data.steps).toEqual(["Go to /login", "Log in with {{USER}} and {{PIN}}"]);
    expect(ok.data.variables).toEqual([
      { name: "USER", secret: false, value: "bob", hasValue: true },
      { name: "PIN", secret: true, value: undefined, hasValue: true },
    ]);
    expect(JSON.stringify((await api("GET", `tests/${id}`)).data)).not.toContain("9999-secret");
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).not.toContain("9999");
    expect(readFileSync(join(wsDir, ".env"), "utf8")).toContain("PIN=9999-secret");

    // Translating is on by default and then left out of the file; turned off, it is written.
    expect(ok.data.translate).toBe(true);
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).not.toContain("translate");
    const off = await api("PUT", `tests/${id}`, { ...ok.data, variables: [{ name: "USER", secret: false }, { name: "PIN", secret: true }], translate: false });
    expect(off.status).toBe(200);
    expect(off.data.translate).toBe(false);
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).toMatch(/onStepFailure: continue\n\s+translate: false/);
    expect((await api("GET", `tests/${id}`)).data.translate).toBe(false);

    // Where the browser may go: the site's own host only and no plain http, unless the test says otherwise.
    expect(ok.data).toMatchObject({ allowedDomains: [], blockHttp: true });
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).not.toMatch(/allowedDomains|blockHttp/);
    const vars = [{ name: "USER", secret: false }, { name: "PIN", secret: true }];
    const wider = await api("PUT", `tests/${id}`, {
      ...ok.data,
      variables: vars,
      allowedDomains: ["https://Login.Example.com/start", " *.example.org ", "login.example.com"],
      blockHttp: false,
    });
    expect(wider.status).toBe(200);
    expect(wider.data).toMatchObject({ allowedDomains: ["login.example.com", "*.example.org"], blockHttp: false });
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).toMatch(/blockHttp: false/);
    const notAHost = await api("PUT", `tests/${id}`, { ...ok.data, variables: vars, allowedDomains: ["not a host"] });
    expect(notAHost.status).toBe(400);
    expect(notAHost.data.error).toMatch(/allowedDomains: a host like/);
    // A site on plain http that isn't this computer needs the block turned off.
    const plain = await api("PUT", `tests/${id}`, { ...ok.data, variables: vars, baseURL: "http://intranet.example.com" });
    expect(plain.status).toBe(400);
    expect(plain.data.error).toMatch(/is plain http, which the test blocks/);
    expect((await api("PUT", `tests/${id}`, { ...ok.data, variables: vars, baseURL: "http://intranet.example.com", blockHttp: false })).status).toBe(200);

    // The start page: none by default; kept through a save; only on the test's own hosts.
    expect(ok.data.startURL).toBe("");
    const start = await api("PUT", `tests/${id}`, { ...ok.data, variables: vars, startURL: " /OpcenterRDnL/ " });
    expect(start.status).toBe(200);
    expect(start.data.startURL).toBe("/OpcenterRDnL/");
    expect(readFileSync(join(wsDir, "my-flow.yaml"), "utf8")).toMatch(/^startURL: \/OpcenterRDnL\/$/m);
    const away = await api("PUT", `tests/${id}`, { ...start.data, variables: vars, startURL: "https://elsewhere.example.com/" });
    expect(away.status).toBe(400);
    expect(away.data.error).toMatch(/start page .* is on elsewhere\.example\.com/);

    expect((await api("DELETE", `tests/${id}`)).status).toBe(200);
    expect((await api("GET", `tests/${id}`)).status).toBe(404);
  });

  test("API keys are stored but never returned", async () => {
    const { data: state } = await api("GET", "state");
    const s = state.settings;
    s.providers = s.providers.map((p: { id: string; enabled: boolean }) => (p.id === "openai" ? { ...p, enabled: true } : p));
    const saved = await api("PUT", "settings", { settings: s, apiKeys: { openai: "sk-test-not-real-123" } });
    expect(saved.status).toBe(200);
    const after = await api("GET", "state");
    const openai = after.data.settings.providers.find((p: { id: string }) => p.id === "openai");
    expect(openai.hasKey).toBe(true);
    expect(JSON.stringify(after.data)).not.toContain("sk-test-not-real-123");
  });

  test("path tricks are refused", async () => {
    expect((await api("GET", "tests/..%2F..%2Fetc")).status).toBe(404);
    expect((await api("GET", "tests/login/runs/..%2F..%2Fx/trace")).status).toBe(404);
  });
});

describe("a run", () => {
  test("streams the chat over SSE and keeps everything for later", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const started = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, headed: false });
    expect(started.status).toBe(201);
    const runId = started.data.runId as string;

    // A second run while one is going is refused.
    expect((await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions })).status).toBe(409);

    // Live stream: read until the server ends it.
    const res = await fetch(`${ui.url}api/tests/login/runs/${runId}/events?token=${ui.token}`);
    const text = await res.text();
    const events = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6)) as { type: string; [k: string]: unknown });
    // The status line ("Reading the page…", "Typing into “Email”…") streams live but isn't saved.
    const activity = events.filter((e) => e.type === "activity").map((e) => e.label);
    expect(activity).toContain("Reading the page…");
    expect(activity).toContain("Typing into “Email”…");
    const saved = events.filter((e) => e.type !== "activity");
    expect(saved[0]!.type).toBe("run-started");
    expect(events.filter((e) => e.type === "action")).toHaveLength(5);
    expect(events.some((e) => e.type === "deciding")).toBe(true);
    // One "decided" per model call; the scripted model reports no tokens, and the stats say so.
    const finished = events.find((e) => e.type === "run-finished") as unknown as { stats: { modelCalls: number; uncountedCalls: number } };
    const decided = events.filter((e) => e.type === "decided");
    expect(decided).toHaveLength(finished.stats.modelCalls);
    expect(decided.every((e) => e.usage === undefined)).toBe(true);
    expect(finished.stats.uncountedCalls).toBe(finished.stats.modelCalls);
    expect(events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete", stepsPassed: 3 } });
    expect(text).toContain("event: end");

    const action = events.find((e) => e.type === "action" && (e.trace as { type: string }).type === "fill")!;
    expect(action.screenshot).toMatch(/\.jpg$/);
    const shot = await fetch(`${ui.url}api/tests/login/runs/${runId}/shots/${action.screenshot}?token=${ui.token}`);
    expect(shot.headers.get("content-type")).toBe("image/jpeg");
    expect((await shot.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    const decision = await api("GET", `tests/login/runs/${runId}/decisions/${action.decision}`);
    expect(decision.data.messages[1].content).toContain("Page:");

    const list = await api("GET", "tests/login/runs");
    expect(list.data[0]).toMatchObject({ runId, status: "complete", model: expect.stringContaining("scripted") });
    expect((await api("GET", `tests/login/runs/${runId}/trace`)).data.status).toBe("complete");

    // Replaying a finished run's events works the same way.
    const again = await (await fetch(`${ui.url}api/tests/login/runs/${runId}/events?token=${ui.token}`)).text();
    expect(again.split("\n\n").filter((b) => b.startsWith("data: "))).toHaveLength(saved.length);
    expect(again).not.toContain('"type":"activity"');

    // No secret anywhere the browser can read.
    expect(text).not.toContain("hunter2");
    expect(readFileSync(join(wsDir, ".runs", "login", runId, "events.jsonl"), "utf8")).not.toContain("hunter2");
  });

  test("a run uses a model profile, and keeps the settings it ran with", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const { settings } = (await api("GET", "state")).data;
    const profile = {
      id: "scripted-fast",
      name: "Scripted · fast",
      providerId: "scripted",
      model: decisions,
      info: { capabilities: { reasoning: { value: "yes", source: "you" } } },
      reasoning: "off",
      maxTokens: 512,
    };
    const plain = { ...settings, providers: settings.providers.map(({ hasKey: _h, ...p }: { hasKey: boolean }) => p) };
    expect((await api("PUT", "settings", { settings: { ...plain, profiles: [profile] } })).status).toBe(200);

    expect((await api("POST", "tests/login/runs", {})).status).toBe(400);
    const gone = await api("POST", "tests/login/runs", { profileId: "no-such-model" });
    expect(gone.status).toBe(400);
    expect(gone.data.error).toContain("no-such-model");

    const { status, data } = await api("POST", "tests/login/runs", { profileId: "scripted-fast" });
    expect(status).toBe(201);
    expect(data.model).toBe("Scripted · fast");
    expect(data.reasoning).toBe("off");
    expect(data.profile).toMatchObject({ profileId: "scripted-fast", reasoning: "off", maxTokens: 512, temperature: 0, json: "auto" });
    await api("POST", `tests/login/runs/${data.runId}/stop`);
    await runs.idle();
    const meta = (await api("GET", "tests/login/runs")).data.find((r: { runId: string }) => r.runId === data.runId);
    expect(meta.profile.name).toBe("Scripted · fast");
    expect((await api("GET", "state")).data.settings.lastProfileId).toBe("scripted-fast");
  });

  test("step by step pauses after each step until Continue", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const { status, data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, stepByStep: true });
    expect(status).toBe(201);
    expect(data.stepByStep).toBe(true);
    const runId = data.runId as string;
    const seen = collect(runId);

    // login has 3 steps: a pause after steps 1 and 2, none after the last.
    await seen.until((es) => es.filter((e) => e.type === "paused").length === 1);
    const first = seen.events.filter((e) => e.type === "paused")[0]!;
    expect(first).toMatchObject({ afterStepId: "s1", next: { stepId: "s2" } });
    // Nothing happens while paused.
    await new Promise((r) => setTimeout(r, 300));
    expect(seen.events.at(-1)!.type).toBe("paused");

    expect((await api("POST", `tests/login/runs/${runId}/continue`, {})).data.continued).toBe(true);
    // A second click before the next pause does nothing.
    expect((await api("POST", `tests/login/runs/${runId}/continue`, {})).data.continued).toBe(false);
    await seen.until((es) => es.filter((e) => e.type === "paused").length === 2);
    expect((await api("POST", `tests/login/runs/${runId}/continue`, {})).data.continued).toBe(true);
    await runs.idle();

    expect(seen.events.filter((e) => e.type === "paused")).toHaveLength(2);
    expect(seen.events.filter((e) => e.type === "resumed")).toHaveLength(2);
    expect(seen.events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete", stepsPassed: 3, stepByStep: true } });
  });

  test("Run to the end stops pausing", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const { data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, stepByStep: true });
    const seen = collect(data.runId);
    await seen.until((es) => es.some((e) => e.type === "paused"));
    expect((await api("POST", `tests/login/runs/${data.runId}/continue`, { toEnd: true })).data.continued).toBe(true);
    await runs.idle();
    expect(seen.events.filter((e) => e.type === "paused")).toHaveLength(1);
    expect(seen.events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete" } });
  });

  test("Stop while paused ends the run; the steps left are not run", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const { data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, stepByStep: true });
    const seen = collect(data.runId);
    await seen.until((es) => es.some((e) => e.type === "paused"));
    expect((await api("POST", `tests/login/runs/${data.runId}/stop`)).data.stopped).toBe(true);
    await runs.idle();
    expect(seen.events.filter((e) => e.type === "step-started")).toHaveLength(1);
    expect(seen.events.some((e) => e.type === "resumed")).toBe(false);
    expect(seen.events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "stopped", stepsPassed: 1 } });
    const trace = (await api("GET", `tests/login/runs/${data.runId}/trace`)).data;
    expect(trace.steps.map((s: { status: string }) => s.status)).toEqual(["passed", "not-run", "not-run"]);
  });

  test("resume: the steps an unfinished run passed are replayed as recorded, the rest explored", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    // A run stopped after step 1.
    const first = (await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, stepByStep: true })).data;
    const seen = collect(first.runId);
    await seen.until((es) => es.some((e) => e.type === "paused"));
    await api("POST", `tests/login/runs/${first.runId}/stop`);
    await runs.idle();
    expect((await api("GET", `tests/login/runs/${first.runId}/resumable`)).data).toEqual({ steps: 1, total: 3 });
    // It can start at step 1 or 2, not past the first step it didn't pass.
    const tooFar = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, resumeFrom: first.runId, fromStep: 3 });
    expect(tooFar.status).toBe(400);
    expect(tooFar.data.error).toContain("step 1 to 2");

    const { status, data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, resumeFrom: first.runId });
    expect(status).toBe(201);
    expect(data.resumedFrom).toEqual({ runId: first.runId, steps: 1 });
    const again = collect(data.runId);
    await runs.idle();
    const events = again.events;
    expect(events.find((e) => e.type === "run-started")).toMatchObject({ resumedFrom: { runId: first.runId, steps: 1 } });
    // Step 1: replayed, never asked of the model.
    const s1 = events.filter((e) => e.type === "action" && e.stepId === "s1");
    expect(s1).toHaveLength(1);
    expect(s1[0]).toMatchObject({ replayed: true, trace: { type: "goto", url: "/login" } });
    expect(s1[0]!.decision).toBeUndefined();
    expect(s1[0]!.screenshot).toMatch(/\.jpg$/);
    expect(events.some((e) => (e.type === "deciding" || e.type === "decided") && e.stepId === "s1")).toBe(false);
    // Steps 2 and 3 explored as usual, and the whole test replays on its own.
    expect(events.filter((e) => e.type === "action" && e.stepId !== "s1" && !e.replayed)).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete", stepsPassed: 3, resumedFrom: { steps: 1 } } });
    const trace = (await api("GET", `tests/login/runs/${data.runId}/trace`)).data;
    expect(trace).toMatchObject({ status: "complete", replay: { passed: true } });
    expect(trace.steps[0].actions).toHaveLength(1);

    // A complete run has nothing to resume.
    expect((await api("GET", `tests/login/runs/${data.runId}/resumable`)).data.steps).toBe(0);
    expect((await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, resumeFrom: data.runId })).status).toBe(400);
  });

  test("resume: a recorded action that no longer works fails its step", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    // An earlier run whose step 1 clicked a button the site doesn't have (any more).
    const runId = "2000-01-01T00-00-00-000Z-abcdef";
    const dir = join(wsDir, ".runs", "login", runId);
    mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({ runId, testId: "login", testName: "Login", model: "x", startedAt: "2000-01-01T00:00:00.000Z", status: "stopped" }),
    );
    const gone = { locator: { kind: "role", role: "button", name: "No such button" }, alternates: [], fragile: false };
    const recorded = [
      { type: "step-started", stepId: "s1", text: "Go to /login", ts },
      { type: "action", stepId: "s1", actionId: "s1.a1", summary: "goto /login", fragile: false, decision: 0, trace: { id: "s1.a1", type: "goto", url: "/login" }, ts },
      { type: "action", stepId: "s1", actionId: "s1.a2", summary: "click", fragile: false, decision: 1, trace: { id: "s1.a2", type: "click", target: gone }, ts },
      { type: "step-finished", stepId: "s1", status: "passed", ts },
    ];
    writeFileSync(join(dir, "events.jsonl"), recorded.map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect((await api("GET", `tests/login/runs/${runId}/resumable`)).data).toEqual({ steps: 1, total: 3 });

    const { data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, resumeFrom: runId });
    const seen = collect(data.runId);
    await runs.idle();
    const failed = seen.events.find((e) => e.type === "step-finished")!;
    expect(failed).toMatchObject({ stepId: "s1", status: "failed" });
    expect(failed.failure).toContain("no longer works");
    // The test stops at a failed step: nothing else is explored.
    expect(seen.events.some((e) => e.type === "step-started" && e.stepId === "s2")).toBe(false);
    expect(seen.events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "incomplete", stepsPassed: 0 } });
  }, 30_000);

  test("Continue on a run that isn't paused does nothing", async () => {
    expect((await api("POST", "tests/login/runs/nope/continue", {})).data.continued).toBe(false);
  });

  test("stop ends a run before the next decision", async () => {
    const decisions = join(wsDir, "..", "login.decisions.json");
    const { data } = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions });
    expect((await api("POST", `tests/login/runs/${data.runId}/stop`)).data.stopped).toBe(true);
    await runs.idle();
    const meta = (await api("GET", "tests/login/runs")).data.find((r: { runId: string }) => r.runId === data.runId);
    expect(meta.status).toBe("stopped");
  });
});

describe("a human run", () => {
  test("the person picks; the run is streamed, recorded and kept like any other", async () => {
    await runs.idle();
    const started = await api("POST", "tests/login/runs", { decider: "human" });
    expect(started.status).toBe(201);
    expect(started.data).toMatchObject({ model: "Human", decider: "human" });
    const runId = started.data.runId as string;

    const text = await (await fetch(`${ui.url}api/tests/login/runs/${runId}/events?token=${ui.token}`)).text();
    const events = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6)) as { type: string; [k: string]: unknown });
    expect(events.find((e) => e.type !== "activity")).toMatchObject({ type: "run-started", model: "Human", decider: "human" });
    expect(events.some((e) => e.type === "activity" && e.label === "Waiting for you in the browser window…")).toBe(true);
    // Nothing model-only: no "deciding", no replies, no token counts.
    expect(events.some((e) => e.type === "deciding" || e.type === "decided" || e.type === "thinking")).toBe(false);
    expect(events.filter((e) => e.type === "action")).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete", stepsPassed: 3, decider: "human" } });

    const trace = (await api("GET", `tests/login/runs/${runId}/trace`)).data;
    expect(trace).toMatchObject({ status: "complete", replay: { passed: true }, meta: { model: "Human", decider: "human" } });
    expect(text).not.toContain("hunter2");
  });
});

describe("a run where the AI asks for help", () => {
  test("askHuman: the AI hands the person a turn when it gives up; the run says so", async () => {
    await runs.idle();
    const decisions = join(wsDir, "..", "assisted.decisions.json");
    writeFileSync(
      decisions,
      JSON.stringify({
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          s2: [
            { action: "fill", target: { role: "textbox", name: "Email" }, value: "{{EMAIL}}" },
            { action: "fail", reason: "where does the password go?" },
            { action: "click", target: { role: "button", name: "Sign in" } },
            { action: "done" },
          ],
          s3: [{ action: "assert", kind: "visible", target: { role: "heading", name: "Welcome" } }, { action: "done" }],
        },
      }),
    );
    const started = await api("POST", "tests/login/runs", { providerId: "scripted", model: decisions, askHuman: true });
    expect(started.status).toBe(201);
    expect(started.data).toMatchObject({ askHuman: true, model: expect.stringContaining("scripted") });
    const runId = started.data.runId as string;

    const text = await (await fetch(`${ui.url}api/tests/login/runs/${runId}/events?token=${ui.token}`)).text();
    const events = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6)) as { type: string; [k: string]: unknown });
    expect(events.find((e) => e.type === "run-started")).toMatchObject({ assisted: true, decider: "ai" });
    expect(events.filter((e) => e.type === "help-requested")).toMatchObject([{ stepId: "s2", trigger: "gave-up", message: "where does the password go?" }]);
    expect(events.filter((e) => e.type === "action" && e.by === "human")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "run-closed", meta: { status: "complete", askHuman: true } });

    const trace = (await api("GET", `tests/login/runs/${runId}/trace`)).data;
    expect(trace.meta).toMatchObject({ assisted: true });
    expect(trace.steps[1].actions[1]).toMatchObject({ type: "fill", value: "{{PASSWORD}}", decidedBy: "human" });
  });
});
