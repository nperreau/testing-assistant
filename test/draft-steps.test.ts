/**
 * Writing steps from pasted text: cleaning the model's reply, splitting lists without a model,
 * putting a draft into the test being edited, and the server route against a fake model server.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { draftSteps, normalizeDraft } from "../src/agent/draft-steps.ts";
import { splitIntoSteps } from "../src/agent/step-text.ts";
import type { ChatBackend } from "../src/llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../src/llm/decide.ts";
import type { ChatMessage } from "../src/llm/types.ts";
import { startUiServer, type UiServer } from "../src/server/http.ts";
import { RunManager } from "../src/server/runs.ts";
import { SettingsStore } from "../src/server/settings.ts";
import { Workspace } from "../src/server/workspace.ts";
import { applyDraft, isStarter } from "../web/apply-draft.ts";
import type { Draft } from "../web/components/Editor.tsx";

describe("normalizeDraft", () => {
  test("cleans steps and placeholders, declares every variable a step uses", () => {
    const d = normalizeDraft({
      name: "  Reset   password ",
      baseURL: "shop.example.com",
      steps: ["1. Go to /login", "  ", "- Log in as {{ email }} with {{password}}", "Enter the code {{otp}}"],
      variables: [
        { name: "EMAIL", secret: false, value: "alice@example.com" },
        { name: "{{PASSWORD}}", value: "hunter22" },
        { name: "UNUSED", value: "x" },
      ],
      skipped: ["Wait for a human review", ""],
    });
    expect(d).toEqual({
      name: "Reset password",
      baseURL: "https://shop.example.com/",
      steps: ["Go to /login", "Log in as {{EMAIL}} with {{PASSWORD}}", "Enter the code {{OTP}}"],
      variables: [
        { name: "EMAIL", secret: false, value: "alice@example.com" },
        { name: "PASSWORD", secret: true, value: "hunter22" },
        { name: "OTP", secret: true },
      ],
      skipped: ["Wait for a human review"],
    });
  });

  test("a value the model left in a step goes back behind its placeholder", () => {
    const d = normalizeDraft({
      steps: ["Log in with password hunter22"],
      variables: [{ name: "PASSWORD", secret: true, value: "hunter22" }],
    });
    expect(d.steps).toEqual(["Log in with password {{PASSWORD}}"]);
  });

  test("nulls and nonsense from small models are tolerated", () => {
    const d = normalizeDraft({ name: null, baseURL: "not a url", steps: ["Go to /"], variables: null, skipped: null });
    expect(d).toEqual({ steps: ["Go to /"], variables: [], skipped: [] });
  });
});

describe("splitIntoSteps (no model)", () => {
  test("one step per list item; wrapped lines join their item; a title is left out", () => {
    const text = "Test case: login\n1. Open /login\n2. Type the email\n   and the password\n3) Verify \"Welcome\"\n";
    expect(splitIntoSteps(text)).toEqual(["Open /login", "Type the email and the password", 'Verify "Welcome"']);
  });

  test("bullets, 'Step n:' and plain lines", () => {
    expect(splitIntoSteps("- a\n* b\n• c")).toEqual(["a", "b", "c"]);
    expect(splitIntoSteps("Step 1: a\nStep 2: b")).toEqual(["a", "b"]);
    expect(splitIntoSteps("Go to /x\n\nClick Save\n")).toEqual(["Go to /x", "Click Save"]);
  });
});

describe("applyDraft", () => {
  const base: Draft = {
    name: "Login",
    baseURL: "http://127.0.0.1:3000",
    startURL: "",
    steps: ["Go to /login"],
    variables: [{ name: "EMAIL", secret: false, hasValue: true, stored: "a@x.com" }],
    onStepFailure: "stop",
    translate: true,
    httpAuth: null,
    allowedDomains: [],
    blockHttp: true,
  };
  const draft = {
    name: "Sign in",
    baseURL: "https://shop.example.com/",
    variables: [
      { name: "EMAIL", secret: false, value: "b@y.com" },
      { name: "PASSWORD", secret: true, value: "pw" },
    ],
  };
  const steps = ["Log in with {{EMAIL}} and {{PASSWORD}}", " "];

  test("append keeps the current steps; a stored value is never overwritten", () => {
    const d = applyDraft(base, draft, { mode: "append", steps, useName: false, useBaseURL: false });
    expect(d.steps).toEqual(["Go to /login", "Log in with {{EMAIL}} and {{PASSWORD}}"]);
    expect(d.name).toBe("Login");
    expect(d.baseURL).toBe("http://127.0.0.1:3000");
    expect(d.variables).toEqual([
      { name: "EMAIL", secret: false, hasValue: true, stored: "a@x.com" },
      { name: "PASSWORD", secret: true, hasValue: false, edit: "pw" },
    ]);
  });

  test("replace, with the suggested name and site", () => {
    const d = applyDraft(base, draft, { mode: "replace", steps, useName: true, useBaseURL: true });
    expect(d.steps).toEqual(["Log in with {{EMAIL}} and {{PASSWORD}}"]);
    expect(d.name).toBe("Sign in");
    expect(d.baseURL).toBe("https://shop.example.com/");
  });

  test("a new test's starter step is replaced even when appending", () => {
    expect(isStarter(["Go to /"])).toBe(true);
    expect(isStarter(["", " "])).toBe(true);
    expect(isStarter(["Go to /login"])).toBe(false);
    const d = applyDraft({ ...base, steps: ["Go to /"] }, draft, { mode: "append", steps: ["Click Save"], useName: false, useBaseURL: false });
    expect(d.steps).toEqual(["Click Save"]);
  });
});

describe("draftSteps with a model", () => {
  test("an invalid reply is retried with feedback about the steps", async () => {
    const seen: ChatMessage[][] = [];
    const replies = ['{"steps": []}', '<think>hmm</think>```json\n{"name":"Cart","steps":["Go to /catalog","Add the Blue Mug"]}\n```'];
    const backend: ChatBackend = {
      async chat(messages) {
        seen.push(messages);
        return { content: replies.shift()! };
      },
    };
    const model = new LlmDecisionModel("fake", backend, { strategy: "prompt-only" });
    const d = await draftSteps(model, "Add a mug to the cart", "http://127.0.0.1:3000");
    expect(d.steps).toEqual(["Go to /catalog", "Add the Blue Mug"]);
    expect(seen[0]![1]!.content).toContain("http://127.0.0.1:3000");
    expect(seen[0]![1]!.content).toContain("Add a mug to the cart");
    expect(seen[1]!.at(-1)!.content).toMatch(/not a valid list of steps/);
  });
});

// ---------- the route, with a fake OpenAI-compatible server ----------

let fake: Server;
let fakeUrl: string;
let reply = "";
let lastBody: Record<string, unknown> = {};
let ui: UiServer;

beforeAll(async () => {
  fake = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "writer-7b" }] }));
      }
      // "Is the model loaded?" checks get what any other server would say.
      if (req.method !== "POST") return void res.writeHead(404).end();
      lastBody = JSON.parse(data);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 900, completion_tokens: 50 } }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;

  const root = mkdtempSync(join(tmpdir(), "explorer-draft-"));
  const ws = new Workspace(join(root, "tests"));
  const settings = new SettingsStore(join(root, ".explorer"));
  settings.save({
    ...settings.get(),
    json: "prompt-only",
    providers: [{ id: "fake", name: "Fake", kind: "openai-compatible", endpoint: fakeUrl, enabled: true }],
    profiles: [{ id: "writer", name: "Writer", providerId: "fake", model: "writer-7b" }],
  });
  const runs = new RunManager(ws, settings, { config: { promptVariant: "v1", maxSnapshotTokens: 6000 } });
  ui = await startUiServer({ ws, settings, runs, port: 0 });
});

afterAll(async () => {
  await ui?.close();
  await new Promise((r) => fake?.close(r));
});

const post = async (body: unknown) => {
  const res = await fetch(`${ui.url}api/draft-steps`, {
    method: "POST",
    headers: { "x-ui-token": ui.token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
};

describe("POST /api/draft-steps", () => {
  test("returns a cleaned draft and gives the model room to write", async () => {
    reply = JSON.stringify({
      name: "Login",
      baseURL: null,
      steps: ["Go to /login", "Log in with {{EMAIL}} and {{PASSWORD}}", 'Verify the heading "Welcome" is visible'],
      variables: [{ name: "PASSWORD", secret: true, value: "hunter2" }],
      skipped: [],
    });
    const { status, data } = await post({ text: "Login as alice, password hunter2, see Welcome", profileId: "writer" });
    expect(status).toBe(200);
    expect(data.steps).toHaveLength(3);
    expect(data.variables).toEqual([
      { name: "EMAIL", secret: false },
      { name: "PASSWORD", secret: true, value: "hunter2" },
    ]);
    expect(lastBody.model).toBe("writer-7b");
    expect(lastBody.max_tokens).toBeGreaterThanOrEqual(6144);
  });

  test("bad requests and a model that never answers properly", async () => {
    expect((await post({ text: " ", profileId: "writer" })).status).toBe(400);
    expect((await post({ text: "x" })).data.error).toMatch(/choose a model/);
    expect((await post({ text: "x".repeat(100_001), profileId: "writer" })).data.error).toMatch(/too long/);
    reply = "Sure! Here are your steps: 1. go to the page";
    const bad = await post({ text: "Open the page", profileId: "writer" });
    expect(bad.status).toBe(502);
    expect(bad.data.error).toMatch(/no valid list of steps/);
  });
});
