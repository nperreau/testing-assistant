/**
 * The capture channel a person uses: an overlay drawn in the browser page itself (overlay.page.js).
 *
 * Installs the overlay once per page (an init script, so it comes back after every navigation)
 * and a binding the overlay calls back through: "what can be done with this element", "the page
 * changed, mark it again", and the person's answer (with Ctrl+Enter, "and then the step is done":
 * the step's next turn answers "done" by itself once the action was recorded). Between turns the
 * overlay is out of the page, so the explorer's actions, locator checks and screenshots never see it.
 * Its Stop button ends the run through `onStop`, as the app's Stop does.
 */
import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import type { Decision } from "../agent/actions.schema.ts";
import type { CaptureChannel, CaptureTools, HumanTurn } from "./decider.ts";
import { CONTROL_ROLES, GEN_PROP, TAG_PROP, targetForElementSource } from "./tags.ts";

export const BINDING = "__explorerCapture";

const PAGE_SCRIPT = readFileSync(new URL("./overlay.page.js", import.meta.url), "utf8").trim().replace(/;\s*$/, "");

/**
 * The overlay as a script for the page: installs `window.__explorerOverlay` (top frame only, once).
 * `canStop`: the bar has a Stop button (the channel has a run to stop).
 */
export function overlayScript(canStop = false): string {
  const cfg = { binding: BINDING, tagProp: TAG_PROP, genProp: GEN_PROP, controls: CONTROL_ROLES, canStop };
  return `(${PAGE_SCRIPT})(${targetForElementSource}, ${JSON.stringify(cfg)});`;
}

type Message =
  | { type: "choices"; ref: string }
  | { type: "refresh" }
  | { type: "remove"; index: number }
  | { type: "stop" }
  | { type: "answer"; decision: Decision; thenDone?: boolean };

interface Active {
  page: Page;
  turn: HumanTurn;
  tools: CaptureTools;
  resolve: (d: Decision) => void;
}

export interface OverlayChannelOptions {
  /** Called when a turn is shown (the UI says "your turn"; tests drive the page from here). */
  onTurn?: (turn: HumanTurn, page: Page) => void;
  /**
   * The person pressed Stop in the bar: end the run (abort its signal; `ask` then rejects like any
   * stop). Without it the bar has no Stop button.
   */
  onStop?: () => void;
}

export class OverlayChannel implements CaptureChannel {
  private readonly installed = new WeakSet<Page>();
  private active?: Active;
  /** The person asked for the step to be done after their last action: which step, and how much it had recorded then. */
  private finishAfter?: { stepId: string; recorded: number };

  constructor(private readonly opts: OverlayChannelOptions = {}) {}

  finishing(stepId: string): boolean {
    return this.finishAfter?.stepId === stepId;
  }

  async ask(turn: HumanTurn, tools: CaptureTools, signal?: AbortSignal): Promise<Decision> {
    const { page } = tools;
    const finish = this.finishAfter;
    this.finishAfter = undefined;
    // The action went in (it's on the list, nothing went wrong): the step is done, no need to ask.
    // Otherwise the person sees what happened and decides again.
    if (finish && finish.stepId === turn.stepId && !turn.lastError && turn.done.length > finish.recorded) return { action: "done" };
    await this.install(page);
    // The window is likely behind the app the run was started from: it's where the person works now.
    await page.bringToFront().catch(() => {});
    try {
      return await new Promise<Decision>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        this.active = { page, turn, tools, resolve };
        show(page, turn).then(() => this.opts.onTurn?.(turn, page), reject);
      });
    } finally {
      this.active = undefined;
      await hide(page);
    }
  }

  private async install(page: Page) {
    if (this.installed.has(page)) return;
    this.installed.add(page);
    await page.exposeBinding(BINDING, (source, msg: Message) => this.onMessage(source.page, msg));
    const script = overlayScript(!!this.opts.onStop);
    await page.addInitScript(script);
    // The page already open doesn't run init scripts: install it there too.
    await page.evaluate(script);
    // A page loaded during a turn (a redirect, the person used the address bar) shows it again.
    page.on("load", () => void this.reshow(page));
  }

  private async reshow(page: Page) {
    const a = this.active;
    if (!a || a.page !== page) return;
    try {
      await a.tools.refresh();
      if (this.active === a) await show(page, { ...a.turn, url: page.url() });
    } catch {
      // The page went away meanwhile: the next turn starts afresh.
    }
  }

  private async onMessage(page: Page, msg: Message): Promise<unknown> {
    const a = this.active;
    if (!a || a.page !== page) return null;
    switch (msg.type) {
      case "choices":
        return a.tools.choices(msg.ref) ?? null;
      case "refresh":
        await a.tools.refresh();
        return true;
      case "remove": {
        const now = a.tools.remove(msg.index);
        if (!now) return null;
        // A page loaded later in this turn shows the list as it is now.
        a.turn = { ...a.turn, done: now.done, lastRecorded: now.lastRecorded };
        return now;
      }
      case "stop":
        this.opts.onStop?.();
        return true;
      case "answer":
        this.finishAfter = msg.thenDone ? { stepId: a.turn.stepId, recorded: a.turn.done.length } : undefined;
        a.resolve(msg.decision);
        return true;
    }
  }
}

async function show(page: Page, turn: HumanTurn) {
  await page.evaluate((t) => (window as unknown as { __explorerOverlay?: { show(t: unknown): void } }).__explorerOverlay?.show(t), turn);
}

async function hide(page: Page) {
  await page
    .evaluate(() => (window as unknown as { __explorerOverlay?: { hide(): void } }).__explorerOverlay?.hide())
    .catch(() => {});
}
