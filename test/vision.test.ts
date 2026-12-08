/**
 * Screenshots for vision models: how each provider gets the picture, servers that refuse
 * pictures, secrets masked on the shot, and whole runs with "always" and "on request".
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import { DecisionSchema } from "../src/agent/actions.schema.ts";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { launchBrowser } from "../src/browser/launch.ts";
import { screenshotForModel } from "../src/browser/model-shot.ts";
import { ConfigSchema, createModel, loadConfig } from "../src/config.ts";
import { anthropicMessage } from "../src/llm/backends/anthropic.ts";
import { OllamaBackend } from "../src/llm/backends/ollama.ts";
import { OpenAICompatibleBackend, openAiMessage } from "../src/llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../src/llm/decide.ts";
import type { ChatMessage } from "../src/llm/types.ts";
import { Redactor } from "../src/redact.ts";
import { resolveProfile, SettingsSchema, type Profile } from "../src/server/settings.ts";
import { loadTest } from "../src/testfile.ts";

const IMAGE = { mediaType: "image/jpeg" as const, data: "AAAA", file: "decision-0.jpg" };
const withImage: ChatMessage[] = [
  { role: "system", content: "sys" },
  { role: "user", content: "page", images: [IMAGE] },
];

// ---------- fake server (OpenAI-compatible and Ollama) ----------

interface Req {
  path: string;
  body: { messages: Record<string, unknown>[]; [k: string]: unknown };
}
let server: Server;
let endpoint: string;
let handler: (r: Req) => { status?: number; content?: string; raw?: string } = () => ({ content: '{"action":"done"}' });
const requests: Req[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.method === "GET") return void res.writeHead(404).end();
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const r: Req = { path: req.url ?? "", body: JSON.parse(data) };
      requests.push(r);
      const out = handler(r);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(
        out.raw ??
          (r.path === "/api/chat"
            ? JSON.stringify({ message: { role: "assistant", content: out.content ?? "" }, prompt_eval_count: 100, eval_count: 10 })
            : JSON.stringify({ choices: [{ message: { role: "assistant", content: out.content ?? "" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } })),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
afterEach(() => {
  requests.length = 0;
  handler = () => ({ content: '{"action":"done"}' });
});

const openAi = (onWarning?: (m: string) => void) =>
  new LlmDecisionModel(
    "fake",
    new OpenAICompatibleBackend({ endpoint: `${endpoint}/v1`, model: "fake-vl", temperature: 0, maxTokens: 100, timeoutMs: 5000 }),
    { strategy: "native-schema", maxRetries: 0, onWarning },
  );

describe("pictures in each provider's format", () => {
  test("OpenAI-compatible: a list of parts, the picture as a data URL first", async () => {
    expect(openAiMessage({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
    await openAi().decideWith(withImage, DecisionSchema);
    expect(requests[0]!.body.messages).toEqual([
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
          { type: "text", text: "page" },
        ],
      },
    ]);
  });

  test("Ollama: plain base64 strings in the message's images", async () => {
    const m = new LlmDecisionModel(
      "fake",
      new OllamaBackend({ endpoint, model: "fake-vl", temperature: 0, maxTokens: 100, timeoutMs: 5000, contextLength: 8192 }),
      { strategy: "native-schema", maxRetries: 0 },
    );
    await m.decideWith(withImage, DecisionSchema);
    expect(requests.at(-1)!.path).toBe("/api/chat");
    expect(requests.at(-1)!.body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "page", images: ["AAAA"] },
    ]);
  });

  test("Anthropic: a base64 image block before the text", () => {
    expect(anthropicMessage({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
    expect(anthropicMessage(withImage[1]!)).toEqual({
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
        { type: "text", text: "page" },
      ],
    });
  });
});

describe("a server that can't take pictures", () => {
  test("one warning, the same attempt again without them, and none sent after that", async () => {
    handler = (r) =>
      JSON.stringify(r.body).includes("image_url")
        ? { status: 400, raw: JSON.stringify({ error: { message: "image input is not supported - hint: you may need to provide the mmproj" } }) }
        : { content: '{"action":"done"}' };
    const warnings: string[] = [];
    const m = openAi((w) => warnings.push(w));
    const r = await m.decideWith(withImage, DecisionSchema);
    expect(r.decision).toEqual({ action: "done" });
    expect(m.imagesRefused).toBe(true);
    expect(m.currentStrategy).toBe("native-schema"); // not taken for a refused JSON format
    await m.decideWith(withImage, DecisionSchema);
    expect(requests.map((q) => JSON.stringify(q.body).includes("image_url"))).toEqual([true, false, false]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/can't take images/);
  });

  test("a 400 about something else is not taken for it", async () => {
    handler = () => ({ status: 400, raw: '{"error":"context length exceeded"}' });
    const m = openAi();
    await expect(m.decideWith(withImage, DecisionSchema)).rejects.toThrow(/request rejected/);
    expect(m.imagesRefused).toBe(false);
  });
});

describe("the screenshots setting of a profile", () => {
  const settings = SettingsSchema.parse({ providers: [] });
  const profile = (vision: "yes" | "no" | undefined, screenshots: Profile["screenshots"]): Profile => ({
    id: "p",
    name: "p",
    providerId: "ollama",
    model: "m",
    info: { capabilities: vision ? { vision: { value: vision, source: "server" } } : {} },
    reasoning: "default",
    screenshots,
  });
  test("used only for a model known to see", () => {
    expect(resolveProfile(profile("yes", "always"), settings).screenshots).toBe("always");
    expect(resolveProfile(profile("yes", "on-request"), settings).screenshots).toBe("on-request");
    expect(resolveProfile(profile("yes", "off"), settings).screenshots).toBeUndefined();
    expect(resolveProfile(profile("no", "always"), settings).screenshots).toBeUndefined();
    expect(resolveProfile(profile(undefined, "always"), settings).screenshots).toBeUndefined();
  });
});

describe("screenshots for the model", () => {
  test("secrets are masked: password fields, fields and text holding a variable's value", async () => {
    const { browser } = await launchBrowser({ channel: loadConfig().browser.channel });
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 300 } });
      await page.setContent(`
        <style>body{margin:0;background:#fff} input,p{display:block;margin:10px;width:200px;height:30px;font-size:20px;background:#fff;color:#000;border:0}</style>
        <input id="email" value="alice@example.com">
        <input id="pw" type="password" value="pw-value">
        <input id="other" value="not a secret">
        <p id="hello">Hi alice@example.com</p>
        <p id="plain">Plain text</p>`);
      const dir = mkdtempSync(join(tmpdir(), "explorer-shot-"));
      const shot = await screenshotForModel(page, new Redactor({ EMAIL: "alice@example.com" }), dir, "decision-0");
      expect(shot).toMatchObject({ mediaType: "image/jpeg", file: "decision-0.jpg" });
      expect(existsSync(join(dir, "decision-0.jpg"))).toBe(true);
      expect(readFileSync(join(dir, "decision-0.jpg")).toString("base64")).toBe(shot!.data);
      // The page is left as it was.
      expect(await page.locator("[data-explorer-mask]").count()).toBe(0);

      // Read the shot back in the browser: masked boxes are grey, the rest stays white.
      const boxes = Object.fromEntries(
        await Promise.all(["email", "pw", "other", "hello", "plain"].map(async (id) => [id, (await page.locator(`#${id}`).boundingBox())!] as const)),
      );
      const colours = await page.evaluate(
        async ({ data, boxes }) => {
          const img = new Image();
          img.src = `data:image/jpeg;base64,${data}`;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const g = c.getContext("2d")!;
          g.drawImage(img, 0, 0);
          // A point near the right edge of each box: inside it, away from any text.
          return Object.fromEntries(
            Object.entries(boxes).map(([id, b]) => [id, Array.from(g.getImageData(Math.round(b.x + b.width - 5), Math.round(b.y + b.height / 2), 1, 1).data.slice(0, 3))]),
          );
        },
        { data: shot!.data, boxes },
      );
      const grey = (rgb: number[]) => rgb.every((v) => Math.abs(v - 128) < 24);
      const white = (rgb: number[]) => rgb.every((v) => v > 230);
      expect(grey(colours.email!)).toBe(true);
      expect(grey(colours.pw!)).toBe(true);
      expect(grey(colours.hello!)).toBe(true);
      expect(white(colours.other!)).toBe(true);
      expect(white(colours.plain!)).toBe(true);
    } finally {
      await browser.close();
    }
  });
});

describe("runs with a vision model", () => {
  let site: RunningSite;
  beforeAll(async () => {
    site = await startSite();
  });
  afterAll(async () => site?.close());

  /** Plays the login case from the prompt's text, like llm.test.ts's fake model. */
  const login = (user: string) => {
    const step = /^Current step: (.*)$/m.exec(user)![1]!;
    const history = /Already done for this step:\n((?:- .*\n?)*)/.exec(user)![1]!;
    const done = history.includes("nothing yet") ? 0 : history.trim().split("\n").length;
    const ref = (pattern: string) => new RegExp(`${pattern} \\[ref=([^\\]]+)\\]`).exec(user)?.[1];
    if (step.startsWith("Go to")) return done === 0 ? { action: "goto", url: "/login" } : { action: "done" };
    if (step.startsWith("Log in")) {
      return [
        { action: "fill", ref: ref('textbox "Email"'), value: "{{EMAIL}}" },
        { action: "fill", ref: ref('textbox "Password"'), value: "{{PASSWORD}}" },
        { action: "click", ref: ref('button "Sign in"') },
        { action: "done" },
      ][done]!;
    }
    return done === 0 ? { action: "assert", kind: "visible", ref: ref('heading "Welcome" \\[level=1\\]') } : { action: "done" };
  };
  /** The text of the first user message, whether sent as a string or as parts. */
  const promptOf = (r: Req) => {
    const c = r.body.messages.find((m) => m.role === "user")!.content as string | { type: string; text?: string }[];
    return typeof c === "string" ? c : c.find((p) => p.type === "text")!.text!;
  };
  const imagesIn = (r: Req) => (JSON.stringify(r.body).match(/data:image\/jpeg;base64,/g) ?? []).length;

  async function run(screenshots: "always" | "on-request") {
    const t = loadTest(join(import.meta.dirname, "..", "bench", "cases", "login.yaml"), {
      baseURL: site.url,
      saveStatePath: join(mkdtempSync(join(tmpdir(), "explorer-vision-")), "state.json"),
    });
    const m = createModel({ provider: "openai-compatible", endpoint: `${endpoint}/v1`, model: "fake-vl", json: "prompt-only" }, ConfigSchema.parse({}));
    const shots = mkdtempSync(join(tmpdir(), "explorer-vision-shots-"));
    const events: ExploreEvent[] = [];
    const r = await explore({
      onEvent: (e) => events.push(e),
      test: t,
      decider: new AiDecider(m, { screenshots }),
      channel: loadConfig().browser.channel,
      runsDir: join(tmpdir(), "explorer-vision-runs"),
      screenshotDir: shots,
    });
    const log = readFileSync(r.logPath, "utf8").trim().split("\n");
    return { r, shots, log, events };
  }

  test("always: every decision gets a screenshot; the log names its file and holds no picture data", async () => {
    handler = (q) => ({ content: JSON.stringify(login(promptOf(q))) });
    const { r, shots, log } = await run("always");
    expect(r.trace.status).toBe("complete");
    expect(requests.length).toBe(r.stats.decisions);
    expect(requests.every((q) => imagesIn(q) === 1)).toBe(true);
    expect(requests.every((q) => promptOf(q).includes("The attached screenshot shows the visible part of the page"))).toBe(true);
    expect(requests.some((q) => promptOf(q).includes('{"action":"screenshot"}'))).toBe(false);
    for (const [i, line] of log.entries()) {
      expect(line).not.toMatch(/base64|"data"/);
      const user = (JSON.parse(line) as { messages: ChatMessage[] }).messages.find((m) => m.role === "user")!;
      expect(user.images).toEqual([{ mediaType: "image/jpeg", file: `decision-${i}.jpg` }]);
      expect(existsSync(join(shots, `decision-${i}.jpg`))).toBe(true);
    }
    // Secrets stay out of the text, as without screenshots.
    const wire = JSON.stringify(requests.map((q) => q.body.messages.map((m) => (typeof m.content === "string" ? m.content : ""))));
    expect(wire).not.toContain("hunter2");
    expect(wire).not.toContain("alice@example.com");
  });

  test("on request: a screenshot only when the model asks, then it answers again", async () => {
    let asked = false;
    handler = (q) => {
      // The first decision asks to see the page; every other one answers from the text.
      if (!asked && q.body.messages.length === 2) {
        asked = true;
        return { content: '{"action":"screenshot","reason":"to see the page"}' };
      }
      return { content: JSON.stringify(login(promptOf(q))) };
    };
    const { r, shots, log, events } = await run("on-request");
    expect(r.trace.status).toBe("complete");
    expect(promptOf(requests[0]!)).toContain('you may reply {"action":"screenshot"}');
    // Offered again right after the question, as the prompt's last line.
    expect(promptOf(requests[0]!).trimEnd().split("\n").at(-1)).toBe('If you need to see the page to decide, reply {"action":"screenshot"} instead.');
    expect(imagesIn(requests[0]!)).toBe(0);
    // The second request is the same decision: the request to see, then the picture.
    const second = requests[1]!.body.messages;
    expect(second).toHaveLength(4);
    expect(second[2]).toMatchObject({ role: "assistant", content: '{"action":"screenshot","reason":"to see the page"}' });
    expect(imagesIn(requests[1]!)).toBe(1);
    expect(requests.slice(2).every((q) => imagesIn(q) === 0)).toBe(true);
    // Two model calls, one decision: the log keeps one line per decision.
    expect(r.stats.modelCalls).toBe(r.stats.decisions + 1);
    expect(log).toHaveLength(r.stats.decisions);
    const first = JSON.parse(log[0]!) as { messages: ChatMessage[]; attempts: unknown[] };
    expect(first.messages).toHaveLength(4);
    expect(first.messages[3]!.images).toEqual([{ mediaType: "image/jpeg", file: "decision-0.jpg" }]);
    expect(first.attempts).toHaveLength(2);
    expect(existsSync(join(shots, "decision-0.jpg"))).toBe(true);
    expect(r.trace.steps[0]!.actions[0]).toMatchObject({ type: "goto" });
    // The chat marks the decision where the model asked to see the page, and only that one.
    const decided = events.filter((e): e is Extract<ExploreEvent, { type: "decided" }> => e.type === "decided");
    expect(decided.filter((e) => e.askedForScreenshot).map((e) => [e.decision, e.askedForScreenshot])).toEqual([[0, "sent"]]);
  });
});
