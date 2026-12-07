/**
 * The human decider, with a scripted person: they point at elements on the page (by position, as
 * the overlay will), take the action offered first unless told otherwise, and say when a step is done.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import type { Decision } from "../src/agent/actions.schema.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { launchBrowser } from "../src/browser/launch.ts";
import { parseAriaSnapshot, takeSnapshot } from "../src/browser/snapshot.ts";
import { loadConfig } from "../src/config.ts";
import { choicesFor } from "../src/human/choices.ts";
import { HumanDecider, type CaptureChannel, type CaptureTools, type HumanTurn } from "../src/human/decider.ts";
import { refAtPoint, tagRefs } from "../src/human/tags.ts";
import { Redactor } from "../src/redact.ts";
import { loadTest } from "../src/testfile.ts";
import { TraceSchema } from "../src/trace/trace.schema.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");
const SUITE = join(import.meta.dirname, "..", "bench", "suite");
const channel = loadConfig().browser.channel;

let site: RunningSite;
let tmp: string;
beforeAll(async () => {
  site = await startSite();
  tmp = mkdtempSync(join(tmpdir(), "explorer-human-"));
});
afterAll(async () => site?.close());

// ---------- what is offered for each kind of element ----------

function node(yaml: string) {
  return parseAriaSnapshot(yaml)[0]!;
}

describe("choices: the likely action first", () => {
  test("a button is clicked, a link clicked or followed", () => {
    expect(choicesFor(node('- button "Sign in" [ref=e1]'), "e1").choices[0]!.decision).toEqual({ action: "click", ref: "e1" });
    const link = choicesFor(node('- link "Forgot password?" [ref=e2]:\n  - /url: /forgot'), "e2").choices;
    expect(link[0]!.decision).toEqual({ action: "click", ref: "e2" });
    expect(link.map((c) => c.decision)).toContainEqual({ action: "goto", url: "/forgot" });
  });

  test("a field is filled with its current value to start from", () => {
    const c = choicesFor(node('- textbox "Email" [ref=e3]: alice@example.com'), "e3").choices[0]!;
    expect(c).toMatchObject({ decision: { action: "fill", ref: "e3", value: "alice@example.com" }, edit: "value" });
    expect(choicesFor(node('- textbox "Email" [ref=e3]'), "e3").choices[0]!.decision).toMatchObject({ value: "" });
  });

  test("a native select offers its options, the selected one first", () => {
    const c = choicesFor(node('- combobox "Language" [ref=e6]:\n  - option "English" [selected]\n  - option "German"'), "e6").choices[0]!;
    expect(c).toMatchObject({ decision: { action: "select", ref: "e6", option: "English" }, edit: "option", options: ["English", "German"] });
  });

  test("a checkbox is flipped", () => {
    expect(choicesFor(node('- checkbox "Emails" [checked] [ref=e10]'), "e10").choices[0]!.decision).toEqual({ action: "check", ref: "e10", checked: false });
    expect(choicesFor(node('- checkbox "Terms" [ref=e12]'), "e12").choices[0]!.decision).toEqual({ action: "check", ref: "e12", checked: true });
  });

  test("text is checked, unless the page made it clickable", () => {
    expect(choicesFor(node('- heading "Welcome" [level=1] [ref=e3]'), "e3").choices[0]!.decision).toEqual({
      action: "assert", kind: "text", ref: "e3", expected: "Welcome",
    });
    expect(choicesFor(node("- paragraph [ref=e4]:\n  - text: Preferences saved"), "e4").choices[0]!.decision).toMatchObject({
      action: "assert", kind: "text", expected: "Preferences saved",
    });
    expect(choicesFor(node("- generic [cursor=pointer] [ref=e5]: OPEN SPECIFICATION"), "e5").choices[0]!.decision).toEqual({ action: "click", ref: "e5" });
  });
});

// ---------- marking elements with their refs ----------

async function center(loc: Locator) {
  const b = await loc.boundingBox();
  if (!b) throw new Error("element has no box");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

describe("tags: which ref the person points at", () => {
  test("the element, its nearest marked ancestor, a label's control; old marks don't count", async () => {
    const { browser } = await launchBrowser({ channel });
    try {
      const page = await browser.newPage();
      await page.goto(`${site.url}/preferences`);
      // A button with an icon inside: pointing at the icon means the button.
      await page.evaluate(() => {
        const b = document.createElement("button");
        b.innerHTML = '<span id="icon" style="display:inline-block;width:20px;height:20px">★</span> Star';
        document.querySelector("main")!.append(b);
      });
      const snap = await takeSnapshot(page, new Redactor());
      const refOf = (role: string, name: string) => [...snap.byRef.entries()].find(([, n]) => n.role === role && n.name === name)?.[0];
      const r = await tagRefs(page, snap);
      expect(r.missed).toBe(0);

      const at = async (loc: Locator) => {
        const p = await center(loc);
        return refAtPoint(page, p.x, p.y);
      };
      expect(await at(page.getByRole("button", { name: "Save preferences" }))).toBe(refOf("button", "Save preferences"));
      expect(await at(page.locator("#icon"))).toBe(refOf("button", "★ Star"));
      expect(await at(page.getByText("Email notifications", { exact: true }))).toBe(refOf("checkbox", "Email notifications"));

      // Marked again without the save button: its old mark no longer counts.
      const save = refOf("button", "Save preferences")!;
      const fewer = { ...snap, byRef: new Map([...snap.byRef].filter(([ref]) => ref !== save)) };
      await tagRefs(page, fewer);
      expect(await at(page.getByRole("button", { name: "Save preferences" }))).not.toBe(save);
    } finally {
      await browser.close();
    }
  });
});

// ---------- whole runs ----------

type Move = (turn: HumanTurn, tools: CaptureTools) => Promise<Decision> | Decision;

/** A person following a plan per step; `turns` keeps every turn they were shown. */
class ScriptedPerson implements CaptureChannel {
  readonly turns: HumanTurn[] = [];
  private readonly cursor = new Map<string, number>();
  constructor(private readonly plan: Record<string, Move[]>) {}

  async ask(turn: HumanTurn, tools: CaptureTools): Promise<Decision> {
    this.turns.push(turn);
    const i = this.cursor.get(turn.stepId) ?? 0;
    this.cursor.set(turn.stepId, i + 1);
    // Steps left out of the plan aren't part of the test: the person gives up on them.
    if (!this.plan[turn.stepId]) return { action: "fail", reason: "not part of this test" };
    const move = this.plan[turn.stepId]![i];
    if (!move) throw new Error(`no move ${i} planned for ${turn.stepId}; shown: ${JSON.stringify(turn)}`);
    return move(turn, tools);
  }
}

/** Points at the element and returns what is offered for it. */
async function pointAt(tools: CaptureTools, loc: (page: Page) => Locator) {
  const p = await center(loc(tools.page));
  const ref = await refAtPoint(tools.page, p.x, p.y);
  if (!ref) throw new Error("nothing marked there");
  const c = tools.choices(ref);
  if (!c) throw new Error(`no choices for ${ref}`);
  return c;
}

/** Points at the element and takes the default action, with `edit` applied. */
const take = (loc: (page: Page) => Locator, edit: Partial<Record<string, unknown>> = {}): Move => async (_t, tools) =>
  ({ ...(await pointAt(tools, loc)).choices[0]!.decision, ...edit }) as Decision;
const done: Move = () => ({ action: "done" });

async function run(
  testFile: string,
  person: CaptureChannel,
  extra: { signal?: AbortSignal; onEvent?: (e: ExploreEvent) => void; actionTimeout?: number } = {},
) {
  const t = loadTest(testFile, { baseURL: site.url, saveStatePath: join(tmp, "state.json") });
  const events: ExploreEvent[] = [];
  const r = await explore({
    test: t,
    decider: new HumanDecider(person),
    channel,
    runsDir: join(tmp, "runs"),
    signal: extra.signal,
    actionTimeout: extra.actionTimeout,
    onEvent: (e) => {
      events.push(e);
      extra.onEvent?.(e);
    },
  });
  TraceSchema.parse(r.trace);
  return { ...r, events };
}

describe("explorer with the human decider", () => {
  test("login, picking by pointing: verified locators, replay passes", async () => {
    const person = new ScriptedPerson({
      s1: [() => ({ action: "goto", url: "/login" }), done],
      s2: [
        take((p) => p.getByLabel("Email"), { value: "{{EMAIL}}" }),
        take((p) => p.getByLabel("Password"), { value: "{{PASSWORD}}" }),
        take((p) => p.getByRole("button", { name: "Sign in" })),
        done,
      ],
      s3: [take((p) => p.getByRole("heading", { name: "Welcome" })), done],
    });
    const r = await run(join(CASES, "login.yaml"), person);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(r.trace.meta).toMatchObject({ model: "Human", decider: "human" });
    expect(r.stats).toMatchObject({ decisions: 8, modelCalls: 0, rejections: 0 });

    const [fill, , click] = r.trace.steps[1]!.actions;
    expect(fill).toMatchObject({ type: "fill", value: "{{EMAIL}}", target: { locator: { kind: "role", role: "textbox", name: "Email" } } });
    expect(click).toMatchObject({ type: "click", target: { locator: { kind: "role", role: "button", name: "Sign in" } } });
    expect(r.trace.steps[2]!.actions[0]).toMatchObject({ type: "assert", kind: "text", expected: "Welcome" });

    // The person is told where they are, and the status line says the run waits for them.
    expect(person.turns[2]).toMatchObject({ stepNumber: 2, stepCount: 3, turn: 1, variables: ["EMAIL", "PASSWORD"] });
    expect(person.turns[4]!.done).toHaveLength(2);
    expect(r.events.some((e) => e.type === "activity" && e.phase === "waiting")).toBe(true);
  });

  test("preferences with the defaults: a select, a custom dropdown, a checkbox", async () => {
    const person = new ScriptedPerson({
      s1: [() => ({ action: "goto", url: "/preferences" }), done],
      s2: [take((p) => p.getByLabel("Language"), { option: "German" }), done],
      s3: [take((p) => p.getByRole("button", { name: "Theme Light" })), take((p) => p.getByRole("option", { name: "Dark" })), done],
      s4: [take((p) => p.getByRole("checkbox", { name: "Email notifications" })), done],
      s5: [take((p) => p.getByRole("button", { name: "Save preferences" })), done],
      s6: [take((p) => p.getByRole("status"), { expected: "Preferences saved" }), done],
    });
    const r = await run(join(SUITE, "preferences.yaml"), person);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    const actions = r.trace.steps.flatMap((s) => s.actions);
    expect(actions.map((a) => a.type)).toEqual(["goto", "select", "click", "click", "check", "click", "assert"]);
    expect(actions[4]).toMatchObject({ type: "check", checked: false });
  });

  test("an unusable answer is sent back with why, and so is a rejected action", async () => {
    const person = new ScriptedPerson({
      s1: [
        () => ({ action: "goto", url: "/login" }),
        // Not a complete action, then a ref from nowhere, then an action the harness refuses.
        () => ({ action: "fill" }) as unknown as Decision,
        () => ({ action: "click", ref: "e999" }),
        async (_t, tools) => ({ action: "fill", ref: (await pointAt(tools, (p) => p.getByRole("button", { name: "Sign in" }))).ref, value: "x" }),
        // "done" right after a failed action is refused: the person does something that works first.
        take((p) => p.getByLabel("Email"), { value: "{{EMAIL}}" }),
        done,
      ],
    });
    const r = await run(join(CASES, "login.yaml"), person);
    const s1 = person.turns.filter((t) => t.stepId === "s1");
    expect(s1[2]!.lastError).toMatch(/isn't a complete action/);
    expect(s1[3]!.lastError).toMatch(/isn't on the page as last seen/);
    expect(s1[4]!.lastError).toMatch(/can't fill .*it is a button/);
    expect(r.trace.steps[0]!.status).toBe("passed");
  });

  test("content that appeared during the turn is marked after a refresh, and its ref is used", async () => {
    const person = new ScriptedPerson({
      s1: [() => ({ action: "goto", url: "/preferences" }), done],
      s2: [done],
      s3: [
        async (_t, tools) => {
          // The list opens without an action (as a hover menu would): its options aren't marked yet,
          // so pointing at one finds the marked element around it (the form).
          await tools.page.evaluate(() => {
            document.getElementById("theme-list")!.hidden = false;
          });
          const p = await center(tools.page.getByRole("option", { name: "Dark" }));
          const before = await refAtPoint(tools.page, p.x, p.y);
          expect(before && tools.choices(before)?.role).toBe("form");
          await tools.refresh();
          return (await pointAt(tools, (pg) => pg.getByRole("option", { name: "Dark" }))).choices[0]!.decision;
        },
        done,
      ],
    });
    const r = await run(join(SUITE, "preferences.yaml"), person, {});
    expect(r.trace.steps[2]).toMatchObject({ status: "passed" });
    expect(r.trace.steps[2]!.actions[0]).toMatchObject({ type: "click", target: { locator: { kind: "role", role: "option", name: "Dark" } } });
  });

  test("the person's actions have no time limit: a button that takes a while to be usable is waited for", async () => {
    const person = new ScriptedPerson({
      s1: [() => ({ action: "goto", url: "/login" }), done],
      s2: [
        take((p) => p.getByLabel("Email"), { value: "{{EMAIL}}" }),
        take((p) => p.getByLabel("Password"), { value: "{{PASSWORD}}" }),
        async (t, tools) => {
          const d = await take((p) => p.getByRole("button", { name: "Sign in" }))(t, tools);
          // Usable only well after the (shortened) action timeout.
          await tools.page.evaluate(() => {
            const b = document.querySelector<HTMLButtonElement>("button[type=submit]")!;
            b.disabled = true;
            setTimeout(() => (b.disabled = false), 1000);
          });
          return d;
        },
        done,
      ],
      s3: [take((p) => p.getByRole("heading", { name: "Welcome" })), done],
    });
    const r = await run(join(CASES, "login.yaml"), person, { actionTimeout: 300 });
    expect(r.events.filter((e) => e.type === "rejected")).toEqual([]);
    expect(r.trace.steps.map((s) => s.status)).toEqual(["passed", "passed", "passed"]);
  });

  test("Stop during an action that never becomes possible ends the run as stopped", async () => {
    const stop = new AbortController();
    const person = new ScriptedPerson({
      s1: [() => ({ action: "goto", url: "/login" }), done],
      s2: [
        async (t, tools) => {
          const d = await take((p) => p.getByRole("button", { name: "Sign in" }))(t, tools);
          await tools.page.evaluate(() => {
            document.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled = true;
          });
          return d;
        },
      ],
    });
    const r = await run(join(CASES, "login.yaml"), person, {
      signal: stop.signal,
      actionTimeout: 300,
      onEvent: (e) => {
        if (e.type === "activity" && e.phase === "acting" && e.label.includes("Sign in")) setTimeout(() => stop.abort(), 1000);
      },
    });
    expect(r.trace.steps[1]).toMatchObject({ status: "failed", failure: "stopped by the user" });
    expect(r.trace.steps[2]!.status).toBe("not-run");
    expect(r.trace.status).toBe("incomplete");
  });

  test("Stop while waiting for the person ends the run as stopped", async () => {
    const stop = new AbortController();
    // A person who never answers.
    const person = new ScriptedPerson({ s1: [() => new Promise<Decision>(() => {})] });
    const r = await run(join(CASES, "login.yaml"), person, {
      signal: stop.signal,
      onEvent: (e) => {
        if (e.type === "activity" && e.phase === "waiting") stop.abort();
      },
    });
    expect(r.trace.steps[0]).toMatchObject({ status: "failed", failure: "stopped by the user" });
    expect(r.trace.status).toBe("incomplete");
  });
});
