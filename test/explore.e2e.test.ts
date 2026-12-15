/**
 * End-to-end: the explorer with the scripted model against the local fixture site.
 * No LLM involved, so any failure here is the harness's.
 */
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import type { Decision } from "../src/agent/actions.schema.ts";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { DecideError, type Decided, type Decider, type DeciderHooks, type Situation } from "../src/agent/decider.ts";
import { explore, type ExploreEvent, type ExploreOptions } from "../src/agent/explore.ts";
import { launchBrowser } from "../src/browser/launch.ts";
import { synthesizeTarget } from "../src/browser/locators.ts";
import { refLocator } from "../src/browser/refs.ts";
import { renderSnapshot, takeSnapshot } from "../src/browser/snapshot.ts";
import { Redactor } from "../src/redact.ts";
import { loadConfig } from "../src/config.ts";
import { ScriptedModel } from "../src/llm/backends/scripted.ts";
import { loadTest, type LoadOptions } from "../src/testfile.ts";
import { TraceSchema, type Trace } from "../src/trace/trace.schema.ts";
import { toPlaywright } from "../src/trace/locator.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");
const channel = loadConfig().browser.channel;

let site: RunningSite;
let tmp: string;
let statePath: string;

beforeAll(async () => {
  site = await startSite();
  tmp = mkdtempSync(join(tmpdir(), "explorer-e2e-"));
  statePath = join(tmp, "alice.json");
});
afterAll(async () => site?.close());

async function run(testFile: string, decisions: string, load: LoadOptions = {}, extra: Partial<ExploreOptions> = {}) {
  const t = loadTest(testFile, { baseURL: site.url, ...load });
  const events: ExploreEvent[] = [];
  const result = await explore({
    test: t,
    decider: new AiDecider(new ScriptedModel(decisions)),
    channel,
    runsDir: join(tmp, "runs"),
    onEvent: (e) => events.push(e),
    ...extra,
  });
  TraceSchema.parse(result.trace);
  return { ...result, events };
}

function writeCase(name: string, yaml: string, decisions: object) {
  const y = join(tmp, `${name}.yaml`);
  const d = join(tmp, `${name}.decisions.json`);
  writeFileSync(y, yaml);
  writeFileSync(d, JSON.stringify(decisions));
  writeFileSync(join(tmp, ".env"), "EMAIL=alice@example.com\nPASSWORD=hunter2\n");
  return { y, d };
}

describe("explorer with the scripted model", () => {
  let login: Trace;

  test("login: verified locators, replay passes, state saved, no secrets anywhere", async () => {
    const r = await run(join(CASES, "login.yaml"), join(CASES, "login.decisions.json"), { saveStatePath: statePath });
    login = r.trace;
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(existsSync(statePath)).toBe(true);

    const s2 = r.trace.steps[1]!;
    expect(s2.actions.map((a) => a.type)).toEqual(["fill", "fill", "click"]);
    const fill = s2.actions[0]!;
    expect(fill.type === "fill" && fill.value).toBe("{{EMAIL}}");
    expect(fill.type === "fill" && fill.target.locator).toEqual({ kind: "role", role: "textbox", name: "Email", exact: true });
    const click = s2.actions[2]!;
    expect(click.observed?.urlChanged).toMatch(/\/dashboard$/);

    // Secrets: not in the trace, not in the decision log, not in any event.
    const everything = [
      JSON.stringify(r.trace),
      readFileSync(r.logPath, "utf8"),
      JSON.stringify(r.events),
    ].join("\n");
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain("alice@example.com");
    expect(readFileSync(r.logPath, "utf8")).toContain("{{PASSWORD}}");
  });

  test("screenshots box the element each action used, on the shot taken while it was on screen", async () => {
    const shots = join(tmp, "shots-highlight");
    const r = await run(join(CASES, "login.yaml"), join(CASES, "login.decisions.json"), {}, { screenshotDir: shots });
    const actions = r.events.filter((e): e is Extract<ExploreEvent, { type: "action" }> => e.type === "action");
    const byId = new Map(actions.map((e) => [e.actionId, e]));

    // goto: no element, no box.
    expect(byId.get("s1.a1")!.highlight).toBeUndefined();
    // fill: the field is still there, so the box goes on the after-shot.
    const fill = byId.get("s2.a1")!.highlight!;
    expect(fill).toMatchObject({ moment: "after", screenshot: "s2.a1.jpg", viewport: { width: 1280, height: 720 } });
    expect(fill.box.width).toBeGreaterThan(0);
    expect(fill.box.x + fill.box.width).toBeLessThanOrEqual(1);
    // click "Sign in" leaves the page: the box goes on the shot from just before the click.
    const click = byId.get("s2.a3")!;
    expect(click.highlight).toMatchObject({ moment: "before", screenshot: "s2.a3-before.jpg" });
    expect(click.screenshot).toBe("s2.a3.jpg");
    expect(existsSync(join(shots, "s2.a3-before.jpg"))).toBe(true);
    // An assertion on an element boxes it too.
    expect(byId.get("s3.a1")!.highlight?.moment).toBe("after");
    // No before-shot is saved when the after-shot has the box.
    expect(readdirSync(shots).filter((f) => f.endsWith("-before.jpg"))).toEqual(["s2.a3-before.jpg"]);
  });

  test("profile: starts from the saved login state", async () => {
    expect(login).toBeDefined();
    const r = await run(join(CASES, "profile.yaml"), join(CASES, "profile.decisions.json"), { useStatePath: statePath });
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.status).toBe("complete");
    const firstUrl = r.trace.steps[0]!.actions[0]!.observed?.url;
    expect(firstUrl).toMatch(/\/profile$/); // not redirected to /login
    const assertion = r.trace.steps[2]!.actions[0]!;
    expect(assertion).toMatchObject({ type: "assert", kind: "visible", expected: "Profile saved" });
  });

  test("users: scoped locator for a repeated button; setup resets data so the replay passes", async () => {
    const r = await run(join(CASES, "users.yaml"), join(CASES, "users.decisions.json"), { useStatePath: statePath });
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.status).toBe("complete");
    const del = r.trace.steps[1]!.actions[0]!;
    expect(del.type === "click" && del.target.locator).toEqual({
      kind: "within",
      container: { kind: "role", role: "row", name: "Bob", exact: false },
      inner: { kind: "role", role: "button", name: "Delete", exact: true },
    });
    expect(del.type === "click" && del.target.fragile).toBe(false);
    // The model is told which of the repeated buttons it clicked, in the page's words.
    const prompts = readFileSync(r.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stepId: string; messages: { content: string }[] });
    expect(prompts.filter((p) => p.stepId === "s2").at(-1)!.messages.at(-1)!.content).toContain('- click button "Delete" in row "Bob"');
    const check = r.trace.steps[2]!.actions[0]!;
    expect(check).toMatchObject({ type: "assert", kind: "text", expected: "Deleted Bob" });
    expect(check.type === "assert" && check.target?.locator).toEqual({ kind: "role", role: "status" });
  });
});

describe("browser sign-in", () => {
  const yaml = `
name: Intranet
baseURL: http://127.0.0.1:3000
variables:
  SITE_USERNAME: { from: env }
  SITE_PASSWORD: { from: env, secret: true }
httpAuth: { username: SITE_USERNAME, password: SITE_PASSWORD }
steps:
  - Go to /intranet
  - Check that it says "Signed in as alice"
`;
  const decisions = {
    steps: {
      s1: [{ action: "goto", url: "/intranet" }, { action: "done" }],
      s2: [{ action: "assert", kind: "visible", expected: "Signed in as alice" }, { action: "done" }],
    },
  };

  test("the browser answers the sign-in box, in the exploration and the replay, and the password stays out", async () => {
    const { y, d } = writeCase("intranet", yaml, decisions);
    writeFileSync(join(tmp, ".env"), "SITE_USERNAME=alice\nSITE_PASSWORD=hunter2\n");
    const r = await run(y, d);
    expect(r.trace.steps.map((s) => s.status)).toEqual(["passed", "passed"]);
    expect(r.trace.preconditions.httpAuth).toEqual({ username: "SITE_USERNAME", password: "SITE_PASSWORD" });
    expect(r.trace.replay).toEqual({ passed: true });
    expect(JSON.stringify(r.trace) + JSON.stringify(r.events)).not.toContain("hunter2");
  });

  test("a password that isn't a secret variable is refused", () => {
    const y = join(tmp, "intranet-plain.yaml");
    writeFileSync(y, yaml.replace("SITE_PASSWORD: { from: env, secret: true }", "SITE_PASSWORD: { from: env }"));
    expect(() => loadTest(y)).toThrow(/must be a secret variable/);
  });
});

describe("start page", () => {
  const yaml = (startURL: string) => `
name: Intranet from its start page
baseURL: http://127.0.0.1:3000
startURL: ${startURL}
variables:
  SITE_USERNAME: { from: env }
  SITE_PASSWORD: { from: env, secret: true }
httpAuth: { username: SITE_USERNAME, password: SITE_PASSWORD }
steps:
  - Check that it says "Signed in as alice"
`;
  const decisions = { steps: { s1: [{ action: "assert", kind: "visible", expected: "Signed in as alice" }, { action: "done" }] } };

  test("opens before the first step, in the exploration and the replay, without being one of its actions", async () => {
    const { y, d } = writeCase("start-page", yaml("/intranet"), decisions);
    writeFileSync(join(tmp, ".env"), "SITE_USERNAME=alice\nSITE_PASSWORD=hunter2\n");
    const r = await run(y, d);
    expect(r.trace.steps[0]).toMatchObject({ status: "passed" });
    expect(r.trace.steps[0]!.actions.map((a) => a.type)).toEqual(["assert"]);
    expect(r.trace.preconditions.startURL).toBe("/intranet");
    expect(r.trace.replay).toEqual({ passed: true });
  });

  test("a start page on another host is refused when the test is loaded", () => {
    const y = join(tmp, "start-elsewhere.yaml");
    writeFileSync(y, yaml("https://elsewhere.example.com/"));
    expect(() => loadTest(y)).toThrow(/start page https:\/\/elsewhere\.example\.com\/ is on elsewhere\.example\.com/);
  });
});

describe("failures", () => {
  const yaml = (onStepFailure: string) => `
name: Failing
baseURL: http://127.0.0.1:3000
variables:
  EMAIL: { from: env }
settings:
  onStepFailure: ${onStepFailure}
steps:
  - Go to /login
  - Do something impossible
  - Fill the email with {{EMAIL}}
`;
  const decisions = {
    steps: {
      s1: [{ action: "goto", url: "/login" }, { action: "done" }],
      s2: [{ action: "fail", reason: "nothing like that on this page" }],
      s3: [{ action: "fill", target: { role: "textbox", name: "Email" }, value: "{{EMAIL}}" }, { action: "done" }],
    },
  };

  test("onStepFailure: stop leaves later steps not-run and skips the replay", async () => {
    const { y, d } = writeCase("fail-stop", yaml("stop"), decisions);
    const r = await run(y, d);
    expect(r.trace.steps.map((s) => s.status)).toEqual(["passed", "failed", "not-run"]);
    expect(r.trace.steps[1]!.failure).toContain("nothing like that");
    expect(r.trace.status).toBe("incomplete");
    expect(r.trace.replay).toBeNull();
  });

  test("onStepFailure: continue explores the remaining steps", async () => {
    const { y, d } = writeCase("fail-continue", yaml("continue"), decisions);
    const r = await run(y, d);
    expect(r.trace.steps.map((s) => s.status)).toEqual(["passed", "failed", "passed"]);
    expect(r.trace.status).toBe("incomplete");
  });

  test("a failing assertion is feedback for the model, not a crash (also with colour output)", async () => {
    const { y, d } = writeCase(
      "bad-assert",
      `name: Bad assertion
baseURL: http://127.0.0.1:3000
steps:
  - Go to /login
  - Verify the heading says "Goodbye"
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          s2: [
            { action: "assert", kind: "text", target: { role: "heading", name: "Sign in" }, expected: "Goodbye" },
            { action: "fail", reason: "the heading says Sign in" },
          ],
        },
      },
    );
    const before = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
    try {
      const r = await run(y, d);
      const rejected = r.events.filter((e) => e.type === "rejected").map((e) => (e as { message: string }).message);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatch(/toContainText/);
      expect(rejected[0]).not.toMatch(/\u001b\[/);
      expect(r.trace.steps[1]!.status).toBe("failed");
    } finally {
      if (before === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = before;
    }
  });

  test("harness rejections go back to the model; done after a failed action is refused", async () => {
    const { y, d } = writeCase(
      "rejections",
      `name: Rejections
baseURL: http://127.0.0.1:3000
variables:
  EMAIL: { from: env }
steps:
  - Go to /login
  - Fill the email
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          s2: [
            { action: "fill", target: { role: "button", name: "Sign in" }, value: "x" }, // wrong role
            { action: "fill", target: { role: "textbox", name: "Nope" }, value: "x" }, // unknown ref
            { action: "fill", target: { role: "textbox", name: "Email" }, value: "{{EMIAL}}" }, // unknown variable
            { action: "done" }, // refused: last action failed
            { action: "fill", target: { role: "textbox", name: "Email" }, value: "{{EMAIL}}" },
            { action: "done" },
          ],
        },
      },
    );
    const r = await run(y, d);
    const rejected = r.events.filter((e) => e.type === "rejected").map((e) => (e as { message: string }).message);
    expect(rejected[0]).toMatch(/can't fill button "Sign in"/);
    expect(rejected[1]).toMatch(/is not on the current page/);
    expect(rejected[2]).toMatch(/unknown variable \{\{EMIAL\}\}; available: \{\{EMAIL\}\}/);
    expect(rejected[3]).toMatch(/the last action failed/);
    expect(r.trace.steps[1]!.status).toBe("passed");
    expect(r.trace.steps[1]!.actions).toHaveLength(1);
    expect(r.trace.status).toBe("complete");
  });

  test("a click on a native dropdown is refused with its options; select is what gets recorded", async () => {
    const { y, d } = writeCase(
      "native-select",
      `name: Native select
baseURL: http://127.0.0.1:3000
steps:
  - Go to /preferences
  - Set the language to German
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/preferences" }, { action: "done" }],
          s2: [
            { action: "click", target: { role: "combobox", name: "Language" } },
            { action: "select", target: { role: "combobox", name: "Language" }, option: "German" },
            { action: "done" },
          ],
        },
      },
    );
    const r = await run(y, d);
    const rejected = r.events.filter((e) => e.type === "rejected").map((e) => (e as { message: string }).message);
    expect(rejected[0]).toMatch(/native dropdown: clicking it chooses nothing\. Use \{"action":"select","ref":"e\d+","option":"…"\} with one of its options: "English", "German", "French"/);
    expect(r.trace.steps[1]!.actions.map((a) => a.type)).toEqual(["select"]);
    expect(r.trace.status).toBe("complete");
    // "Already done" names the element as the page does, not in Playwright code.
    const prompts = readFileSync(r.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stepId: string; messages: { content: string }[] });
    const last = prompts.filter((p) => p.stepId === "s2").at(-1)!.messages.at(-1)!.content;
    expect(last).toContain('Already done for this step:\n- select combobox "Language" = German');
    expect(last).not.toContain("getByRole");
  });

  test("a click that unticks a box is recorded as check = false, and the replay passes", async () => {
    const { y, d } = writeCase(
      "click-checkbox",
      `name: Click checkbox
baseURL: http://127.0.0.1:3000
steps:
  - Go to /preferences
  - Turn off email notifications
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/preferences" }, { action: "done" }],
          s2: [{ action: "click", target: { role: "checkbox", name: "Email notifications" } }, { action: "done" }],
        },
      },
    );
    const r = await run(y, d);
    expect(r.trace.steps[1]!.actions).toMatchObject([{ type: "check", checked: false }]);
    const prompts = readFileSync(r.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stepId: string; messages: { content: string }[] });
    expect(prompts.filter((p) => p.stepId === "s2").at(-1)!.messages.at(-1)!.content).toContain('- check checkbox "Email notifications" = false');
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay?.passed).toBe(true);
  });

  test("failed attempts are listed for the model, repeats are refused, and the step fails after 4 in a row", async () => {
    const { y, d } = writeCase(
      "repeats",
      `name: Repeats
baseURL: http://127.0.0.1:3000
steps:
  - Go to /login
  - Verify that a tile "Nope" exists
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          // The loop seen with a real model: two failing attempts, back and forth.
          s2: [
            { action: "assert", kind: "visible", expected: "Nope" },
            { action: "assert", kind: "text", expected: "Nope" },
            { action: "assert", kind: "visible", expected: "Nope" },
            { action: "assert", kind: "text", expected: "Nope" },
            { action: "fail", reason: "never asked: the step already failed" },
          ],
        },
      },
    );
    const r = await run(y, d, {}, { assertTimeout: 300 });
    const rejected = r.events.filter((e) => e.type === "rejected" && e.stepId === "s2").map((e) => (e as { message: string }).message);
    expect(rejected).toHaveLength(4);
    expect(rejected[0]).toMatch(/no element contains the text "Nope"/);
    expect(rejected[1]).toMatch(/a "text" assertion needs "ref" and "expected"/);
    expect(rejected[2]).toMatch(/^you already tried assert visible "Nope" for this step and it didn't work/);
    expect(rejected[3]).toMatch(/^you already tried assert text "Nope" for this step/);

    const s2 = r.trace.steps[1]!;
    expect(s2.status).toBe("failed");
    expect(s2.failure).toMatch(/^4 attempts in a row didn't work; last error: you already tried/);

    // From the second decision on, the prompt lists every attempt that didn't work, not only the last one.
    const prompts = readFileSync(r.logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { stepId: string; messages: { content: string }[] })
      .filter((l) => l.stepId === "s2")
      .map((l) => l.messages[1]!.content);
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).not.toMatch(/didn't work/);
    expect(prompts[2]).toContain(
      `Tried for this step and didn't work (don't repeat these):\n- assert visible "Nope" → no element contains the text "Nope"\n- assert text "Nope" → a "text" assertion needs "ref" and "expected"`,
    );
    expect(prompts[2]).toMatch(/Reply with a different action for the current step, or \{"action":"fail"/);
  });

  test("a goto gets the page-load timeout, not the shorter action timeout", async () => {
    const { y, d } = writeCase(
      "slow-goto",
      `name: Slow goto
baseURL: http://127.0.0.1:3000
steps:
  - Go to /slow?ms=1000
`,
      { steps: { s1: [{ action: "goto", url: "/slow?ms=1000" }, { action: "done" }] } },
    );
    const r = await run(y, d, {}, { actionTimeout: 300, navigationTimeout: 5000 });
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.status).toBe("complete");
  });

  test("a goto that timed out may be tried again (a slow site, as seen with a real one)", async () => {
    const { y, d } = writeCase(
      "goto-timeout",
      `name: Goto timeout
baseURL: http://127.0.0.1:3000
steps:
  - Go to /slow?ms=1500
`,
      {
        steps: {
          s1: [
            { action: "goto", url: "/slow?ms=1500" },
            { action: "done" },
            { action: "done" },
            { action: "goto", url: "/slow?ms=1500" },
            { action: "done" },
          ],
        },
      },
    );
    const r = await run(y, d, {}, { navigationTimeout: 300 });
    const rejected = r.events.filter((e) => e.type === "rejected").map((e) => (e as { message: string }).message);
    expect(rejected).toEqual([
      "the page /slow?ms=1500 didn't load within 0.3s; the site may just be slow, so the same goto can be tried again",
      // "done" is refused while the last action failed, and the message doesn't pile up.
      "the last action failed (the page /slow?ms=1500 didn't load within 0.3s; the site may just be slow, so the same goto can be tried again); fix it, or reply with \"fail\" if the step can't be done",
      "the last action failed (the page /slow?ms=1500 didn't load within 0.3s; the site may just be slow, so the same goto can be tried again); fix it, or reply with \"fail\" if the step can't be done",
    ]);
    // The same goto again was not refused.
    expect(r.trace.steps[0]!.status).toBe("passed");
    expect(r.trace.steps[0]!.actions.map((a) => a.type)).toEqual(["goto"]);
  });

  test("a page whose load event never comes is used anyway", async () => {
    const { y, d } = writeCase(
      "slow-load",
      `name: Slow load
baseURL: http://127.0.0.1:3000
steps:
  - Go to /slow-load?ms=5000
  - Check the heading says "Slow load"
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/slow-load?ms=5000" }, { action: "done" }],
          s2: [{ action: "assert", kind: "text", target: { role: "heading", name: "Slow load" }, expected: "Slow load" }, { action: "done" }],
        },
      },
    );
    // "load" waits for an image that takes 5 s; settle gives up on it after 3 × 200 ms.
    const r = await run(y, d, {}, { settle: { quietMs: 100, maxMs: 200 } });
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.status).toBe("complete");
  });

  test("a step the model calls done without any action passes, with a warning", async () => {
    const { y, d } = writeCase(
      "no-action",
      `name: No action
baseURL: http://127.0.0.1:3000
steps:
  - Go to /login
  - Check that the login page is open
`,
      {
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          s2: [{ action: "done", reason: "the login page is already open" }],
        },
      },
    );
    const r = await run(y, d);
    const warnings = r.events.filter((e) => e.type === "warning").map((e) => (e as { message: string }).message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Step 2 passed without any action: the model said it was already done \(“the login page is already open”\)/);
    expect(r.trace.steps[1]!.status).toBe("passed");
    // The warning comes right before the step's result.
    const at = r.events.findIndex((e) => e.type === "warning");
    expect(r.events[at + 1]).toMatchObject({ type: "step-finished", stepId: "s2" });
  });
});

describe("snapshot budget", () => {
  test("the user is warned, once per page, when the snapshot is cut to fit the budget", async () => {
    const r = await run(join(CASES, "login.yaml"), join(CASES, "login.decisions.json"), {}, { maxSnapshotTokens: 40 });
    const cuts = r.events
      .filter((e) => e.type === "warning" && e.message.startsWith("Page too big for the model"))
      .map((e) => (e as { message: string }).message);
    expect(cuts.length).toBeGreaterThan(0);
    expect(cuts[0]).toMatch(/saw only \d+ of the \d+ lines of http:\/\/.+ \(budget 40 tokens.*It can't see or use the \d+ lines cut at the end\. Raise maxSnapshotTokens/);
    const pages = cuts.map((m) => /lines of (\S+) /.exec(m)![1]);
    expect(new Set(pages).size).toBe(pages.length);
  });

  test("no warning when the page fits", async () => {
    const r = await run(join(CASES, "login.yaml"), join(CASES, "login.decisions.json"));
    expect(r.events.some((e) => e.type === "warning" && e.message.startsWith("Page too big"))).toBe(false);
  });
});

describe("aria-ref selector (not in Playwright's typed API)", () => {
  test("modal detection: native <dialog>.showModal() and aria-modal are modal, a banner is not", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.setContent(`<main><button>Behind</button></main>
        <div role="dialog" aria-label="Cookies"><button>Accept</button></div>`);
      let out = renderSnapshot(await takeSnapshot(page, new Redactor()), { compact: true, maxTokens: 10_000 });
      expect(out).toContain('button "Behind"');
      expect(out).not.toContain("[modal]");

      await page.setContent(`<main><button>Behind</button></main>
        <dialog id="d" aria-label="Confirm"><button>OK</button></dialog>
        <script>document.getElementById("d").showModal()</script>`);
      out = renderSnapshot(await takeSnapshot(page, new Redactor()), { compact: true, maxTokens: 10_000 });
      expect(out).toContain("[modal]");
      expect(out).not.toContain('button "Behind"');
    } finally {
      await browser.close();
    }
  });

  test("modal detection: a dialog whose page is made inert / aria-hidden (OOUI, Wikipedia) is modal", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.setContent(`<header inert aria-hidden="true"><a href="#">Edit</a></header>
        <main inert aria-hidden="true"><button>Behind</button></main>
        <div class="windows"><div role="dialog" aria-label="Welcome"><button>Start editing</button></div></div>`);
      let out = renderSnapshot(await takeSnapshot(page, new Redactor()), { compact: true, maxTokens: 10_000 });
      expect(out).toContain('dialog "Welcome" [modal]');
      expect(out).toContain('button "Start editing"');
      expect(out).not.toContain("Behind");

      // One visible part of the page still usable: not modal.
      await page.setContent(`<main inert><button>Behind</button></main><nav><a href="#">Home</a></nav>
        <div role="dialog" aria-label="Welcome"><button>Start editing</button></div>`);
      out = renderSnapshot(await takeSnapshot(page, new Redactor()), { compact: true, maxTokens: 10_000 });
      expect(out).not.toContain("[modal]");
    } finally {
      await browser.close();
    }
  });

  test("an element behind a modal gets an explicit error instead of 'could not build a stable locator'", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.setContent(`<main inert aria-hidden="true"><a href="#"><span>Edit</span></a></main>
        <div role="dialog" aria-label="Welcome"><button>Start editing</button></div>`);
      const redactor = new Redactor();
      const snap = await takeSnapshot(page, redactor);
      const node = [...snap.byRef.values()].find((n) => n.role === "link");
      expect(node).toBeDefined();
      const handle = await page.locator("main a").elementHandle();
      await expect(
        synthesizeTarget(page, node!.ref!, node!, handle!, redactor, { testIdAttribute: "data-testid" }),
      ).rejects.toThrow(/inert or hidden.*behind an open dialog/);
    } finally {
      await browser.close();
    }
  });

  test("after a dialog closes, its page is usable even if aria-hidden / inert lingers a moment or for good", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      const redactor = new Redactor();
      const target = async (selector: string) => {
        const snap = await takeSnapshot(page, redactor);
        const node = [...snap.byRef.values()].find((n) => n.role === "button");
        expect(node).toBeDefined();
        const handle = (await page.locator(selector).elementHandle())!;
        return synthesizeTarget(page, node!.ref!, node!, handle, redactor, { testIdAttribute: "data-testid" });
      };

      // The page is given back once the closing animation ends.
      await page.setContent(`<main inert aria-hidden="true"><button>Save</button></main>`);
      await page.evaluate(() => setTimeout(() => document.querySelector("main")!.removeAttribute("inert"), 300));
      await page.evaluate(() => setTimeout(() => document.querySelector("main")!.removeAttribute("aria-hidden"), 400));
      const later = await target("main button");
      expect(later.locator).toMatchObject({ kind: "role", role: "button", name: "Save" });

      // aria-hidden left behind for good, no dialog: still clickable, found another way.
      await page.setContent(`<main aria-hidden="true"><button id="save">Save</button></main>`);
      const stale = await target("main button");
      expect(stale.locator.kind).not.toBe("role");
      await toPlaywright(page, stale.locator).click({ timeout: 2000 });

      // inert for good, no dialog: refused, without blaming a dialog.
      await page.setContent(`<main inert><button>Save</button></main>`);
      await expect(target("main button")).rejects.toThrow(/is inert: the page doesn't let/);
    } finally {
      await browser.close();
    }
  }, 20_000);

  test("an option whose list closed (outside a modal dialog, like Kendo's) is 'no longer shown', not 'behind the dialog'", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.setContent(`<main aria-hidden="true"><h1>App</h1></main>
        <div role="dialog" aria-modal="true" aria-label="Settings"><button aria-label="select">v</button></div>
        <div id="popup"><ul role="listbox"><li role="option">OpcenterRDnL</li></ul></div>`);
      const redactor = new Redactor();
      const snap = await takeSnapshot(page, redactor);
      const node = [...snap.byRef.values()].find((n) => n.role === "option");
      expect(node).toBeDefined();
      const handle = (await page.locator("li").elementHandle())!;
      // The list closes (focus went elsewhere) between the snapshot and the action.
      await page.evaluate(() => {
        const p = document.getElementById("popup")!;
        p.setAttribute("aria-hidden", "true");
        p.style.display = "none";
      });
      await expect(
        synthesizeTarget(page, node!.ref!, node!, handle, redactor, { testIdAttribute: "data-testid" }),
      ).rejects.toThrow(/is no longer shown: the list or menu it was in has closed/);
    } finally {
      await browser.close();
    }
  }, 20_000);

  test("a clickable tile whose text is in a child element gets a locator (Opcenter launch pad)", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      const tile = (title: string, sub: string) => `<li><div class="widget" style="cursor:pointer" onclick="window.clicked='${title}'">
          <div class="icon" style="cursor:pointer" onclick=""></div>
          <div class="content"><div class="title">${title}</div><div class="sub" style="display:none">${sub}</div></div>
        </div></li>`;
      await page.setContent(`<ul>${tile("OPEN SPECIFICATION", "Filter on Specifications")}${tile("OPEN FORMULATION", "Filter on Formulations")}</ul>`);
      const redactor = new Redactor();
      for (const forAssertion of [false, true]) {
        // A fresh snapshot each time, like a new turn: building a locator invalidates older refs.
        const snap = await takeSnapshot(page, redactor);
        const node = [...snap.byRef.values()].find((n) => n.value === "OPEN SPECIFICATION" || n.name === "OPEN SPECIFICATION");
        expect(node, renderSnapshot(snap, { compact: false, maxTokens: 10_000 })).toBeDefined();
        expect(node!.role).toBe("generic");
        const handle = await refLocator(page, node!.ref!).elementHandle();
        const target = await synthesizeTarget(page, node!.ref!, node!, handle!, redactor, { testIdAttribute: "data-testid", forAssertion });
        expect(target.locator).toEqual({ kind: "text", text: "OPEN SPECIFICATION", exact: true });
        expect(target.fragile).toBe(false);
      }
      // Clicking through it is clicking the tile.
      await toPlaywright(page, { kind: "text", text: "OPEN SPECIFICATION", exact: true }).click();
      expect(await page.evaluate(() => (window as unknown as { clicked?: string }).clicked)).toBe("OPEN SPECIFICATION");
    } finally {
      await browser.close();
    }
  });

  test("resolves refs, including frame-prefixed refs after navigation", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.goto(`${site.url}/login`);
      await page.goto(`${site.url}/forgot`);
      await page.goto(`${site.url}/login`);
      const yaml = await page.ariaSnapshot({ mode: "ai" });
      const ref = /button "Sign in" \[ref=([^\]]+)\]/.exec(yaml)?.[1];
      expect(ref).toBeDefined();
      expect(await refLocator(page, ref!).count()).toBe(1);
      expect(await refLocator(page, ref!).textContent()).toBe("Sign in");
    } finally {
      await browser.close();
    }
  });
});

/** One planned decision: built from the snapshot the decider looks at. */
type Planned = (find: (role: string, name: string) => string) => Decision;

/**
 * A decider with no model behind it, like the human decider will be: a fixed plan per step, refs
 * looked up by role and name. With `fresh`, it takes its own snapshot and returns it.
 */
class PlanDecider implements Decider {
  readonly id = "plan";
  readonly kind = "human";
  readonly seen: Situation[] = [];
  private readonly cursor = new Map<string, number>();

  constructor(
    private readonly plan: Record<string, Planned[]>,
    private readonly fresh = false,
  ) {}

  async decide(s: Situation, hooks: DeciderHooks): Promise<Decided> {
    this.seen.push(s);
    const i = this.cursor.get(s.stepId) ?? 0;
    this.cursor.set(s.stepId, i + 1);
    const next = this.plan[s.stepId]?.[i];
    if (!next) throw new DecideError(`nothing planned for ${s.stepId}`);
    const snap = this.fresh ? await takeSnapshot(s.page, new Redactor()) : s.snapshot;
    const find = (role: string, name: string) => {
      const ref = [...snap.byRef.values()].find((n) => n.role === role && n.name === name)?.ref;
      if (!ref) throw new Error(`no ${role} "${name}" on the page`);
      return ref;
    };
    const decision = next(find);
    hooks.log({ model: this.id, messages: [], attempts: [], decision, latencyMs: 0 });
    return this.fresh ? { decision, snapshot: snap } : { decision };
  }
}

const loginPlan: Record<string, Planned[]> = {
  s1: [() => ({ action: "goto", url: "/login" }), () => ({ action: "done" })],
  s2: [
    (find) => ({ action: "fill", ref: find("textbox", "Email"), value: "{{EMAIL}}" }),
    (find) => ({ action: "fill", ref: find("textbox", "Password"), value: "{{PASSWORD}}" }),
    (find) => ({ action: "click", ref: find("button", "Sign in") }),
    () => ({ action: "done" }),
  ],
  s3: [(find) => ({ action: "assert", kind: "visible", ref: find("heading", "Welcome") }), () => ({ action: "done" })],
};

describe("explorer with a decider that is not a model", () => {
  async function runWith(decider: Decider) {
    const t = loadTest(join(CASES, "login.yaml"), { baseURL: site.url, saveStatePath: join(tmp, "plan-state.json") });
    const events: ExploreEvent[] = [];
    const r = await explore({ test: t, decider, channel, runsDir: join(tmp, "runs"), onEvent: (e) => events.push(e) });
    TraceSchema.parse(r.trace);
    return { ...r, events };
  }

  test("records the same verified trace, with no prompt, model call or token", async () => {
    const decider = new PlanDecider(loginPlan);
    const r = await runWith(decider);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(r.trace.meta).toMatchObject({ model: "plan", decider: "human" });
    expect(r.trace.meta.promptVariant).toBeUndefined();
    expect(r.stats).toMatchObject({ decisions: 8, modelCalls: 0, promptTokens: 0, rejections: 0 });
    expect(r.trace.steps[1]!.actions[2]!).toMatchObject({
      type: "click",
      target: { locator: { kind: "role", role: "button", name: "Sign in", exact: true } },
    });
    // Line N of the decision log is decision N, as the events say.
    const lines = readFileSync(r.logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(8);
    const actions = r.events.filter((e): e is Extract<ExploreEvent, { type: "action" }> => e.type === "action");
    for (const a of actions) {
      expect(JSON.parse(lines[a.decision!]!).decision).toMatchObject({ action: a.trace.type });
    }
    // Model-only events never come from a decider that doesn't emit them.
    expect(r.events.some((e) => e.type === "deciding" || e.type === "decided" || e.type === "thinking")).toBe(false);
    // The decider is shown how the step is going: what was done so far in it.
    const clickTurn = decider.seen.find((s) => s.stepId === "s2" && s.turn === 3)!;
    expect(clickTurn.state.done).toHaveLength(2);
    expect(clickTurn.state.stepText).toBe("Log in with email {{EMAIL}} and password {{PASSWORD}}");
  });

  test("refs are taken from the snapshot the decider returns, when it took a newer one", async () => {
    const r = await runWith(new PlanDecider(loginPlan, true));
    expect(r.trace.status).toBe("complete");
    expect(r.stats.rejections).toBe(0);
    expect(r.trace.steps[1]!.actions.map((a) => a.type)).toEqual(["fill", "fill", "click"]);
  });

  test("a DecideError fails the step with its message", async () => {
    const r = await runWith(new PlanDecider({ s1: loginPlan.s1!, s2: loginPlan.s2!.slice(0, 1) }));
    expect(r.trace.steps[1]).toMatchObject({ status: "failed", failure: "nothing planned for s2" });
    expect(r.trace.status).toBe("incomplete");
  });
});

test("decision logs were written for every run", () => {
  const runs = readdirSync(join(tmp, "runs"));
  expect(runs.length).toBeGreaterThanOrEqual(5);
});
