/**
 * Strata (github.com/Niko1221/Strata): an OpenAI-compatible server whose /health says whether its one
 * model is in memory (`"service": "strata"`, `"loaded"`), and whose /v1/models marks it loaded or unloaded.
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PROVIDERS } from "../src/config.ts";
import { OpenAICompatibleBackend } from "../src/llm/backends/openai-compatible.ts";
import { localLoaded } from "../src/llm/loaded.ts";
import { connectLink, listModels, SettingsStore } from "../src/server/settings.ts";

const CHAT_DELAY_MS = 600;

/** A fake Strata: /health, /v1/models and a chat that takes CHAT_DELAY_MS. Anything else is a 404, as on Strata. */
let strata: Server;
let root: string;
let loaded = true;
/** A llama.cpp-like server: its /health says nothing about loading. */
let llama: Server;
let llamaRoot: string;

async function listen(s: Server): Promise<string> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  strata = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      req.resume();
      return void setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] })), CHAT_DELAY_MS);
    }
    if (req.url === "/health") return res.end(JSON.stringify({ status: "ok", model: "qwen-q2_0", loaded, service: "strata" }));
    if (req.url === "/v1/models") {
      return res.end(JSON.stringify({ object: "list", data: [{ id: "qwen-q2_0", object: "model", status: { value: loaded ? "loaded" : "unloaded" } }] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  root = await listen(strata);
  llama = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "llama" }] }));
    res.statusCode = 404;
    res.end("{}");
  });
  llamaRoot = await listen(llama);
});
afterAll(() => {
  strata.close();
  llama.close();
});

describe("Strata", () => {
  test("a preset on its usual address", () => {
    expect(PROVIDERS.strata).toEqual({ endpoint: "http://127.0.0.1:8080/v1" });
  });

  test("is the model loaded: what its /health says", async () => {
    loaded = true;
    expect(await localLoaded(`${root}/v1`, "qwen-q2_0")).toBe(true);
    loaded = false;
    expect(await localLoaded(`${root}/v1`, "any-name")).toBe(false);
    // Another server's /health doesn't count.
    expect(await localLoaded(`${llamaRoot}/v1`, "llama")).toBeUndefined();
  });

  test("an unloaded model gets the extra time to load; a loaded one doesn't", async () => {
    const chat = [{ role: "user" as const, content: "hi" }];
    const backend = () =>
      new OpenAICompatibleBackend({ endpoint: `${root}/v1`, model: "qwen-q2_0", temperature: 0, maxTokens: 10, timeoutMs: 300, loadTimeoutMs: 1000 });
    loaded = false;
    expect((await backend().chat(chat)).content).toBe("ok");
    loaded = true;
    await expect(backend().chat(chat)).rejects.toThrow("did not answer within 0.3 s (raise timeoutMs");
  });

  test("its model list says loaded or not", async () => {
    const p = { id: "strata", name: "Strata", kind: "openai-compatible" as const, endpoint: `${root}/v1`, enabled: true };
    loaded = true;
    expect((await listModels(p)).models).toEqual([{ id: "qwen-q2_0", detail: "loaded", loaded: true }]);
    loaded = false;
    expect((await listModels(p)).models).toEqual([{ id: "qwen-q2_0", loaded: false }]);
  });

  test("a pasted link to it is named Strata; another server's isn't", async () => {
    loaded = true;
    const store = new SettingsStore(mkdtempSync(join(tmpdir(), "explorer-strata-")));
    const s = await connectLink(store, root);
    expect(s.settings.providers.find((p) => p.id === s.providerId)?.name).toBe("Strata");
    expect(s.suggestedModel).toBe("qwen-q2_0");
    const other = await connectLink(store, llamaRoot);
    expect(other.settings.providers.find((p) => p.id === other.providerId)?.name).toMatch(/^API \(/);
  });
});
