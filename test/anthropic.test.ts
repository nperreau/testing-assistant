/**
 * The Anthropic provider against a fake Messages API: request shape, replies (whole and streamed),
 * the reasoning switch, errors, and the Models API behind model lists and capabilities.
 */
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { ConfigSchema, createModel } from "../src/config.ts";
import { AnthropicBackend } from "../src/llm/backends/anthropic.ts";
import { HttpError, ProviderError } from "../src/llm/backends/openai-compatible.ts";
import { DecisionSchema } from "../src/agent/actions.schema.ts";
import { jsonSchemaFor, LlmDecisionModel } from "../src/llm/decide.ts";
import { ModelError } from "../src/llm/types.ts";
import { describeModel } from "../src/server/capabilities.ts";
import { listModels, modelFor, SettingsStore, type Provider } from "../src/server/settings.ts";

interface Seen {
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}
let seen: Seen[] = [];
/** What the next POST /v1/messages answers: a status and body, or a stream of SSE events. */
let answer: (body: Record<string, unknown>) => { status?: number; json?: unknown; sse?: [string, unknown][] };

let server: Server;
let root: string;

const message = (text: string, extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  stop_details: null,
  stop_sequence: null,
  usage: { input_tokens: 40, output_tokens: 12, cache_read_input_tokens: 900, cache_creation_input_tokens: 60, output_tokens_details: { thinking_tokens: 5 } },
  ...extra,
});

const MODELS = [
  {
    type: "model",
    id: "claude-opus-5-5",
    display_name: "Claude Opus 5.5",
    created_at: "2026-10-01T00:00:00Z",
    lifecycle: "active",
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } }, structured_outputs: { supported: true } },
  },
  { type: "model", id: "claude-old", display_name: "Claude Old", created_at: "2024-01-01T00:00:00Z", lifecycle: "retired", max_input_tokens: 200_000, capabilities: null },
];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    seen.push({ path: req.url ?? "", headers: req.headers, body });
    res.setHeader("request-id", "req_test");
    if (req.method === "GET" && req.url?.startsWith("/v1/models/")) {
      const m = MODELS.find((x) => x.id === decodeURIComponent(req.url!.slice("/v1/models/".length)));
      res.statusCode = m ? 200 : 404;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(m ?? { type: "error", error: { type: "not_found_error", message: "no such model" } }));
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ data: MODELS, has_more: false, first_id: MODELS[0]!.id, last_id: MODELS.at(-1)!.id }));
    }
    if (req.method === "POST" && req.url === "/v1/messages") {
      const a = answer(body);
      if (a.sse) {
        res.setHeader("content-type", "text/event-stream");
        for (const [event, data] of a.sse) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return res.end();
      }
      res.statusCode = a.status ?? 200;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(a.json));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  seen = [];
  answer = () => ({ json: message('{"ok":true}') });
});

const backend = (extra: Partial<ConstructorParameters<typeof AnthropicBackend>[0]> = {}) =>
  new AnthropicBackend({ endpoint: root, model: "claude-test", apiKey: "sk-ant-test", maxTokens: 1024, timeoutMs: 5000, maxRetries: 0, ...extra });

const error = (status: number, type: string, msg: string) => ({ status, json: { type: "error", error: { type, message: msg } } });

describe("Anthropic backend", () => {
  test("system goes top-level, the key sent, the schema in output_config; no temperature", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
    const reply = await backend().chat(
      [
        { role: "system", content: "You are a tester." },
        { role: "user", content: "Go" },
      ],
      { type: "json_schema", json_schema: { name: "next_action", schema, strict: false } },
    );
    const req = seen[0]!;
    expect(req.headers.authorization).toBe("Bearer sk-ant-test");
    // Prompt caching is on by default: one breakpoint, on the system prompt (the part that repeats).
    expect(req.body.system).toEqual([{ type: "text", text: "You are a tester.", cache_control: { type: "ephemeral" } }]);
    expect(req.body).not.toHaveProperty("cache_control");
    expect(req.body.messages).toEqual([{ role: "user", content: "Go" }]);
    expect(req.body.max_tokens).toBe(1024);
    expect(req.body).not.toHaveProperty("temperature");
    expect(req.body).not.toHaveProperty("thinking");
    const format = (req.body.output_config as { format: { type: string; schema: Record<string, unknown> } }).format;
    expect(format.type).toBe("json_schema");
    expect(format.schema.additionalProperties).toBe(false); // made strict by the SDK helper
    expect(reply).toEqual({
      content: '{"ok":true}',
      reasoning: undefined,
      truncated: false,
      usage: { promptTokens: 1000, completionTokens: 12, reasoningTokens: 5 },
    });
  });

  test("a screenshot goes as a base64 image block before the text, through the SDK", async () => {
    await backend().chat([
      { role: "system", content: "You are a tester." },
      { role: "user", content: "Page", images: [{ mediaType: "image/jpeg", data: "AAAA", file: "decision-0.jpg" }] },
    ]);
    expect(seen[0]!.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
          { type: "text", text: "Page" },
        ],
      },
    ]);
  });

  test("the explorer's action schema (a union at the root) is sent strict, as anyOf", async () => {
    const schema = jsonSchemaFor(DecisionSchema) as { oneOf: unknown[] };
    await backend().chat([{ role: "user", content: "Go" }], { type: "json_schema", json_schema: { name: "next_action", schema, strict: false } });
    const sent = (seen[0]!.body.output_config as { format: { schema: { anyOf?: { additionalProperties?: boolean }[] } } }).format.schema;
    expect(sent.anyOf).toHaveLength(schema.oneOf.length);
    for (const branch of sent.anyOf!) expect(branch.additionalProperties).toBe(false);
  });

  test("prompt caching off: the system prompt goes as plain text, no breakpoint anywhere", async () => {
    await backend({ promptCaching: false }).chat([
      { role: "system", content: "You are a tester." },
      { role: "user", content: "Go" },
    ]);
    expect(seen[0]!.body.system).toBe("You are a tester.");
    expect(JSON.stringify(seen[0]!.body)).not.toMatch(/cache_control/);
  });

  test("json-mode and prompt-only send no format", async () => {
    await backend().chat([{ role: "user", content: "Go" }], { type: "json_object" });
    await backend().chat([{ role: "user", content: "Go" }]);
    for (const s of seen) expect(s.body).not.toHaveProperty("output_config");
  });

  test("reasoning on asks for summarized adaptive thinking and keeps it apart from the answer", async () => {
    answer = () => ({ json: message("", { content: [{ type: "thinking", thinking: "Look for the form.", signature: "sig" }, { type: "text", text: '{"ok":true}' }] }) });
    const reply = await backend({ reasoning: "on" }).chat([{ role: "user", content: "Go" }]);
    expect(seen[0]!.body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(reply.content).toBe('{"ok":true}');
    expect(reply.reasoning).toBe("Look for the form.");
  });

  test("a model that can't turn thinking off: one warning, then the model's default", async () => {
    answer = (b) => ((b.thinking as { type?: string } | undefined)?.type === "disabled" ? error(400, "invalid_request_error", "thinking.type: disabled is not supported for this model") : { json: message("{}") });
    const warnings: string[] = [];
    const b = backend({ reasoning: "off", onWarning: (w) => warnings.push(w) });
    await b.chat([{ role: "user", content: "Go" }]);
    await b.chat([{ role: "user", content: "Again" }]);
    expect(seen.map((s) => (s.body.thinking as { type?: string } | undefined)?.type)).toEqual(["disabled", undefined, undefined]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/reasoning switch/);
  });

  test("a reply cut at max_tokens is marked truncated", async () => {
    answer = () => ({ json: message('{"o', { stop_reason: "max_tokens" }) });
    expect((await backend().chat([{ role: "user", content: "Go" }])).truncated).toBe(true);
  });

  test("a safety refusal fails at once with its category", async () => {
    answer = () => ({ json: message("", { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } }) });
    await expect(backend().chat([{ role: "user", content: "Go" }])).rejects.toThrow(ModelError);
    await expect(backend().chat([{ role: "user", content: "Go" }])).rejects.toThrow(/refusal, category cyber/);
  });

  test("errors: bad key and unknown model stop the run, other 4xx may be about an option", async () => {
    answer = () => error(401, "authentication_error", "invalid x-api-key");
    await expect(backend().chat([{ role: "user", content: "Go" }])).rejects.toThrow(ProviderError);
    answer = () => error(404, "not_found_error", "model: claude-test");
    await expect(backend().chat([{ role: "user", content: "Go" }])).rejects.toThrow(/has no model "claude-test"/);
    answer = () => error(400, "invalid_request_error", "output_config.format.schema: unsupported keyword");
    const e = await backend()
      .chat([{ role: "user", content: "Go" }])
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect((e as HttpError).body).toMatch(/output_config\.format\.schema/);
    await expect(backend({ endpoint: "http://127.0.0.1:1" }).chat([{ role: "user", content: "Go" }])).rejects.toThrow(/cannot reach/);
  });

  test("streamed: text and thinking pieces as they arrive, same final reply", async () => {
    const start = message("", { content: [], stop_reason: null, usage: { input_tokens: 30, output_tokens: 1 } });
    answer = () => ({
      sse: [
        ["message_start", { type: "message_start", message: start }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm." } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: '{"ok":' } }],
        ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "true}" } }],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } }],
        ["message_stop", { type: "message_stop" }],
      ],
    });
    const pieces: unknown[] = [];
    const reply = await backend({ reasoning: "on" }).chat([{ role: "user", content: "Go" }], undefined, (d) => pieces.push(d));
    expect(seen[0]!.body.stream).toBe(true);
    expect(pieces).toEqual([{ reasoning: "Hmm." }, { content: '{"ok":' }, { content: "true}" }]);
    expect(reply.content).toBe('{"ok":true}');
    expect(reply.reasoning).toBe("Hmm.");
    expect(reply.usage?.completionTokens).toBe(9);
  });

  test("cancelling stops the request with an AbortError", async () => {
    answer = () => ({ json: message("{}") });
    const ac = new AbortController();
    ac.abort();
    const e = await backend()
      .chat([{ role: "user", content: "Go" }], undefined, undefined, ac.signal)
      .catch((x: unknown) => x);
    expect((e as Error).name).toBe("AbortError");
  });

  test("through LlmDecisionModel: a schema the API rejects steps down to prompting for JSON", async () => {
    answer = (b) => (b.output_config ? error(400, "invalid_request_error", "output_config.format: schema is too complex") : { json: message('{"ok":true}') });
    const warnings: string[] = [];
    const m = new LlmDecisionModel("claude", backend(), { strategy: "auto", onWarning: (w) => warnings.push(w) });
    const r = await m.askJson([{ role: "user", content: "Go" }], z.object({ ok: z.boolean() }), { name: "x", what: "thing" });
    expect(r.value).toEqual({ ok: true });
    expect(m.currentStrategy).toBe("json-mode");
    expect(warnings[0]).toMatch(/rejected native-schema/);
  });
});

describe("Anthropic provider", () => {
  test("--provider anthropic needs no config; the key variable may be empty (ant auth login)", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const m = createModel({ provider: "anthropic", model: "claude-opus-5-5" }, ConfigSchema.parse({}));
      expect(m).toBeInstanceOf(LlmDecisionModel);
      expect(m.id).toBe("anthropic:claude-opus-5-5");
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  test("it can't be used as an OpenAI-compatible preset", () => {
    expect(() => ConfigSchema.parse({ models: { x: { backend: "openai-compatible", provider: "anthropic", model: "m" } } })).toThrow();
  });

  const provider: Provider = { id: "anthropic", name: "Anthropic", kind: "anthropic", endpoint: "", enabled: true, apiKeyEnv: "EXPLORER_TEST_ANTHROPIC_KEY" };

  test("models come from the Models API, retired ones left out", async () => {
    const r = await listModels({ ...provider, endpoint: root }, 4000, "sk-ant-typed");
    expect(r).toEqual({ providerId: "anthropic", ok: true, models: [{ id: "claude-opus-5-5", detail: "Claude Opus 5.5" }] });
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-ant-typed");
  });

  test("a refused key is said plainly", async () => {
    const bad = createServer((_req, res) => {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
    });
    await new Promise<void>((r) => bad.listen(0, "127.0.0.1", r));
    try {
      const r = await listModels({ ...provider, endpoint: `http://127.0.0.1:${(bad.address() as AddressInfo).port}` }, 4000, "sk-ant-wrong");
      expect(r).toMatchObject({ ok: false, error: "the API key was refused" });
    } finally {
      bad.close();
    }
  });

  test("capabilities come from the Models API", async () => {
    process.env.EXPLORER_TEST_ANTHROPIC_KEY = "sk-ant-stored";
    try {
      const info = await describeModel({ ...provider, endpoint: root }, "claude-opus-5-5");
      expect(info).toEqual({
        capabilities: { vision: { value: "yes", source: "server" }, reasoning: { value: "yes", source: "server" }, structured: { value: "yes", source: "server" } },
        contextMax: 1_000_000,
        detail: "Claude Opus 5.5",
      });
      expect(await describeModel({ ...provider, endpoint: root }, "claude-nope")).toEqual({ capabilities: {} });
    } finally {
      delete process.env.EXPLORER_TEST_ANTHROPIC_KEY;
    }
  });

  test("new settings offer it, off; a profile on it runs through the Anthropic backend", async () => {
    const store = new SettingsStore(mkdtempSync(join(tmpdir(), "anthropic-")));
    const offered = store.get().providers.find((p) => p.id === "anthropic");
    expect(offered).toMatchObject({ kind: "anthropic", enabled: false, apiKeyEnv: "ANTHROPIC_API_KEY" });

    const s = store.get();
    const providers = s.providers.map((p) => (p.id === "anthropic" ? { ...p, endpoint: root, enabled: true, apiKeyEnv: "EXPLORER_TEST_ANTHROPIC_RUN" } : p));
    store.save({ ...s, providers }, { anthropic: "sk-ant-saved" });
    expect(store.public().providers.find((p) => p.id === "anthropic")?.hasKey).toBe(true);
    const { profileId } = store.addProfile("anthropic", "claude-opus-5-5", { capabilities: {} });

    const { model } = modelFor({ profileId }, store.get(), () => {});
    expect(model).toBeInstanceOf(LlmDecisionModel);
    await (model as LlmDecisionModel).askJson([{ role: "system", content: "Sys" }, { role: "user", content: "Go" }], z.object({ ok: z.boolean() }), { name: "x", what: "thing" });
    expect(seen.at(-1)!.headers.authorization).toBe("Bearer sk-ant-saved");
    expect(seen.at(-1)!.body.model).toBe("claude-opus-5-5");
    expect(JSON.stringify(seen.at(-1)!.body)).toMatch(/cache_control/); // on unless turned off

    // The provider's checkbox turned off reaches the request.
    const off = store.get().providers.map((p) => (p.id === "anthropic" ? { ...p, promptCaching: false } : p));
    store.save({ ...store.get(), providers: off });
    const again = modelFor({ profileId }, store.get(), () => {}).model as LlmDecisionModel;
    await again.askJson([{ role: "system", content: "Sys" }, { role: "user", content: "Go" }], z.object({ ok: z.boolean() }), { name: "x", what: "thing" });
    expect(JSON.stringify(seen.at(-1)!.body)).not.toMatch(/cache_control/);
    delete process.env.EXPLORER_TEST_ANTHROPIC_RUN;
  });
});
