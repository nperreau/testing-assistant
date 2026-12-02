/**
 * The UI server end to end: security checks, test CRUD, settings and keys, and a full run with
 * the scripted model streamed over SSE (no LLM needed).
 */
import { request } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import { loadConfig } from "../src/config.ts";
import { startUiServer, type UiServer } from "../src/server/http.ts";
import { RunManager } from "../src/server/runs.ts";
import { SettingsStore } from "../src/server/settings.ts";
import { Workspace } from "../src/server/workspace.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");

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
  runs = new RunManager(ws, settings, { config: { promptVariant: "v1", maxSnapshotTokens: 6000 } });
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
    expect(events[0]!.type).toBe("run-started");
    expect(events.filter((e) => e.type === "action")).toHaveLength(5);
    expect(events.some((e) => e.type === "deciding")).toBe(true);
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
    expect(again.split("\n\n").filter((b) => b.startsWith("data: "))).toHaveLength(events.length);

    // No secret anywhere the browser can read.
    expect(text).not.toContain("hunter2");
    expect(readFileSync(join(wsDir, ".runs", "login", runId, "events.jsonl"), "utf8")).not.toContain("hunter2");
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
