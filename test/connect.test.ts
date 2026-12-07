/**
 * Using a model from a pasted API link (LM Studio or any OpenAI-compatible server).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DecisionSchema } from "../src/agent/actions.schema.ts";
import { OpenAICompatibleBackend } from "../src/llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../src/llm/decide.ts";
import { normalizeOpenAiEndpoint } from "../src/llm/endpoint.ts";
import { ModelError } from "../src/llm/types.ts";
import { startUiServer, type UiServer } from "../src/server/http.ts";
import { RunManager } from "../src/server/runs.ts";
import { SettingsStore } from "../src/server/settings.ts";
import { Workspace } from "../src/server/workspace.ts";

describe("normalizeOpenAiEndpoint", () => {
  test.each([
    ["localhost:1234", "http://localhost:1234/v1", undefined],
    ["http://localhost:1234", "http://localhost:1234/v1", undefined],
    ["http://localhost:1234/", "http://localhost:1234/v1", undefined],
    ["http://192.168.1.20:1234/v1/", "http://192.168.1.20:1234/v1", undefined],
    ["http://localhost:1234/v1/chat/completions", "http://localhost:1234/v1", undefined],
    ["http://localhost:1234/v1/models", "http://localhost:1234/v1", undefined],
    ["http://localhost:1234/api/v0/models", "http://localhost:1234/v1", undefined],
    ["http://localhost:1234/v1/models/qwen/qwen3.5-9b", "http://localhost:1234/v1", "qwen/qwen3.5-9b"],
    ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1", undefined],
    ["  http://box:8000/v1?x=1#y  ", "http://box:8000/v1", undefined],
  ])("%s", (input, endpoint, model) => {
    expect(normalizeOpenAiEndpoint(input)).toEqual({ endpoint, model });
  });

  test("a link to another path on the right server falls back to /v1 when connecting", () => {
    // (covered end to end below with the fake server)
    expect(normalizeOpenAiEndpoint("http://localhost:1234/some/where").endpoint).toBe("http://localhost:1234/some/where");
  });

  test("rejects what isn't a link", () => {
    expect(() => normalizeOpenAiEndpoint("")).toThrow(/paste the API link/);
    expect(() => normalizeOpenAiEndpoint("ftp://x/v1")).toThrow(/http/);
    expect(() => normalizeOpenAiEndpoint("http://")).toThrow(/not a valid link/);
  });
});

// ---------- a fake LM Studio ----------

let lm: Server;
let lmUrl: string;
let ui: UiServer;
let chatStatus = 200;
let chatBody = "";

beforeAll(async () => {
  lm = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") {
        return res.end(
          JSON.stringify({ data: [{ id: "qwen/qwen3-vl-8b" }, { id: "qwen/qwen3.5-9b" }, { id: "text-embedding-nomic-embed-text-v1.5" }] }),
        );
      }
      if (req.url === "/api/v0/models") {
        return res.end(
          JSON.stringify({
            data: [
              { id: "qwen/qwen3-vl-8b", type: "vlm", state: "not-loaded" },
              { id: "qwen/qwen3.5-9b", type: "llm", state: "loaded" },
              { id: "text-embedding-nomic-embed-text-v1.5", type: "embeddings", state: "not-loaded" },
            ],
          }),
        );
      }
      if (req.url === "/api/v0/models/qwen/qwen3-vl-8b") {
        return res.end(
          JSON.stringify({
            id: "qwen/qwen3-vl-8b",
            type: "vlm",
            quantization: "Q4_K_M",
            state: "loaded",
            max_context_length: 262144,
            loaded_context_length: 8192,
            capabilities: ["tool_use"],
          }),
        );
      }
      if (req.url === "/v1/chat/completions") {
        res.statusCode = chatStatus;
        return res.end(chatBody);
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => lm.listen(0, "127.0.0.1", r));
  lmUrl = `http://127.0.0.1:${(lm.address() as AddressInfo).port}`;

  const root = mkdtempSync(join(tmpdir(), "explorer-connect-"));
  const ws = new Workspace(join(root, "tests"));
  const settings = new SettingsStore(join(root, ".explorer"));
  ui = await startUiServer({ ws, settings, runs: new RunManager(ws, settings, { config: { promptVariant: "v1", maxSnapshotTokens: 6000 } }), port: 0 });
});

afterAll(async () => {
  await ui?.close();
  await new Promise<void>((r) => lm.close(() => r()));
});

const connect = async (url: string, name?: string) => {
  const res = await fetch(`${ui.url}api/providers/connect`, {
    method: "POST",
    headers: { "x-ui-token": ui.token, "content-type": "application/json" },
    body: JSON.stringify({ url, name }),
  });
  return { status: res.status, data: await res.json() };
};

describe("connecting an API link", () => {
  test("a full chat-completions link works; embeddings are hidden; the loaded model comes first and is suggested", async () => {
    const { status, data } = await connect(`${lmUrl}/v1/chat/completions`);
    expect(status).toBe(200);
    expect(data.models).toEqual([{ id: "qwen/qwen3.5-9b", detail: "loaded", loaded: true }, { id: "qwen/qwen3-vl-8b", loaded: false }]);
    expect(data.suggestedModel).toBe("qwen/qwen3.5-9b");
    const p = data.settings.providers.find((x: { id: string }) => x.id === data.providerId);
    expect(p).toMatchObject({ kind: "openai-compatible", endpoint: `${lmUrl}/v1`, enabled: true, name: expect.stringContaining("127.0.0.1") });

    // It's now an ordinary provider: listed with the others.
    const models = await (await fetch(`${ui.url}api/models`, { headers: { "x-ui-token": ui.token } })).json();
    expect(models.find((m: { providerId: string }) => m.providerId === data.providerId).models).toHaveLength(2);
  });

  test("the same server again reuses the provider; a model in the link is preselected", async () => {
    const first = await connect(lmUrl, "My LM Studio");
    const again = await connect(`${lmUrl}/v1/models/qwen/qwen3-vl-8b`);
    expect(again.data.providerId).toBe(first.data.providerId);
    expect(again.data.suggestedModel).toBe("qwen/qwen3-vl-8b");
    expect(again.data.settings.providers.filter((p: { endpoint: string }) => p.endpoint === `${lmUrl}/v1`)).toHaveLength(1);
    expect(again.data.settings.providers.find((p: { id: string }) => p.id === first.data.providerId).name).toBe("My LM Studio");
  });

  test("a link to some other path on the server falls back to its /v1 API", async () => {
    const { status, data } = await connect(`${lmUrl}/some/page`);
    expect(status).toBe(200);
    expect(data.settings.providers.find((p: { id: string }) => p.id === data.providerId).endpoint).toBe(`${lmUrl}/v1`);
  });

  test("clear errors for bad links and servers that aren't there", async () => {
    expect((await connect("not a link at all")).status).toBe(400);
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const port = (free.address() as AddressInfo).port;
    await new Promise<void>((r) => free.close(() => r()));
    const down = await connect(`http://127.0.0.1:${port}/v1`);
    expect(down.status).toBe(400);
    expect(down.data.error).toBe(`http://127.0.0.1:${port}/v1: not running (nothing answers at this address)`);
  });
});

describe("model profiles from a connected server", () => {
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${ui.url}api/${path}`, {
      method: "POST",
      headers: { "x-ui-token": ui.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  test("a model's check: what LM Studio says plus a live test, cached so the model needn't load again", async () => {
    const { data: c } = await connect(lmUrl);
    // The test fails (the server can't answer chats): only what LM Studio said is known.
    chatStatus = 500;
    chatBody = JSON.stringify({ error: "no model loaded" });
    const failed = await post("models/check", { providerId: c.providerId, model: "qwen/qwen3-vl-8b" });
    expect(failed.status).toBe(200);
    expect(failed.data.error).toBeTruthy();
    expect(failed.data.info).toEqual({
      capabilities: { vision: { value: "yes", source: "server" }, tools: { value: "yes", source: "server" } },
      contextMax: 262144,
      contextLoaded: 8192,
      detail: "Q4_K_M",
    });

    chatStatus = 200;
    chatBody = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: "fill", ref: "e6", value: "{{EMAIL}}" }) }, finish_reason: "stop" }] });
    const first = await post("models/check", { providerId: c.providerId, model: "qwen/qwen3-vl-8b" });
    expect(first.data).toMatchObject({ cached: false, info: { capabilities: { reasoning: { value: "no", source: "test" }, structured: { value: "yes", source: "test" } } } });

    // Now cached: no request to the model (which would fail now), and the list says so.
    chatStatus = 500;
    const again = await post("models/check", { providerId: c.providerId, model: "qwen/qwen3-vl-8b" });
    expect(again.data).toMatchObject({ cached: true, info: { capabilities: { structured: { value: "yes" } } } });
    expect(again.data.error).toBeUndefined();
    const lists = await (await fetch(`${ui.url}api/models`, { headers: { "x-ui-token": ui.token } })).json();
    expect(lists.find((l: { providerId: string }) => l.providerId === c.providerId).models.find((m: { id: string }) => m.id === "qwen/qwen3-vl-8b").tested).toBe(true);
    // Refresh tests again.
    const refreshed = await post("models/check", { providerId: c.providerId, model: "qwen/qwen3-vl-8b", refresh: true });
    expect(refreshed.data.cached).toBe(false);
    expect(refreshed.data.error).toBeTruthy();
  });

  test("adding a model tests it, and saves a profile with settings that follow from what it can do", async () => {
    const { data: c } = await connect(lmUrl);
    // Another model than the one cached above, so the test runs.
    // The live test: the model reasons, and the server takes the JSON schema.
    chatStatus = 200;
    chatBody = JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ action: "fill", ref: "e6", value: "{{EMAIL}}" }), reasoning_content: "The email field first." }, finish_reason: "stop" }],
    });
    const { status, data } = await post("profiles", { providerId: c.providerId, model: "qwen/qwen3.5-9b" });
    expect(status).toBe(201);
    expect(data.error).toBeNull();
    const p = data.settings.profiles.find((x: { id: string }) => x.id === data.profileId);
    expect(p).toMatchObject({ name: "qwen3.5-9b", providerId: c.providerId, model: "qwen/qwen3.5-9b", reasoning: "on" });
    expect(p.info.capabilities).toEqual({ reasoning: { value: "yes", source: "test" }, structured: { value: "yes", source: "test" } });
    // The same model again is a second profile with its own name.
    const again = await post("profiles", { providerId: c.providerId, model: "qwen/qwen3.5-9b" });
    const p2 = again.data.settings.profiles.find((x: { id: string }) => x.id === again.data.profileId);
    expect(p2.name).toBe("qwen3.5-9b (2)");
    expect(p2.id).not.toBe(p.id);
    expect((await post("profiles", { providerId: "nope", model: "x" })).status).toBe(400);
  });
});

describe("auto JSON strategy with LM Studio-style errors", () => {
  const model = () =>
    new LlmDecisionModel(
      "lm",
      new OpenAICompatibleBackend({ endpoint: `${lmUrl}/v1`, model: "qwen/qwen3.5-9b", temperature: 0, maxTokens: 256, timeoutMs: 5000 }),
      { strategy: "auto", maxRetries: 0 },
    );
  const messages = [
    { role: "system" as const, content: "s" },
    { role: "user" as const, content: "u" },
  ];

  test("a too-long prompt is reported, not mistaken for an unsupported JSON option", async () => {
    chatStatus = 400;
    chatBody = JSON.stringify({ error: "The number of tokens to keep from the initial prompt is greater than the context length" });
    const m = model();
    await expect(m.decideWith(messages, DecisionSchema)).rejects.toThrow(ModelError);
    expect(m.currentStrategy).toBe("native-schema");
  });

  test("an unsupported response_format still steps down", async () => {
    chatStatus = 400;
    chatBody = JSON.stringify({ error: "'response_format.type' must be 'json_schema' or 'text'" });
    const m = model();
    await expect(m.decideWith(messages, DecisionSchema)).rejects.toThrow();
    expect(m.currentStrategy).not.toBe("native-schema");
  });
});
