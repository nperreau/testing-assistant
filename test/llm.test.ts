/**
 * The provider layer against a fake OpenAI-compatible server: JSON strategies, retries,
 * `auto` step-down, provider errors, CLI-style model selection, and one full exploration over HTTP.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import { DecisionSchema } from "../src/agent/actions.schema.ts";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { ConfigError, ConfigSchema, createModel, loadConfig } from "../src/config.ts";
import { openAiReasoningFields, OpenAICompatibleBackend, ProviderError } from "../src/llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../src/llm/decide.ts";
import { extractJson, JsonExtractError } from "../src/llm/json.ts";
import { ModelError, type ChatMessage, type DecisionProgress } from "../src/llm/types.ts";
import { loadTest } from "../src/testfile.ts";

// ---------- fake server ----------

interface Req {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: { model: string; messages: ChatMessage[]; response_format?: { type: string }; temperature?: number };
}
type Handler = (req: Req) => { status?: number; content?: string; raw?: string; type?: string };

let server: Server;
let endpoint: string;
let handler: Handler = () => ({ content: "{}" });
const requests: Req[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    // "Is the model loaded?" checks (GET /api/ps, …): this fake server can't tell, like llama.cpp.
    if (req.method === "GET") {
      res.writeHead(404).end();
      return;
    }
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const r: Req = { path: req.url ?? "", headers: req.headers, body: JSON.parse(data) };
      requests.push(r);
      const out = handler(r);
      res.writeHead(out.status ?? 200, { "content-type": out.type ?? "application/json" });
      res.end(
        out.raw ??
          (r.path === "/api/chat"
            ? JSON.stringify({ message: { role: "assistant", content: out.content ?? "" }, prompt_eval_count: 100, eval_count: 10 })
            : null) ??
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: out.content ?? "" } }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
afterEach(() => {
  requests.length = 0;
});

const messages: ChatMessage[] = [
  { role: "system", content: "sys" },
  { role: "user", content: "page" },
];

function model(strategy: "auto" | "native-schema" | "json-mode" | "prompt-only", extra: { apiKey?: string; onWarning?: (m: string) => void } = {}) {
  const backend = new OpenAICompatibleBackend({
    endpoint,
    model: "fake-7b",
    apiKey: extra.apiKey,
    temperature: 0,
    maxTokens: 256,
    timeoutMs: 5000,
  });
  return new LlmDecisionModel("fake", backend, { strategy, maxRetries: 2, onWarning: extra.onWarning });
}

// ---------- extractJson ----------

describe("extractJson", () => {
  test("plain, fenced, with text around, after <think>", () => {
    expect(extractJson('{"action":"done"}')).toEqual({ action: "done" });
    expect(extractJson('```json\n{"action":"done"}\n```')).toEqual({ action: "done" });
    expect(extractJson('Sure! Here it is: {"action":"click","ref":"e6"} Hope this helps.')).toEqual({ action: "click", ref: "e6" });
    expect(extractJson('<think>maybe {"action":"fail"}?</think>\n{"action":"done"}')).toEqual({ action: "done" });
    expect(extractJson('reasoning without opening tag</think>{"action":"done"}')).toEqual({ action: "done" });
  });
  test("braces inside strings", () => {
    expect(extractJson('{"action":"fill","ref":"e6","value":"a } b {"}')).toEqual({ action: "fill", ref: "e6", value: "a } b {" });
  });
  test("errors", () => {
    expect(() => extractJson("")).toThrow(JsonExtractError);
    expect(() => extractJson("I will click the button")).toThrow(/no JSON object/);
    expect(() => extractJson('{"action": "done"')).toThrow(/not closed/);
    expect(() => extractJson("{action: done}")).toThrow(/malformed/);
  });
});

// ---------- strategies ----------

describe("LlmDecisionModel", () => {
  test("native-schema sends the JSON Schema; json-mode sends json_object; prompt-only sends neither", async () => {
    handler = () => ({ content: '{"action":"done"}' });
    await model("native-schema").decideWith(messages, DecisionSchema);
    await model("json-mode").decideWith(messages, DecisionSchema);
    await model("prompt-only").decideWith(messages, DecisionSchema);
    const [a, b, c] = requests;
    expect(a!.body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "next_action" } });
    expect(JSON.stringify(a!.body.response_format)).toContain('"action"');
    expect(b!.body.response_format).toEqual({ type: "json_object" });
    expect(c!.body.response_format).toBeUndefined();
    expect(a!.body).toMatchObject({ model: "fake-7b", temperature: 0 });
  });

  test("an invalid reply is retried with the validation error as feedback", async () => {
    let n = 0;
    handler = () => ({ content: n++ === 0 ? '{"action":"click"}' : '{"action":"click","ref":"e6"}' });
    const res = await model("prompt-only").decideWith(messages, DecisionSchema);
    expect(res.decision).toEqual({ action: "click", ref: "e6" });
    expect(res.attempts).toHaveLength(2);
    expect(res.attempts[0]!.error).toMatch(/ref/);
    const second = requests[1]!.body.messages;
    expect(second.at(-2)).toEqual({ role: "assistant", content: '{"action":"click"}' });
    expect(second.at(-1)!.content).toMatch(/not a valid action/);
    expect(res.usage).toEqual({ promptTokens: 200, completionTokens: 20 });
  });

  test("gives up after the retries with ModelError", async () => {
    handler = () => ({ content: "I think we should click the button." });
    await expect(model("prompt-only").decideWith(messages, DecisionSchema)).rejects.toThrow(ModelError);
    expect(requests).toHaveLength(3);
  });

  test("auto steps down when the server rejects response_format", async () => {
    const warnings: string[] = [];
    handler = (r) =>
      r.body.response_format?.type === "json_schema"
        ? { status: 400, raw: '{"error":"response_format json_schema not supported"}' }
        : { content: '{"action":"done"}' };
    const m = model("auto", { onWarning: (w) => warnings.push(w) });
    const res = await m.decideWith(messages, DecisionSchema);
    expect(res.decision).toEqual({ action: "done" });
    expect(m.currentStrategy).toBe("json-mode");
    expect(warnings[0]).toMatch(/switching to json-mode/);
    // Remembered for later calls.
    requests.length = 0;
    await m.decideWith(messages, DecisionSchema);
    expect(requests[0]!.body.response_format).toEqual({ type: "json_object" });
  });

  test("API key goes in the Authorization header", async () => {
    handler = () => ({ content: '{"action":"done"}' });
    await model("prompt-only", { apiKey: "sk-test-123" }).decideWith(messages, DecisionSchema);
    expect(requests[0]!.headers.authorization).toBe("Bearer sk-test-123");
  });

  test("provider errors stop with a clear message", async () => {
    handler = () => ({ status: 404, raw: '{"error":"model \\"fake-7b\\" not found"}' });
    await expect(model("prompt-only").decideWith(messages, DecisionSchema)).rejects.toThrow(/404.*fake-7b/s);
    handler = () => ({ status: 401, raw: "{}" });
    await expect(model("prompt-only").decideWith(messages, DecisionSchema)).rejects.toThrow(/credentials/);

    const dead = new LlmDecisionModel(
      "dead",
      new OpenAICompatibleBackend({ endpoint: "http://127.0.0.1:9/v1", model: "x", temperature: 0, maxTokens: 10, timeoutMs: 2000 }),
      { strategy: "prompt-only" },
    );
    await expect(dead.decideWith(messages, DecisionSchema)).rejects.toThrow(ProviderError);
    await expect(dead.decideWith(messages, DecisionSchema)).rejects.toThrow(/cannot reach.*Is the server running/);
  });
});

// ---------- Ollama's native API ----------

describe("Ollama backend", () => {
  test("uses /api/chat with num_ctx, and maps JSON strategies to format", async () => {
    handler = () => ({ content: '{"action":"done"}' });
    const config = ConfigSchema.parse({});
    const m = createModel({ provider: "ollama", model: "qwen2.5:7b", endpoint: endpoint.replace(/\/v1$/, ""), json: "native-schema", contextLength: 16384 }, config);
    const res = await (m as LlmDecisionModel).decideWith(messages, DecisionSchema);
    expect(res.decision).toEqual({ action: "done" });
    expect(res.usage).toEqual({ promptTokens: 100, completionTokens: 10 });
    const req = requests[0]!;
    expect(req.path).toBe("/api/chat");
    const body = req.body as unknown as { options: Record<string, unknown>; format: unknown; stream: boolean };
    expect(body.options).toMatchObject({ num_ctx: 16384, temperature: 0, num_predict: 1024 });
    expect(body.stream).toBe(false);
    expect(JSON.stringify(body.format)).toContain('"action"');

    requests.length = 0;
    const j = createModel({ provider: "ollama", model: "x", endpoint, json: "json-mode" }, config) as LlmDecisionModel;
    await j.decideWith(messages, DecisionSchema);
    expect(requests[0]!.path).toBe("/api/chat"); // a trailing /v1 is tolerated
    expect((requests[0]!.body as unknown as { format: unknown }).format).toBe("json");
  });

  test("a missing model says how to pull it", async () => {
    handler = () => ({ status: 404, raw: '{"error":"model \\"nope\\" not found"}' });
    const m = createModel({ provider: "ollama", model: "nope", endpoint }, ConfigSchema.parse({})) as LlmDecisionModel;
    await expect(m.decideWith(messages, DecisionSchema)).rejects.toThrow(/ollama pull nope/);
  });
});

// ---------- token usage and the reasoning switch ----------

describe("token usage and reasoning", () => {
  const ok = (message: object, usage?: object, finish = "stop") => ({
    raw: JSON.stringify({ choices: [{ message: { role: "assistant", ...message }, finish_reason: finish }], ...(usage ? { usage } : {}) }),
  });
  function reasoningModel(reasoning: "on" | "off" | undefined, onWarning?: (m: string) => void, ep = endpoint) {
    const backend = new OpenAICompatibleBackend({ endpoint: ep, model: "fake-7b", temperature: 0, maxTokens: 256, timeoutMs: 5000, reasoning, onWarning });
    return new LlmDecisionModel("fake", backend, { strategy: "prompt-only", reasoning, onWarning });
  }

  test("a server that reports no usage gives undefined, not zero", async () => {
    handler = () => ok({ content: '{"action":"done"}' });
    const res = await reasoningModel(undefined).decideWith(messages, DecisionSchema);
    expect(res.usage).toBeUndefined();
  });

  test("partial usage keeps what was reported; reasoning tokens are read", async () => {
    handler = () => ok({ content: '{"action":"done"}' }, { completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 30 } });
    const res = await reasoningModel(undefined).decideWith(messages, DecisionSchema);
    expect(res.usage).toEqual({ completionTokens: 40, reasoningTokens: 30 });
    expect(res.usage!.promptTokens).toBeUndefined();
  });

  test("usage of failed attempts travels with ModelError", async () => {
    handler = () => ok({ content: "no json here" }, { prompt_tokens: 100, completion_tokens: 5 });
    const err = await reasoningModel(undefined)
      .decideWith(messages, DecisionSchema)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).usage).toMatchObject({ promptTokens: 300, completionTokens: 15 });
  });

  test("reasoning text is kept, whether separate or inline <think>", async () => {
    handler = () => ok({ content: '{"action":"done"}', reasoning_content: "The step is already done." });
    expect((await reasoningModel(undefined).decideWith(messages, DecisionSchema)).attempts[0]!.reasoning).toBe("The step is already done.");
    handler = () => ok({ content: '<think>Nothing left to do.</think>{"action":"done"}' });
    const res = await reasoningModel(undefined).decideWith(messages, DecisionSchema);
    expect(res.decision).toEqual({ action: "done" });
    expect(res.attempts[0]!.reasoning).toBe("Nothing left to do.");
  });

  test("no switch is sent by default; on/off sends reasoning_effort and chat_template_kwargs", async () => {
    handler = () => ok({ content: '{"action":"done"}' });
    await reasoningModel(undefined).decideWith(messages, DecisionSchema);
    await reasoningModel("off").decideWith(messages, DecisionSchema);
    await reasoningModel("on").decideWith(messages, DecisionSchema);
    const [none, off, on] = requests.map((r) => r.body as unknown as Record<string, unknown>);
    expect(none).not.toHaveProperty("reasoning_effort");
    expect(none).not.toHaveProperty("chat_template_kwargs");
    expect(off).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
    expect(on).toMatchObject({ reasoning_effort: "medium", chat_template_kwargs: { enable_thinking: true } });
  });

  test("hosted APIs get their own reasoning field", () => {
    expect(openAiReasoningFields("https://api.openai.com/v1", "off")).toEqual({ reasoning_effort: "none" });
    expect(openAiReasoningFields("https://openrouter.ai/api/v1", "on")).toEqual({ reasoning: { enabled: true } });
  });

  test("a server that refuses the switch: dropped once, one warning, the run goes on", async () => {
    const warnings: string[] = [];
    handler = (r) =>
      "reasoning_effort" in r.body
        ? { status: 400, raw: `{"error":{"message":"Invalid 'reasoning_effort' value: 'none'."}}` }
        : ok({ content: '{"action":"done"}' }, { prompt_tokens: 10, completion_tokens: 2 });
    const m = reasoningModel("off", (w) => warnings.push(w));
    expect((await m.decideWith(messages, DecisionSchema)).decision).toEqual({ action: "done" });
    await m.decideWith(messages, DecisionSchema);
    expect(requests.map((r) => "reasoning_effort" in r.body)).toEqual([true, false, false]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/doesn't accept the reasoning switch/);
  });

  test("a 400 about something else is not taken for a refused switch", async () => {
    handler = () => ({ status: 400, raw: '{"error":"the prompt is longer than the context"}' });
    await expect(reasoningModel("on").decideWith(messages, DecisionSchema)).rejects.toThrow(/request rejected/);
    expect(requests).toHaveLength(1);
  });

  test("warns once when a reply is cut off at the token limit", async () => {
    const warnings: string[] = [];
    handler = () => ok({ content: "" }, { prompt_tokens: 1000, completion_tokens: 256 }, "length");
    await expect(reasoningModel("on", (w) => warnings.push(w)).decideWith(messages, DecisionSchema)).rejects.toThrow(ModelError);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/cut off.*with reasoning on/s);
  });

  test("warns once when reasoning is off but the model reasoned anyway", async () => {
    const warnings: string[] = [];
    handler = () => ok({ content: '{"action":"done"}', reasoning_content: "hmm" }, { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 15 } });
    const m = reasoningModel("off", (w) => warnings.push(w));
    await m.decideWith(messages, DecisionSchema);
    await m.decideWith(messages, DecisionSchema);
    expect(warnings).toEqual([expect.stringMatching(/ignored the switch/)]);
  });

  test("Ollama: think is sent, dropped with a warning when the model can't reason", async () => {
    const warnings: string[] = [];
    handler = (r) =>
      (r.body as unknown as { think?: boolean }).think === true
        ? { status: 400, raw: '{"error":"\\"qwen2.5:7b\\" does not support thinking"}' }
        : {
            raw: JSON.stringify({ message: { role: "assistant", content: '{"action":"done"}', thinking: "ok" }, done_reason: "stop", prompt_eval_count: 50, eval_count: 5 }),
          };
    const m = createModel(
      { provider: "ollama", model: "qwen2.5:7b", endpoint, json: "prompt-only", reasoning: "on" },
      ConfigSchema.parse({}),
      { onWarning: (w) => warnings.push(w) },
    ) as LlmDecisionModel;
    const res = await m.decideWith(messages, DecisionSchema);
    expect(res.decision).toEqual({ action: "done" });
    expect(res.usage).toEqual({ promptTokens: 50, completionTokens: 5 });
    expect(res.attempts[0]!.reasoning).toBe("ok");
    expect(requests.map((r) => (r.body as unknown as { think?: boolean }).think)).toEqual([true, undefined]);
    expect(warnings[0]).toMatch(/can't switch reasoning on \("qwen2.5:7b" does not support thinking\)/);

    requests.length = 0;
    const off = createModel({ provider: "ollama", model: "x", endpoint, json: "prompt-only", reasoning: "off" }, ConfigSchema.parse({})) as LlmDecisionModel;
    await off.decideWith(messages, DecisionSchema);
    expect((requests[0]!.body as unknown as { think?: boolean }).think).toBe(false);
  });
});

// ---------- streamed replies (the chat's live view) ----------

/** An OpenAI-style SSE body: reasoning then answer, one piece per token, counts in a last chunk. */
function sse(answer: string[], reasoning: string[] = [], usage = { prompt_tokens: 100, completion_tokens: 10 }): { raw: string; type: string } {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return {
    type: "text/event-stream",
    raw:
      reasoning.map((r) => chunk({ reasoning_content: r })).join("") +
      answer.map((c) => chunk({ content: c })).join("") +
      chunk({}, "stop") +
      `data: ${JSON.stringify({ choices: [], usage })}\n\n` +
      "data: [DONE]\n\n",
  };
}

describe("streamed replies", () => {
  const streaming = (onWarning?: (m: string) => void) =>
    new LlmDecisionModel(
      "fake",
      new OpenAICompatibleBackend({ endpoint, model: "fake-7b", temperature: 0, maxTokens: 256, timeoutMs: 5000, onWarning }),
      { strategy: "prompt-only", onWarning },
    );

  test("OpenAI-compatible: progress as pieces arrive, same final reply, counts from the last chunk", async () => {
    handler = () => sse(['{"action":', '"done"}'], ["The step ", "is done."], { prompt_tokens: 300, completion_tokens: 6 });
    const seen: DecisionProgress[] = [];
    const res = await streaming().decideWith(messages, DecisionSchema, (p) => seen.push(p));
    expect(res.decision).toEqual({ action: "done" });
    expect(res.attempts[0]!.reasoning).toBe("The step is done.");
    expect(res.usage).toEqual({ promptTokens: 300, completionTokens: 6 });
    expect(seen.map((p) => [p.reasoning, p.answer, p.tokens])).toEqual([
      ["The step ", "", 1],
      ["The step is done.", "", 2],
      ["The step is done.", '{"action":', 3],
      ["The step is done.", '{"action":"done"}', 4],
    ]);
    expect(requests[0]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  test("no streaming without a listener", async () => {
    handler = () => ({ content: '{"action":"done"}' });
    await streaming().decideWith(messages, DecisionSchema);
    expect(requests[0]!.body).toMatchObject({ stream: false });
    expect(requests[0]!.body).not.toHaveProperty("stream_options");
  });

  test("a server that ignores `stream` and answers whole still works", async () => {
    handler = () => ({ content: '{"action":"done"}' });
    const seen: DecisionProgress[] = [];
    const res = await streaming().decideWith(messages, DecisionSchema, (p) => seen.push(p));
    expect(res.decision).toEqual({ action: "done" });
    expect(res.usage).toEqual({ promptTokens: 100, completionTokens: 10 });
    expect(seen).toEqual([]);
  });

  test("a server that refuses to stream: one warning, then whole replies", async () => {
    const warnings: string[] = [];
    handler = (r) =>
      (r.body as unknown as { stream?: boolean }).stream
        ? { status: 400, raw: '{"error":"stream_options is not supported"}' }
        : { content: '{"action":"done"}' };
    const m = streaming((w) => warnings.push(w));
    await m.decideWith(messages, DecisionSchema, () => {});
    await m.decideWith(messages, DecisionSchema, () => {});
    expect(requests.map((r) => (r.body as unknown as { stream?: boolean }).stream)).toEqual([true, false, false]);
    expect(warnings).toEqual([expect.stringMatching(/doesn't stream replies/)]);
  });

  test("a retry starts its progress over", async () => {
    let n = 0;
    handler = () => (n++ === 0 ? sse(["not json"]) : sse(['{"action":"done"}']));
    const seen: DecisionProgress[] = [];
    await streaming().decideWith(messages, DecisionSchema, (p) => seen.push(p));
    expect(seen.map((p) => [p.attempt, p.answer])).toEqual([
      [0, "not json"],
      [1, '{"action":"done"}'],
    ]);
  });

  test("Ollama: NDJSON pieces, thinking included, counts from the last line", async () => {
    const line = (o: object) => JSON.stringify({ model: "x", ...o }) + "\n";
    handler = () => ({
      type: "application/x-ndjson",
      raw:
        line({ message: { role: "assistant", content: "", thinking: "Done " }, done: false }) +
        line({ message: { role: "assistant", content: "", thinking: "already." }, done: false }) +
        line({ message: { role: "assistant", content: '{"action":"done"}' }, done: false }) +
        line({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 80, eval_count: 7 }),
    });
    const m = createModel({ provider: "ollama", model: "x", endpoint, json: "prompt-only" }, ConfigSchema.parse({})) as LlmDecisionModel;
    const seen: DecisionProgress[] = [];
    const res = await m.decideWith(messages, DecisionSchema, (p) => seen.push(p));
    expect(res.decision).toEqual({ action: "done" });
    expect(res.attempts[0]!.reasoning).toBe("Done already.");
    expect(res.usage).toEqual({ promptTokens: 80, completionTokens: 7 });
    expect(seen.at(-1)).toMatchObject({ reasoning: "Done already.", answer: '{"action":"done"}', tokens: 3 });
    expect((requests[0]!.body as unknown as { stream: boolean }).stream).toBe(true);
  });
});

// ---------- model selection (what the CLI flags map to) ----------

describe("createModel", () => {
  const config = ConfigSchema.parse({
    models: {
      local: { backend: "ollama", model: "qwen2.5:7b", json: "json-mode" },
      hosted: { backend: "openai-compatible", endpoint: "https://example.invalid/v1", model: "m", apiKeyEnv: "EXPLORER_TEST_KEY" },
    },
    defaultModel: "local",
  });

  test("--provider with a preset needs no config", () => {
    const m = createModel({ provider: "ollama", model: "qwen2.5:7b" }, ConfigSchema.parse({}));
    expect(m).toBeInstanceOf(LlmDecisionModel);
    expect(m.id).toBe("ollama:qwen2.5:7b");
  });

  test("--provider openai-compatible needs --endpoint", () => {
    expect(() => createModel({ provider: "openai-compatible", model: "x" }, config)).toThrow(/no endpoint/);
    expect(createModel({ provider: "openai-compatible", model: "x", endpoint }, config).id).toBe("openai-compatible:x");
  });

  test("named model, default model, flag overrides", () => {
    expect(createModel({}, config).id).toBe("local");
    const m = createModel({ model: "local", json: "prompt-only" }, config) as LlmDecisionModel;
    expect(m.currentStrategy).toBe("prompt-only");
  });

  test("clear errors", () => {
    expect(() => createModel({ provider: "nope", model: "x" }, config)).toThrow(/unknown provider "nope"; known: ollama/);
    expect(() => createModel({ provider: "ollama" }, config)).toThrow(/needs --model/);
    expect(() => createModel({ model: "missing" }, config)).toThrow(/unknown model "missing"; configured: local, hosted/);
    expect(() => createModel({ model: "hosted" }, config)).toThrow(/EXPLORER_TEST_KEY/);
    expect(() => createModel({}, ConfigSchema.parse({}))).toThrow(ConfigError);
  });
});

// ---------- a full exploration over HTTP ----------

describe("explore through an OpenAI-compatible server", () => {
  let site: RunningSite;
  beforeAll(async () => {
    site = await startSite();
  });
  afterAll(async () => site?.close());

  /** A fake model that reads the prompt like a model would: current step, history, refs on the page. */
  const fakeModel: Handler = (r) => {
    const user = r.body.messages.find((m) => m.role === "user")!.content;
    const step = /^Current step: (.*)$/m.exec(user)![1]!;
    const history = /Already done for this step:\n((?:- .*\n?)*)/.exec(user)![1]!;
    const done = history.includes("nothing yet") ? 0 : history.trim().split("\n").length;
    const ref = (pattern: string) => new RegExp(`${pattern} \\[ref=([^\\]]+)\\]`).exec(user)?.[1];
    let action: object;
    if (step.startsWith("Go to")) action = done === 0 ? { action: "goto", url: "/login" } : { action: "done" };
    else if (step.startsWith("Log in")) {
      action = [
        { action: "fill", ref: ref('textbox "Email"'), value: "{{EMAIL}}" },
        { action: "fill", ref: ref('textbox "Password"'), value: "{{PASSWORD}}" },
        { action: "click", ref: ref('button "Sign in"') },
        { action: "done" },
      ][done]!;
    } else action = done === 0 ? { action: "assert", kind: "visible", ref: ref('heading "Welcome" \\[level=1\\]') } : { action: "done" };
    // Wrapped in chatter and a code fence, like small models do.
    return { content: `Next:\n\`\`\`json\n${JSON.stringify(action)}\n\`\`\`` };
  };

  test("login case passes, and no secret is ever sent to the provider", async () => {
    handler = fakeModel;
    const t = loadTest(join(import.meta.dirname, "..", "bench", "cases", "login.yaml"), {
      baseURL: site.url,
      saveStatePath: join(mkdtempSync(join(tmpdir(), "explorer-llm-")), "state.json"),
    });
    const m = createModel({ provider: "openai-compatible", endpoint, model: "fake-7b", json: "prompt-only" }, ConfigSchema.parse({}));
    const r = await explore({
      test: t,
      decider: new AiDecider(m),
      channel: loadConfig().browser.channel,
      runsDir: join(tmpdir(), "explorer-llm-runs"),
    });
    expect(r.trace.status).toBe("complete");
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.meta.model).toBe("openai-compatible:fake-7b");
    expect(requests.length).toBe(r.stats.modelCalls);
    // The fake server reports 100 prompt + 10 answer tokens per call.
    expect(r.stats).toMatchObject({ promptTokens: 100 * r.stats.modelCalls, completionTokens: 10 * r.stats.modelCalls, uncountedCalls: 0 });

    const wire = JSON.stringify(requests.map((q) => q.body));
    expect(wire).toContain("{{PASSWORD}}");
    expect(wire).not.toContain("hunter2");
    expect(wire).not.toContain("alice@example.com");
  });

  test("with streamReplies, each reply is shown while written: thinking events before its decided", async () => {
    // The same fake model, streamed: a short reasoning, then the answer in two pieces.
    handler = (r) => {
      const { content } = fakeModel(r) as { content: string };
      const cut = Math.floor(content.length / 2);
      return sse([content.slice(0, cut), content.slice(cut)], ["Looking at the page."]);
    };
    const t = loadTest(join(import.meta.dirname, "..", "bench", "cases", "login.yaml"), {
      baseURL: site.url,
      saveStatePath: join(mkdtempSync(join(tmpdir(), "explorer-llm-")), "state.json"),
    });
    const m = createModel({ provider: "openai-compatible", endpoint, model: "fake-7b", json: "prompt-only" }, ConfigSchema.parse({}));
    const events: ExploreEvent[] = [];
    const r = await explore({
      test: t,
      decider: new AiDecider(m, { streamReplies: true }),
      channel: loadConfig().browser.channel,
      runsDir: join(tmpdir(), "explorer-llm-runs"),
      onEvent: (e) => events.push(e),
    });
    expect(r.trace.status).toBe("complete");
    expect(requests.every((q) => (q.body as unknown as { stream: boolean }).stream)).toBe(true);
    const decided = events.filter((e) => e.type === "decided");
    expect(decided).toHaveLength(r.stats.modelCalls);
    for (const d of decided) {
      const i = events.indexOf(d);
      const live = events.slice(0, i).filter((e) => e.type === "thinking" && e.decision === d.decision);
      // The first piece is always shown; the rest only every 200 ms, so at least one per reply.
      expect(live.length).toBeGreaterThanOrEqual(1);
      expect(live[0]).toMatchObject({ reasoning: "Looking at the page.", answer: "", tokens: 1, attempt: 0 });
    }
    expect(r.stats.promptTokens).toBe(100 * r.stats.modelCalls);
  });

  test("Stop while the model is writing cuts its reply off and ends the run as stopped", async () => {
    const hang = await hangingServer();
    try {
      const t = loadTest(join(import.meta.dirname, "..", "bench", "cases", "login.yaml"), {
        baseURL: site.url,
        saveStatePath: join(mkdtempSync(join(tmpdir(), "explorer-llm-")), "state.json"),
      });
      // A long time limit: only Stop can end this reply.
      const m = createModel(
        { provider: "openai-compatible", endpoint: hang.endpoint, model: "fake-7b", json: "prompt-only" },
        ConfigSchema.parse({ timeoutMs: 60_000 }),
      );
      const stop = new AbortController();
      const events: ExploreEvent[] = [];
      const r = await explore({
        test: t,
        decider: new AiDecider(m, { streamReplies: true }),
        channel: loadConfig().browser.channel,
        runsDir: join(tmpdir(), "explorer-llm-runs"),
        signal: stop.signal,
        onEvent: (e) => {
          events.push(e);
          if (e.type === "thinking") stop.abort();
        },
      });
      await hang.closed;
      expect(r.trace.status).toBe("incomplete");
      expect(r.trace.steps[0]).toMatchObject({ status: "failed", failure: "stopped by the user" });
      expect(r.trace.steps.slice(1).every((s) => s.status === "not-run")).toBe(true);
      expect(events.some((e) => e.type === "decided")).toBe(false);
    } finally {
      await hang.close();
    }
  });
});

// ---------- Stop while a reply streams in ----------

/** A server that starts a streamed reply and never finishes it. `closed` settles when the client hangs up. */
async function hangingServer() {
  let hungUp!: () => void;
  const closed = new Promise<void>((r) => (hungUp = r));
  const srv = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/api/chat") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { role: "assistant", content: "", thinking: "Let me look" }, done: false }) + "\n");
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Let me look" }, finish_reason: null }] })}\n\n`);
      }
      res.on("close", hungUp);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    closed,
    close: () => new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r()))),
  };
}

describe("cancelling a reply", () => {
  const cases = {
    "openai-compatible": (endpoint: string) =>
      new LlmDecisionModel("fake", new OpenAICompatibleBackend({ endpoint, model: "fake-7b", temperature: 0, maxTokens: 256, timeoutMs: 60_000 }), {
        strategy: "prompt-only",
      }),
    ollama: (endpoint: string) =>
      createModel({ provider: "ollama", model: "x", endpoint, json: "prompt-only" }, ConfigSchema.parse({ timeoutMs: 60_000 })) as LlmDecisionModel,
  };
  for (const [name, make] of Object.entries(cases)) {
    test(`${name}: aborting mid-reply rejects at once with an AbortError and drops the connection`, async () => {
      const hang = await hangingServer();
      try {
        const stop = new AbortController();
        const seen: DecisionProgress[] = [];
        const started = Date.now();
        const err = await make(hang.endpoint)
          .decideWith(messages, DecisionSchema, (p) => (seen.push(p), stop.abort()), stop.signal)
          .catch((e: unknown) => e);
        expect((err as Error).name).toBe("AbortError");
        expect(err).not.toBeInstanceOf(ProviderError);
        expect(err).not.toBeInstanceOf(ModelError);
        expect(seen[0]).toMatchObject({ reasoning: "Let me look" });
        await hang.closed;
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        await hang.close();
      }
    });

    test(`${name}: aborting before the request is sent never reaches the server`, async () => {
      const hang = await hangingServer();
      try {
        const err = await make(hang.endpoint)
          .decideWith(messages, DecisionSchema, undefined, AbortSignal.abort())
          .catch((e: unknown) => e);
        expect((err as Error).name).toBe("AbortError");
      } finally {
        await hang.close();
      }
    });
  }
});
