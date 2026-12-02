/**
 * Waiting for the page to become quiet after an action, and describing what changed.
 */
import type { Page } from "playwright";
import type { Observed } from "../trace/trace.schema.ts";
import type { Redactor } from "../redact.ts";
import { describe, parseAriaSnapshot, walk } from "./snapshot.ts";

export interface SettleOptions {
  quietMs: number;
  maxMs: number;
}

export const DEFAULT_SETTLE: SettleOptions = { quietMs: 300, maxMs: 5000 };

/** Tracks whether the main frame navigated since `start()`. */
export function navigationWatcher(page: Page) {
  let navigated = false;
  const onNav = (frame: unknown) => {
    if (frame === page.mainFrame()) navigated = true;
  };
  page.on("framenavigated", onNav);
  return {
    get navigated() {
      return navigated;
    },
    stop: () => page.off("framenavigated", onNav),
  };
}

/**
 * Resolves once the DOM has had no mutations for `quietMs` (or after `maxMs`).
 * Kept as a string: tsx/esbuild would inject a `__name` helper into named inner functions,
 * which doesn't exist inside the page.
 */
const DOM_QUIET_SCRIPT = `({ quietMs, maxMs }) => new Promise((resolve) => {
  let timer, cap, observer;
  const finish = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(); };
  observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(finish, quietMs); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  timer = setTimeout(finish, quietMs);
  cap = setTimeout(finish, maxMs);
})`;

async function domQuiet(page: Page, opts: SettleOptions) {
  await page.evaluate(`(${DOM_QUIET_SCRIPT})(${JSON.stringify(opts)})`);
}

export async function settle(page: Page, opts: SettleOptions = DEFAULT_SETTLE) {
  // Give a click time to start a navigation, then wait for it.
  await page.waitForTimeout(100);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // A page whose "load" never comes (a slow image, a long poll) is still usable: stop waiting
      // for it instead of failing the action.
      await page.waitForLoadState("load", { timeout: opts.maxMs * 3 }).catch((e: unknown) => {
        if (!(e instanceof Error && e.name === "TimeoutError")) throw e;
      });
      await domQuiet(page, opts);
      return;
    } catch (e) {
      // "Execution context was destroyed": a navigation happened mid-wait. Wait again.
      if (!String(e).includes("context was destroyed") && !String(e).includes("navigat")) throw e;
    }
  }
}

// ---------- observing ----------

const NOTABLE = new Set(["heading", "dialog", "alertdialog", "alert", "status"]);

export interface Observation {
  url: string;
  notable: Set<string>;
}

export async function observe(page: Page): Promise<Observation> {
  const yaml = await page.ariaSnapshot({ timeout: 5000 }).catch(() => "");
  const notable = new Set<string>();
  for (const n of walk(parseAriaSnapshot(yaml))) if (NOTABLE.has(n.role)) notable.add(describe(n));
  return { url: page.url(), notable };
}

const MAX_DIFF = 10;

export function diff(before: Observation, after: Observation, redactor: Redactor): Observed {
  const out: Observed = { url: redactor.redact(after.url) };
  if (before.url !== after.url) out.urlChanged = redactor.redact(after.url);
  const appeared = [...after.notable].filter((x) => !before.notable.has(x)).slice(0, MAX_DIFF);
  const disappeared = [...before.notable].filter((x) => !after.notable.has(x)).slice(0, MAX_DIFF);
  if (appeared.length) out.appeared = appeared.map((x) => redactor.redact(x));
  if (disappeared.length) out.disappeared = disappeared.map((x) => redactor.redact(x));
  return out;
}

export function hasEffect(o: Observed): boolean {
  return Boolean(o.urlChanged || o.appeared?.length || o.disappeared?.length);
}
