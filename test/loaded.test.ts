import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { OllamaBackend } from "../src/llm/backends/ollama.ts";
import { OpenAICompatibleBackend } from "../src/llm/backends/openai-compatible.ts";
import { localLoaded } from "../src/llm/loaded.ts";

/** A fake local server: Ollama's /api/ps or LM Studio's /api/v0/models/{id}. */
let server: Server;
let root: string;
let asked: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push(req.url!);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: "qwen3:latest", model: "qwen3:latest" }] }));
    if (req.url === "/api/v0/models/warm-model") return res.end(JSON.stringify({ id: "warm-model", state: "loaded" }));
    if (req.url === "/api/v0/models/cold-model") return res.end(JSON.stringify({ id: "cold-model", state: "not-loaded" }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const ollama = (model: string) =>
  new OllamaBackend({ endpoint: root, model, temperature: 0, maxTokens: 10, timeoutMs: 1000, contextLength: 4096 });
const compat = (endpoint: string, model: string) =>
  new OpenAICompatibleBackend({ endpoint, model, temperature: 0, maxTokens: 10, timeoutMs: 1000 });

describe("is the model loaded", () => {
  test("Ollama: in /api/ps or not, with or without the :latest tag", async () => {
    expect(await ollama("qwen3").loaded()).toBe(true);
    expect(await ollama("qwen3:latest").loaded()).toBe(true);
    expect(await ollama("llama3.2").loaded()).toBe(false);
  });

  test("LM Studio: its model state", async () => {
    expect(await compat(`${root}/v1`, "warm-model").loaded()).toBe(true);
    expect(await compat(`${root}/v1`, "cold-model").loaded()).toBe(false);
  });

  test("Ollama behind its OpenAI-compatible /v1", async () => {
    expect(await localLoaded(`${root}/v1`, "qwen3")).toBe(true);
  });

  test("a hosted API is never asked", async () => {
    asked = [];
    expect(await localLoaded("https://api.example.com/v1", "gpt")).toBeUndefined();
    expect(asked).toEqual([]);
  });

  test("a server that can't tell is asked only once", async () => {
    const empty = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => empty.listen(0, "127.0.0.1", r));
    let hits = 0;
    empty.on("request", () => hits++);
    const b = compat(`http://127.0.0.1:${(empty.address() as AddressInfo).port}/v1`, "m");
    expect(await b.loaded()).toBeUndefined();
    const first = hits;
    expect(await b.loaded()).toBeUndefined();
    expect(hits).toBe(first);
    empty.close();
  });

  test("no answer in time isn't taken as \"can't tell\": the next call asks again", async () => {
    const down = createServer();
    await new Promise<void>((r) => down.listen(0, "127.0.0.1", r));
    const port = (down.address() as AddressInfo).port;
    await new Promise<void>((r) => down.close(() => r()));
    const b = compat(`http://127.0.0.1:${port}/v1`, "warm-model");
    expect(await b.loaded()).toBeUndefined();
    // Same port, now answering like LM Studio.
    const up = createServer((req, res) => res.end(JSON.stringify(req.url === "/api/v0/models/warm-model" ? { state: "loaded" } : {})));
    await new Promise<void>((r) => up.listen(port, "127.0.0.1", r));
    expect(await b.loaded()).toBe(true);
    up.close();
  });
});
