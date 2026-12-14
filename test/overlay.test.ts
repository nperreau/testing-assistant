/**
 * The capture overlay, driven like a person would: real mouse moves and clicks on the page and on
 * the overlay, and the keyboard. Nothing reaches into the overlay's DOM (its shadow root is closed);
 * `__explorerOverlay.rect()` / `state()` only say where things are and what is shown.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { AssistedDecider } from "../src/agent/assisted-decider.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { renderSnapshot, takeSnapshot } from "../src/browser/snapshot.ts";
import { loadConfig } from "../src/config.ts";
import { HumanDecider, type HumanTurn } from "../src/human/decider.ts";
import { OverlayChannel } from "../src/human/overlay.ts";
import { ScriptedModel } from "../src/llm/backends/scripted.ts";
import { Redactor } from "../src/redact.ts";
import { loadTest } from "../src/testfile.ts";
import { TraceSchema, type TraceAction } from "../src/trace/trace.schema.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");
const SUITE = join(import.meta.dirname, "..", "bench", "suite");
const channel = loadConfig().browser.channel;

let site: RunningSite;
let tmp: string;
beforeAll(async () => {
  site = await startSite();
  tmp = mkdtempSync(join(tmpdir(), "explorer-overlay-"));
});
afterAll(async () => site?.close());

interface OverlayState {
  turn: boolean;
  sent: boolean;
  confirmStop: boolean;
  stopping: boolean;
  hover: string | null;
  picked: string | null;
  choices: string[] | null;
  choice: number | null;
  message: string;
  text: string;
  focus: string | null;
  vfocus: string | null;
}

const state = (page: Page) =>
  page.evaluate(() => (window as unknown as { __explorerOverlay: { state(): OverlayState } }).__explorerOverlay.state());

async function center(loc: Locator) {
  const b = await loc.boundingBox();
  if (!b) throw new Error("element has no box");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Clicks a part of the overlay (a selector inside it). */
async function clickOverlay(page: Page, selector: string) {
  const r = await page.evaluate(
    (s) => (window as unknown as { __explorerOverlay: { rect(s: string): { x: number; y: number; width: number; height: number } | null } }).__explorerOverlay.rect(s),
    selector,
  );
  if (!r) throw new Error(`no ${selector} in the overlay`);
  await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
}

/** Points at an element, clicks it, and waits for the popup. */
async function pick(page: Page, loc: Locator) {
  const c = await center(loc);
  await page.mouse.move(c.x, c.y);
  await page.mouse.click(c.x, c.y);
  await page
    .waitForFunction(() => (window as unknown as { __explorerOverlay: { state(): OverlayState } }).__explorerOverlay.state().choices !== null, null, { timeout: 5000 })
    .catch(async () => {
      throw new Error(`no popup after clicking at ${c.x},${c.y}; the overlay shows ${JSON.stringify(await state(page).catch(() => undefined))}`);
    });
}

/** Replaces what the focused field holds. */
async function retype(page: Page, text: string) {
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(text);
}

type Move = (page: Page, turn: HumanTurn) => Promise<void>;

/** After a move, the overlay must have sent an answer (or be gone with the turn): otherwise say what it shows. */
async function answered(page: Page, what: string) {
  try {
    await page.waitForFunction(
      () => {
        const o = (window as unknown as { __explorerOverlay?: { state(): OverlayState } }).__explorerOverlay;
        return !o || o.state().sent || !o.state().turn;
      },
      null,
      { timeout: 5000 },
    );
  } catch (e) {
    // The page moved on meanwhile (a navigation): the answer went out.
    if (/context was destroyed|navigation|Target .* closed/i.test(String(e))) return;
    const s = await state(page).catch(() => undefined);
    throw new Error(`${what}: no answer from the overlay; it shows ${JSON.stringify(s)}`);
  }
}

const done: Move = (page) => clickOverlay(page, '[data-act="done"]');
const goTo = (path: string): Move => async (page) => {
  await clickOverlay(page, '[data-act="goto"]');
  await retype(page, path);
  await page.keyboard.press("Enter");
};

/** Runs a test with the overlay; a robot makes the moves planned for each step as its turns come. */
async function run(testFile: string, plan: Record<string, Move[]>, extra: { beforeAction?: (a: TraceAction, page: Page) => Promise<void> } = {}) {
  const t = loadTest(testFile, { baseURL: site.url, saveStatePath: join(tmp, "state.json") });
  const stop = new AbortController();
  const errors: unknown[] = [];
  const turns: HumanTurn[] = [];
  const cursor = new Map<string, number>();
  const overlay = new OverlayChannel({
    // The bar's Stop ends the run, as in the app.
    onStop: () => stop.abort(),
    onTurn: (turn, page) => {
      turns.push(turn);
      const i = cursor.get(turn.stepId) ?? 0;
      cursor.set(turn.stepId, i + 1);
      const move = plan[turn.stepId]?.[i];
      const go = (move ? move(page, turn) : clickOverlay(page, '[data-act="fail"]').then(() => retype(page, "not in this test")).then(() => page.keyboard.press("Enter")))
        .then(() => answered(page, `${turn.stepId} move ${i}`));
      go.catch((e: unknown) => {
        errors.push(e);
        stop.abort();
      });
    },
  });
  const events: ExploreEvent[] = [];
  const r = await explore({
    test: t,
    decider: new HumanDecider(overlay),
    channel,
    runsDir: join(tmp, "runs"),
    signal: stop.signal,
    onEvent: (e) => events.push(e),
    beforeAction: extra.beforeAction,
  });
  if (errors.length) throw errors[0];
  TraceSchema.parse(r.trace);
  return { ...r, events, turns };
}

describe("capture overlay", () => {
  test("login, recorded with the mouse and keyboard; the overlay never shows to the page", async () => {
    const outside: boolean[] = [];
    const r = await run(
      join(CASES, "login.yaml"),
      {
        s1: [
          async (page, turn) => {
            // While it's the person's turn, the overlay is in the page but invisible to snapshots and locators.
            expect(turn.stepNumber).toBe(1);
            const snap = renderSnapshot(await takeSnapshot(page, new Redactor()), { compact: false, maxTokens: 99_999 });
            expect(snap).not.toMatch(/Step done|Step 1 of/);
            expect(await page.getByRole("button", { name: "Step done" }).count()).toBe(0);
            expect(await page.getByText("Step 1 of 3").count()).toBe(0);
            await goTo("/login")(page, turn);
          },
          done,
        ],
        s2: [
          async (page) => {
            await pick(page, page.getByLabel("Email"));
            expect((await state(page)).choices![0]).toBe("Type text");
            await retype(page, "{{EMAIL}}"); // the value field has the focus
            await page.keyboard.press("Enter");
          },
          async (page) => {
            await pick(page, page.getByLabel("Password"));
            await clickOverlay(page, '[data-var="PASSWORD"]');
            await clickOverlay(page, '[data-act="ok"]');
          },
          async (page) => {
            await pick(page, page.getByRole("button", { name: "Sign in" }));
            expect((await state(page)).choices![0]).toBe("Click");
            // Ctrl+Enter: OK, then the step is done (no turn to press "Step done" in).
            await page.keyboard.press("Control+Enter");
          },
        ],
        s3: [
          async (page, turn) => {
            expect(turn.lastRecorded).toBeUndefined();
            expect((await state(page)).text).toContain("Nothing recorded in this step yet");
            // Text typed for "Check the text", then a switch to "Check it is visible": the text stays behind.
            await pick(page, page.getByRole("heading", { name: "Welcome" }));
            await retype(page, "Wel");
            await clickOverlay(page, '[data-choice="1"]');
            expect((await state(page)).choice).toBe(1);
            await clickOverlay(page, '[data-act="ok"]');
          },
          async (page) => {
            await pick(page, page.getByRole("heading", { name: "Welcome" }));
            await page.keyboard.press("Enter"); // "Check the text", "Welcome" filled in
          },
          async (page, turn) => {
            expect(turn.lastRecorded).toMatchObject({ summary: expect.stringContaining("getByRole('heading'"), fragile: false });
            // The bar lists every action recorded in this step so far.
            expect(turn.done).toHaveLength(2);
            const text = (await state(page)).text;
            for (const line of turn.done) expect(text).toContain(line);
            // Ctrl+Enter with nothing picked: the step is done.
            await page.keyboard.press("Control+Enter");
          },
        ],
      },
      {
        beforeAction: async (_a, page) => {
          outside.push(await page.evaluate(() => document.querySelector("explorer-capture") === null));
        },
      },
    );
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(r.turns.filter((t) => t.stepId === "s2")).toHaveLength(3);
    const s2 = r.trace.steps[1]!.actions;
    expect(s2.map((a) => a.type)).toEqual(["fill", "fill", "click"]);
    expect(s2[0]).toMatchObject({ value: "{{EMAIL}}", target: { locator: { kind: "role", role: "textbox", name: "Email" } } });
    expect(s2[1]).toMatchObject({ value: "{{PASSWORD}}" });
    const [visible, text] = r.trace.steps[2]!.actions;
    expect(visible).toMatchObject({ type: "assert", kind: "visible" });
    expect(visible && "expected" in visible ? visible.expected : undefined).toBeUndefined();
    expect(text).toMatchObject({ type: "assert", kind: "text", expected: "Welcome" });
    // Out of the page whenever the explorer acted.
    expect(outside.length).toBe(r.stats.actions);
    expect(outside.every(Boolean)).toBe(true);
  });

  test("recorded actions can be removed from the step; later ones keep ids of their own", async () => {
    const shown = (page: Page) => state(page).then((s) => s.text);
    const removeAt = async (page: Page, index: number) => {
      await clickOverlay(page, `[data-act="remove"][data-index="${index}"]`);
      await page.waitForFunction(
        () => (window as unknown as { __explorerOverlay: { state(): OverlayState } }).__explorerOverlay.state().message.startsWith("Removed"),
        null,
        { timeout: 5000 },
      );
    };
    const r = await run(join(CASES, "login.yaml"), {
      s1: [goTo("/login"), done],
      s2: [
        async (page) => {
          // A wrong value first: removed below.
          await pick(page, page.getByLabel("Email"));
          await retype(page, "wrong@example.com");
          await page.keyboard.press("Enter");
        },
        async (page) => {
          await pick(page, page.getByLabel("Email"));
          await retype(page, "{{EMAIL}}");
          await page.keyboard.press("Enter");
        },
        async (page, turn) => {
          expect(turn.done).toHaveLength(2);
          expect(turn.done[0]).toContain("wrong@example.com");
          await removeAt(page, 0);
          // The list (before the note that says what was removed) has only the right value left.
          const list = (await shown(page)).split("Removed “")[0]!;
          expect(list).not.toContain("wrong@example.com");
          expect(list).toContain("{{EMAIL}}");
          expect(list).not.toContain("2.");
          // Removing doesn't answer: the turn goes on.
          expect((await state(page)).sent).toBe(false);
          await pick(page, page.getByLabel("Password"));
          await clickOverlay(page, '[data-var="PASSWORD"]');
          await clickOverlay(page, '[data-act="ok"]');
        },
        async (page, turn) => {
          // The next turn starts from the list as it is now.
          expect(turn.done).toHaveLength(2);
          expect(turn.done.join("\n")).not.toContain("wrong@example.com");
          await pick(page, page.getByRole("button", { name: "Sign in" }));
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s3: [
        async (page) => {
          await pick(page, page.getByRole("heading", { name: "Welcome" }));
          await page.keyboard.press("Enter");
        },
        async (page, turn) => {
          // Removing the only action: back to nothing recorded.
          expect(turn.lastRecorded).toBeDefined();
          await removeAt(page, 0);
          expect(await shown(page)).toContain("Nothing recorded in this step yet");
          await pick(page, page.getByRole("heading", { name: "Welcome" }));
          await clickOverlay(page, '[data-choice="1"]');
          await clickOverlay(page, '[data-act="ok"]');
        },
        done,
      ],
    });
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    const [, s2, s3] = r.trace.steps;
    expect(s2!.actions.map((a) => a.type)).toEqual(["fill", "fill", "click"]);
    expect(s2!.actions.map((a) => a.id)).toEqual(["s2.a2", "s2.a3", "s2.a4"]);
    expect(s2!.actions[0]).toMatchObject({ value: "{{EMAIL}}" });
    expect(s3!.actions.map((a) => a.id)).toEqual(["s3.a2"]);
    expect(s3!.actions[0]).toMatchObject({ type: "assert", kind: "visible" });
    const removed = r.events.filter((e) => e.type === "action-removed");
    expect(removed.map((e) => e.actionId)).toEqual(["s2.a1", "s3.a1"]);
    expect(r.stats.actions).toBe(5);
  });

  test("Stop in the bar ends the run, once confirmed: the steps done are kept, the rest aren't run", async () => {
    const r = await run(join(CASES, "login.yaml"), {
      s1: [goTo("/login"), done],
      s2: [
        async (page) => {
          await pick(page, page.getByLabel("Email"));
          await retype(page, "{{EMAIL}}");
          await page.keyboard.press("Enter");
        },
        async (page) => {
          // Stop asks first; Esc (or a click in the page) keeps recording.
          await clickOverlay(page, '[data-act="stop"]');
          expect(await state(page)).toMatchObject({ confirmStop: true, sent: false, focus: null });
          expect((await state(page)).text).toContain("Stop the run?");
          await page.keyboard.press("Escape");
          expect(await state(page)).toMatchObject({ confirmStop: false, sent: false });
          await clickOverlay(page, '[data-act="stop"]');
          const c = await center(page.getByLabel("Password"));
          await page.mouse.click(c.x, c.y);
          expect(await state(page)).toMatchObject({ confirmStop: false, picked: null, sent: false });
          // Confirmed with the button (Enter does it too).
          await clickOverlay(page, '[data-act="stop"]');
          await clickOverlay(page, '[data-act="stop-ok"]');
        },
      ],
    });
    expect(r.trace.status).toBe("incomplete");
    const [s1, s2, s3] = r.trace.steps;
    expect(s1!.status).toBe("passed");
    expect(s2).toMatchObject({ status: "failed", failure: "stopped by the user" });
    expect(s3!.status).toBe("not-run");
    // No turn after the stop.
    expect(r.turns.filter((t) => t.stepId === "s2")).toHaveLength(2);
    expect(r.turns.some((t) => t.stepId === "s3")).toBe(false);
  });

  test("preferences: a select, a custom dropdown, a checkbox, a status; the page is held back meanwhile", async () => {
    const r = await run(join(SUITE, "preferences.yaml"), {
      s1: [goTo("/preferences"), done],
      s2: [
        async (page) => {
          await pick(page, page.getByLabel("Language"));
          expect((await state(page)).choices![0]).toBe("Choose an option");
          await page.keyboard.type("G"); // the option list has the focus: typing picks German
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s3: [
        async (page) => {
          await pick(page, page.getByRole("button", { name: "Theme Light" }));
          await page.keyboard.press("Enter");
        },
        async (page) => {
          await pick(page, page.getByRole("option", { name: "Dark" }));
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s4: [
        async (page) => {
          // Pointing at the label's text means the checkbox; its default is to flip it.
          await pick(page, page.getByText("Email notifications", { exact: true }));
          expect((await state(page)).choices![0]).toBe("Uncheck");
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s5: [
        async (page) => {
          // A click on the page while choosing doesn't reach it: the form isn't submitted.
          const save = await center(page.getByRole("button", { name: "Save preferences" }));
          await page.mouse.click(save.x, save.y);
          await page.waitForFunction(() => (window as unknown as { __explorerOverlay: { state(): OverlayState } }).__explorerOverlay.state().choices !== null);
          await page.keyboard.press("Escape");
          expect((await state(page)).picked).toBeNull();
          expect(await page.locator("#pref-status").textContent()).toBe("");
          await pick(page, page.getByRole("button", { name: "Save preferences" }));
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s6: [
        async (page) => {
          await pick(page, page.getByRole("status"));
          await retype(page, "Preferences saved");
          await page.keyboard.press("Enter");
        },
        done,
      ],
    });
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    const actions = r.trace.steps.flatMap((s) => s.actions);
    expect(actions.map((a) => a.type)).toEqual(["goto", "select", "click", "click", "check", "click", "assert"]);
    expect(actions[1]).toMatchObject({ type: "select", option: "German" });
    expect(actions[4]).toMatchObject({ type: "check", checked: false });
  });

  test("a dropdown list that closes on focus loss or a click elsewhere (Kendo) stays open while the person uses the overlay", async () => {
    const file = join(tmp, "settings-dialog.yaml");
    writeFileSync(file, ["name: Settings dialog", "baseURL: http://127.0.0.1:3000", "steps:", "  - Go to /settings-dialog", "  - Choose the database and save", ""].join("\n"));
    const listOpen = (page: Page) => page.locator("#db-popup").isVisible();
    const pageFocus = (page: Page) => page.evaluate(() => document.activeElement?.id ?? null);
    const r = await run(file, {
      s1: [goTo("/settings-dialog"), done],
      s2: [
        async (page) => {
          await pick(page, page.getByRole("button", { name: "select" }));
          await page.keyboard.press("Enter");
        },
        async (page) => {
          expect(await listOpen(page)).toBe(true);
          await pick(page, page.getByRole("option", { name: "OpcenterRDnL" }));
          // OK only looks focused: the dropdown keeps the real focus, and its list stays open.
          expect(await state(page)).toMatchObject({ choice: 0, vfocus: "ok", focus: null });
          expect(await pageFocus(page)).toBe("db");
          expect(await listOpen(page)).toBe(true);
          // Clicks in the popup don't reach the page either.
          await clickOverlay(page, '[data-choice="1"]');
          expect((await state(page)).choice).toBe(1);
          // A choice to type into takes the real focus; the page still isn't told.
          const text = (await state(page)).choices!.indexOf("Check the text");
          expect(text).toBeGreaterThan(0);
          await clickOverlay(page, `[data-choice="${text}"]`);
          expect((await state(page)).focus).toBe("edit");
          expect(await listOpen(page)).toBe(true);
          await clickOverlay(page, '[data-choice="0"]');
          expect(await state(page)).toMatchObject({ choice: 0, focus: null });
          expect(await listOpen(page)).toBe(true);
          await clickOverlay(page, '[data-act="ok"]');
        },
        async (page) => {
          await pick(page, page.getByRole("button", { name: "select" }));
          await page.keyboard.press("Enter");
        },
        async (page) => {
          await pick(page, page.getByRole("option", { name: "RDnL_PED" }));
          // The keyboard works the popup with the focus still in the page.
          await page.keyboard.press("ArrowDown");
          expect((await state(page)).choice).toBe(1);
          await page.keyboard.press("ArrowUp");
          expect((await state(page)).choice).toBe(0);
          await page.keyboard.press("Tab");
          expect((await state(page)).vfocus).toBe("cancel");
          await page.keyboard.press("Shift+Tab");
          expect((await state(page)).vfocus).toBe("ok");
          expect(await pageFocus(page)).toBe("db");
          expect(await listOpen(page)).toBe(true);
          await page.keyboard.press("Enter");
        },
        async (page) => {
          await pick(page, page.getByRole("button", { name: "Save" }));
          await page.keyboard.press("Enter");
        },
        done,
      ],
    });
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    const s2 = r.trace.steps[1]!.actions;
    expect(s2.map((a) => (a.type === "click" && a.target ? a.target.locator : a.type))).toMatchObject([
      { kind: "role", role: "button", name: "select" },
      { kind: "role", role: "option", name: "OpcenterRDnL" },
      { kind: "role", role: "button", name: "select" },
      { kind: "role", role: "option", name: "RDnL_PED" },
      { kind: "role", role: "button", name: "Save" },
    ]);
  });

  test("Alt+↑ goes to the element around, Alt+↓ back; new content is marked before it is picked", async () => {
    const r = await run(join(SUITE, "preferences.yaml"), {
      s1: [goTo("/preferences"), done],
      s2: [
        async (page) => {
          const c = await center(page.getByRole("button", { name: "Save preferences" }));
          await page.mouse.move(c.x, c.y);
          const button = (await state(page)).hover;
          expect(button).not.toBeNull();
          await page.keyboard.press("Alt+ArrowUp");
          const around = (await state(page)).hover;
          expect(around).not.toBe(button);
          await page.keyboard.press("Alt+ArrowDown");
          expect((await state(page)).hover).toBe(button);

          // The theme list opens on its own (like a hover menu): its options aren't marked yet.
          await page.evaluate(() => {
            document.getElementById("theme-list")!.hidden = false;
          });
          await pick(page, page.getByRole("option", { name: "Dark" }));
          expect((await state(page)).choices![0]).toBe("Click");
          await page.keyboard.press("Enter");
        },
        done,
      ],
      s3: [
        async (page) => {
          await clickOverlay(page, '[data-act="fail"]');
          await page.keyboard.type("covered in the step before");
          await page.keyboard.press("Enter");
        },
      ],
    });
    expect(r.trace.steps[1]!.actions[0]).toMatchObject({ type: "click", target: { locator: { kind: "role", role: "option", name: "Dark" } } });
    expect(r.trace.steps[2]).toMatchObject({ status: "failed", failure: "gave up: covered in the step before" });
  });
});

describe("capture overlay, when the AI asks for help", () => {
  test("the AI gives up, the bar says so, the person clicks and finishes the step (Ctrl+Enter); the AI goes on on the next page", async () => {
    const decisions = join(tmp, "assisted.decisions.json");
    writeFileSync(
      decisions,
      JSON.stringify({
        steps: {
          s1: [{ action: "goto", url: "/login" }, { action: "done" }],
          s2: [
            { action: "fill", target: { role: "textbox", name: "Email" }, value: "{{EMAIL}}" },
            { action: "fill", target: { role: "textbox", name: "Password" }, value: "{{PASSWORD}}" },
            { action: "fail", reason: "I can't find a sign-in button" },
          ],
          s3: [{ action: "assert", kind: "visible", target: { role: "heading", name: "Welcome" } }, { action: "done" }],
        },
      }),
    );
    const stop = new AbortController();
    const errors: unknown[] = [];
    const turns: HumanTurn[] = [];
    const overlay = new OverlayChannel({
      onStop: () => stop.abort(),
      onTurn: (turn, page) => {
        turns.push(turn);
        const go = (async () => {
          if (turns.length > 1) throw new Error(`asked again: ${JSON.stringify(turn)}`);
          expect((await state(page)).text).toContain("The AI gave up: I can't find a sign-in button");
          await pick(page, page.getByRole("button", { name: "Sign in" }));
          await page.keyboard.press("Control+Enter");
          await answered(page, "sign in");
        })();
        go.catch((e: unknown) => {
          errors.push(e);
          stop.abort();
        });
      },
    });
    const outside: boolean[] = [];
    const r = await explore({
      test: loadTest(join(CASES, "login.yaml"), { baseURL: site.url, saveStatePath: join(tmp, "state.json") }),
      decider: new AssistedDecider(new AiDecider(new ScriptedModel(decisions)), new HumanDecider(overlay)),
      channel,
      runsDir: join(tmp, "runs"),
      signal: stop.signal,
      beforeAction: async (_a, page) => {
        outside.push(await page.evaluate(() => document.querySelector("explorer-capture") === null));
      },
    });
    if (errors.length) throw errors[0];
    TraceSchema.parse(r.trace);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(turns).toHaveLength(1);
    expect(r.trace.steps[1]!.actions.map((a) => [a.type, a.decidedBy])).toEqual([["fill", undefined], ["fill", undefined], ["click", "human"]]);
    // The AI acted on the page after the overlay was installed, and after a navigation.
    expect(r.trace.steps[2]!.actions[0]).toMatchObject({ type: "assert", kind: "visible" });
    expect(r.trace.steps[2]!.actions[0]!.decidedBy).toBeUndefined();
    expect(outside.length).toBe(r.stats.actions);
    expect(outside.every(Boolean)).toBe(true);
  });
});
