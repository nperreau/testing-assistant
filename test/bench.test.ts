/**
 * The benchmark's own correctness: matching, decision scoring, the reference model scoring 100%
 * on every suite case, and the decision runner end to end through a fake OpenAI-compatible server.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildMessages, loadSystemPrompt } from "../src/agent/prompt.ts";
import { loadCase, matchStep, textAgrees, type GoldenStep, type ObservedAction } from "../src/bench/golden.ts";
import { scoreDecision, type Acceptable } from "../src/bench/reference.ts";
import { summarizeDecisions, summarizeE2E } from "../src/bench/report.ts";
import { DEFAULT_POINTS, loadPoints, RECORD_ORIGIN, REFERENCE, runDecisions, runE2E, type ModelSpec } from "../src/bench/run.ts";
import { ConfigSchema, createModel, loadConfig } from "../src/config.ts";

const BASE = "http://127.0.0.1:3000";
const SUITE = join(import.meta.dirname, "..", "bench", "suite");
const suite = () => readdirSync(SUITE).filter((f) => f.endsWith(".yaml")).sort().map((f) => loadCase(join(SUITE, f)));

describe("matchStep", () => {
  const login: GoldenStep = [
    [
      { type: "fill", target: ["email"], value: "{{EMAIL}}" },
      { type: "fill", target: ["password"], value: "{{PASSWORD}}" },
    ],
    [{ type: "click", target: ["submit"] }],
  ];
  const fillE: ObservedAction = { type: "fill", benchId: "email", value: "{{EMAIL}}" };
  const fillP: ObservedAction = { type: "fill", benchId: "password", value: "{{PASSWORD}}" };
  const click: ObservedAction = { type: "click", benchId: "submit" };

  test("any order inside a group, order between groups", () => {
    expect(matchStep(login, [fillE, fillP, click], BASE)).toEqual({ ok: true });
    expect(matchStep(login, [fillP, fillE, click], BASE)).toEqual({ ok: true });
    expect(matchStep(login, [fillE, click, fillP], BASE)).toMatchObject({ ok: false, reason: "wrong" });
  });
  test("extra, missing, wrong value, wrong element", () => {
    expect(matchStep(login, [fillE, fillP, click, { type: "click", benchId: "sign-out" }], BASE)).toMatchObject({
      ok: false,
      reason: "extra",
      detail: "extra actions: click sign-out",
    });
    expect(matchStep(login, [fillE, fillP], BASE)).toMatchObject({ ok: false, reason: "missing" });
    expect(matchStep(login, [{ ...fillE, value: "alice" }, fillP, click], BASE)).toMatchObject({ ok: false, reason: "wrong" });
    expect(matchStep(login, [fillE, fillP, { type: "click", benchId: null }], BASE)).toMatchObject({ ok: false, reason: "wrong" });
  });
  test("goto compares paths; assertions compare kind and text loosely", () => {
    expect(matchStep([[{ type: "goto", url: "/login" }]], [{ type: "goto", url: `${BASE}/login/` }], BASE).ok).toBe(true);
    const a: GoldenStep = [[{ type: "assert", kinds: ["visible", "text"], target: ["status"], expected: "Profile saved" }]];
    expect(matchStep(a, [{ type: "assert", kind: "text", benchId: "status", expected: "profile saved" }], BASE).ok).toBe(true);
    expect(matchStep(a, [{ type: "assert", kind: "visible", benchId: "status" }], BASE).ok).toBe(true);
    expect(matchStep(a, [{ type: "assert", kind: "url", expected: "/profile" }], BASE).ok).toBe(false);
    expect(textAgrees("Cart (1)", "1")).toBe(true);
    expect(textAgrees("Deleted Bob", "Deleted Alice")).toBe(false);
  });
});

describe("scoreDecision", () => {
  test("a click on a box counts as the check the explorer records for it", () => {
    const untick: Acceptable[] = [{ action: "check", refs: ["e10"], checked: false }];
    const tick: Acceptable[] = [{ action: "check", refs: ["e10"], checked: true }];
    const ticked = '- form [ref=e4]\n  - checkbox "Email notifications" [checked] [ref=e10]';
    const unticked = '- form [ref=e4]\n  - checkbox "Email notifications" [focused] [unchecked] [ref=e10]';
    expect(scoreDecision({ action: "click", ref: "e10" }, untick, ticked)).toBe("correct");
    expect(scoreDecision({ action: "click", ref: "e10" }, untick, unticked)).toBe("wrong");
    expect(scoreDecision({ action: "click", ref: "e10" }, tick, unticked)).toBe("correct");
    expect(scoreDecision({ action: "click", ref: "e11" }, untick, ticked)).toBe("wrong");
    expect(scoreDecision({ action: "click", ref: "e10" }, untick)).toBe("wrong"); // no snapshot: can't tell
    expect(scoreDecision({ action: "click", ref: "e4" }, [{ action: "check", refs: ["e4"], checked: false }], ticked)).toBe("wrong"); // not a box
  });

  const fills: Acceptable[] = [
    { action: "fill", refs: ["e6"], value: "{{EMAIL}}" },
    { action: "fill", refs: ["e8"], value: "{{PASSWORD}}" },
  ];
  const done: Acceptable[] = [{ action: "done" }];
  test("outcomes", () => {
    expect(scoreDecision({ action: "fill", ref: "e8", value: "{{PASSWORD}}" }, fills)).toBe("correct");
    expect(scoreDecision({ action: "fill", ref: "e8", value: "{{EMAIL}}" }, fills)).toBe("wrong");
    expect(scoreDecision({ action: "done" }, fills)).toBe("premature-done");
    expect(scoreDecision({ action: "click", ref: "e10" }, done)).toBe("overshoot");
    expect(scoreDecision({ action: "done" }, done)).toBe("correct");
    expect(scoreDecision({ action: "fail", reason: "x" }, done)).toBe("gave-up");
  });
  test("assertions: by ref, or text-only when the expected text agrees", () => {
    const a: Acceptable[] = [{ action: "assert", refs: ["e9"], kinds: ["visible", "text"], expected: "Welcome" }];
    expect(scoreDecision({ action: "assert", kind: "visible", ref: "e9" }, a)).toBe("correct");
    expect(scoreDecision({ action: "assert", kind: "visible", expected: "Welcome" }, a)).toBe("correct");
    expect(scoreDecision({ action: "assert", kind: "url", expected: "/dashboard" }, a)).toBe("wrong");
    expect(scoreDecision({ action: "assert", kind: "visible", ref: "e3" }, a)).toBe("wrong");
  });
});

describe("suite", () => {
  test("every case loads and its golden covers every step", () => {
    const cases = suite();
    expect(cases.length).toBeGreaterThanOrEqual(8);
    for (const c of cases) expect(Object.keys(c.golden).length).toBeGreaterThan(0);
  });

  test("the reference model passes every case end to end (proves cases + scoring agree)", async () => {
    const cases = suite();
    const runs = await runE2E({
      cases,
      models: [REFERENCE],
      prompts: ["v1"],
      runs: 1,
      channel: loadConfig().browser.channel,
      outDir: mkdtempSync(join(tmpdir(), "bench-ref-")),
      defaultRequireReason: false,
    });
    const failed = runs.filter((r) => !r.passed).map((r) => `${r.case}: ${JSON.stringify(r.steps.filter((s) => !s.correct))}`);
    expect(failed).toEqual([]);
    const [s] = summarizeE2E(runs);
    expect(s).toMatchObject({ casesPassed: cases.length, overshoot: 0, wrong: 0, missing: 0 });
    expect(runs.every((r) => r.rejections === 0)).toBe(true);
  }, 180_000);

  test("recorded decision points match the suite and contain no secrets", () => {
    const points = loadPoints(join(import.meta.dirname, "..", DEFAULT_POINTS));
    const ids = new Set(suite().map((c) => c.id));
    expect(points.length).toBeGreaterThan(40);
    for (const p of points) {
      expect(ids.has(p.case)).toBe(true);
      expect(p.acceptable.length).toBeGreaterThan(0);
      expect(p.input.url === "about:blank" || p.input.url.startsWith("http://127.0.0.1:3000/")).toBe(true);
    }
    const raw = JSON.stringify(points);
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("s3cret-pass");
  });
});

describe("decision runner through an OpenAI-compatible server", () => {
  let server: Server;
  let endpoint: string;
  const answers = new Map<string, string>();

  beforeAll(async () => {
    // A fake model that answers each recorded situation with its first acceptable answer,
    // except it never says "done" in the login case (an over-eager model).
    const system = loadSystemPrompt("v1");
    for (const p of loadPoints(join(import.meta.dirname, "..", DEFAULT_POINTS))) {
      const user = buildMessages({ system, site: RECORD_ORIGIN, ...p.input })[1]!.content;
      const a = p.acceptable[0]!;
      const answer =
        a.action === "done"
          ? p.case === "login"
            ? { action: "click", ref: "e999" }
            : { action: "done" }
          : a.action === "goto"
            ? { action: "goto", url: a.url }
            : a.action === "assert"
              ? a.refs[0]
                ? { action: "assert", kind: a.kinds?.[0] ?? "visible", ref: a.refs[0] }
                : { action: "assert", kind: "visible", expected: a.expected }
              : { ...a, refs: undefined, ref: a.refs[0] };
      answers.set(user, JSON.stringify(answer));
    }
    server = createServer((req, res) => {
      // Only chat calls: "is the model loaded?" checks get what any other server would say.
      if (req.method !== "POST") return void res.writeHead(404).end();
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        const body = JSON.parse(data) as { messages: { role: string; content: string }[] };
        const content = answers.get(body.messages[1]!.content) ?? '{"action":"fail","reason":"unknown situation"}';
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 500 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  test("scores every point; catches the overshoot in exactly the login done-points", async () => {
    const m = createModel({ provider: "openai-compatible", endpoint, model: "fake", json: "prompt-only" }, ConfigSchema.parse({}));
    const spec: ModelSpec = { label: "fake", make: () => m };
    const points = loadPoints(join(import.meta.dirname, "..", DEFAULT_POINTS));
    const results = await runDecisions(points, { models: [spec], prompts: ["v1"], runs: 1, defaultRequireReason: false });
    const loginDone = points.filter((p) => p.case === "login" && p.acceptable[0]!.action === "done").length;
    const [s] = summarizeDecisions(results);
    expect(s!.total).toBe(points.length);
    expect(s!.overshoot).toBe(loginDone);
    expect(s!.correct).toBe(points.length - loginDone);
    expect(s!.wrong + s!.invalid + s!.gaveUp + s!.prematureDone).toBe(0);
  });
});
