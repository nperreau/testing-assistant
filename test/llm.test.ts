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
import { explore } from "../src/agent/explore.ts";
import { ConfigError, ConfigSchema, createModel, loadConfig } from "../src/config.ts";
import { OpenAICompatibleBackend, ProviderError } from "../src/llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../src/llm/decide.ts";
import { extractJson, JsonExtractError } from "../src/llm/json.ts";
import { ModelError, type ChatMessage } from "../src/llm/types.ts";
import { loadTest } from "../src/testfile.ts";

// ---------- fake server ----------

interface Req {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: { model: string; messages: ChatMessage[]; response_format?: { type: string }; temperature?: number };
}
type Handler = (req: Req) => { status?: number; content?: string; raw?: string };

let server: Server;
let endpoint: string;
let handler: Handler = () => ({ content: "{}" });
const requests: Req[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const r: Req = { path: req.url ?? "", headers: req.headers, body: JSON.parse(data) };
      requests.push(r);
      const out = handler(r);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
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
      model: m,
      channel: loadConfig().browser.channel,
      runsDir: join(tmpdir(), "explorer-llm-runs"),
    });
    expect(r.trace.status).toBe("complete");
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.meta.model).toBe("openai-compatible:fake-7b");
    expect(requests.length).toBe(r.stats.modelCalls);

    const wire = JSON.stringify(requests.map((q) => q.body));
    expect(wire).toContain("{{PASSWORD}}");
    expect(wire).not.toContain("hunter2");
    expect(wire).not.toContain("alice@example.com");
  });
});
