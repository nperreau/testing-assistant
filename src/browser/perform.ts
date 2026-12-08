/**
 * Executes one trace action and verifies its direct result.
 * Shared by the explorer and by replay, so both mean exactly the same thing by each action.
 */
import type { BrowserContext, Locator as PWLocator, Page } from "playwright";
import { expect } from "@playwright/test";
import { toPlaywright } from "../trace/locator.ts";
import { BlockedError, gotoProblem, type NavigationPolicy } from "./guard.ts";
import type { Target, TraceAction } from "../trace/trace.schema.ts";
import { substitute, substituteDeep, type SetupRequest } from "../testfile.ts";

export interface ExecContext {
  page: Page;
  baseURL: string;
  values: Record<string, string>;
  /** Timeout for assertions, ms. */
  assertTimeout: number;
  /** Timeout for a goto to get the page (its HTML, not every image or script), ms. Default 30000; 0 = none. */
  navigationTimeout?: number;
  /** Timeout for the action itself (click, fill, select, check, press), ms. Default: the context's; 0 = none. */
  actionTimeout?: number;
  /** Where the pages may go: a goto elsewhere is refused before anything is sent. */
  policy?: NavigationPolicy;
}

export const DEFAULT_NAVIGATION_TIMEOUT = 30_000;

export class VerifyError extends Error {}
export class SetupError extends Error {}
/** A goto that took too long. The site may just be slow (cold start, sign-in), so trying again is fine. */
export class LoadTimeoutError extends Error {}

function isTimeout(e: unknown): boolean {
  return e instanceof Error && e.name === "TimeoutError";
}

/** The site itself can't be reached: an environment problem, not something the model can fix. */
export function isSiteUnreachable(e: unknown): boolean {
  return e instanceof Error && /net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|UNSAFE_PORT|INTERNET_DISCONNECTED)/.test(e.message);
}

/** Runs the test's setup requests with the context's cookies (so they act as the logged-in user). */
export async function runSetup(context: BrowserContext, setup: SetupRequest[], baseURL: string, values: Record<string, string>) {
  for (const r of setup) {
    const url = resolveUrl(substitute(r.url, values), baseURL);
    const res = await context.request.fetch(url, {
      method: r.method,
      data: r.body === undefined ? undefined : substituteDeep(r.body, values),
      form: r.form === undefined ? undefined : substituteDeep(r.form, values),
      maxRedirects: 0,
    });
    if (res.status() >= 400) throw new SetupError(`setup request ${r.method} ${r.url} returned HTTP ${res.status()}`);
  }
}

/**
 * Opens the test's start page, before the first step. One that can't be opened fails the setup:
 * it is no step's fault. Waits for the page with the usual limit, even when a person records.
 */
export async function openStartPage(ctx: ExecContext, startURL: string, navigationTimeout?: number) {
  try {
    await execute({ ...ctx, navigationTimeout }, { id: "start", type: "goto", url: startURL });
  } catch (e) {
    if (e instanceof SetupError) throw e;
    throw new SetupError(`the start page ${startURL} didn't open: ${shortError(e)}`);
  }
}

export function resolveUrl(url: string, baseURL: string): string {
  return new URL(url, baseURL.endsWith("/") ? baseURL : `${baseURL}/`).href;
}

/**
 * Absolute expected URL: exact match (ignoring a trailing slash).
 * Relative expected URL: same path; query compared only if the expected URL has one.
 */
export function urlMatches(actual: string, expected: string, baseURL: string): boolean {
  const a = new URL(actual);
  const e = new URL(expected, baseURL);
  const norm = (p: string) => (p.length > 1 ? p.replace(/\/$/, "") : p);
  if (/^[a-z]+:\/\//i.test(expected)) return a.origin === e.origin && norm(a.pathname) === norm(e.pathname) && a.search === e.search;
  if (norm(a.pathname) !== norm(e.pathname)) return false;
  return !expected.includes("?") || a.search === e.search;
}

/** The live element a target points to, with the values filled in: what execute() acts on. */
export function live(ctx: ExecContext, target: Target): PWLocator {
  return toPlaywright(ctx.page, substituteDeep(target.locator, ctx.values));
}

export async function execute(ctx: ExecContext, action: TraceAction): Promise<void> {
  const { page } = ctx;
  const sub = (s: string) => substitute(s, ctx.values);

  switch (action.type) {
    case "goto": {
      const url = resolveUrl(sub(action.url), ctx.baseURL);
      const problem = gotoProblem(url, ctx.policy);
      if (problem) throw new BlockedError(problem);
      const timeout = ctx.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT;
      // Only wait for the HTML: settle() then waits for the rest ("load") without failing the action
      // when a slow image or script never finishes.
      await page.goto(url, { waitUntil: "domcontentloaded", timeout }).catch((e: unknown) => {
        if (isSiteUnreachable(e)) throw new SetupError(`can't reach ${url}: ${shortError(e, 1)}. Is the site running?`);
        if (!isTimeout(e)) throw e;
        // Already on the page, still loading: settle() waits for the rest.
        if (page.url() !== "about:blank" && urlMatches(page.url(), url, ctx.baseURL)) return;
        throw new LoadTimeoutError(
          `the page ${action.url} didn't load within ${timeout / 1000}s; the site may just be slow, so the same goto can be tried again`,
        );
      });
      return;
    }

    case "click":
      await live(ctx, action.target).click({ timeout: ctx.actionTimeout });
      return;

    case "fill": {
      const loc = live(ctx, action.target);
      const value = sub(action.value);
      await loc.fill(value, { timeout: ctx.actionTimeout });
      const actual = await loc.inputValue();
      if (actual !== value) throw new VerifyError(`after filling, the field contains "${actual}" instead of the value`);
      return;
    }

    case "select": {
      const loc = live(ctx, action.target);
      const option = sub(action.option);
      const isSelect = await loc.evaluate((el) => el.tagName === "SELECT", undefined, { timeout: ctx.actionTimeout });
      if (!isSelect) {
        throw new VerifyError("this element is not a native <select>: click it to open the list, then click the option");
      }
      const chosen = await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
      if (chosen.length === 0) throw new VerifyError(`no option "${option}"`);
      return;
    }

    case "check": {
      const loc = live(ctx, action.target);
      await loc.setChecked(action.checked, { timeout: ctx.actionTimeout });
      if ((await loc.isChecked()) !== action.checked) {
        throw new VerifyError(`element is still ${action.checked ? "unchecked" : "checked"}`);
      }
      return;
    }

    case "press":
      if (action.target) await live(ctx, action.target).press(action.key, { timeout: ctx.actionTimeout });
      else await page.keyboard.press(action.key);
      return;

    case "assert": {
      const timeout = ctx.assertTimeout;
      const expected = action.expected === undefined ? undefined : sub(action.expected);
      switch (action.kind) {
        case "url":
          if (expected === undefined) throw new VerifyError("url assertion needs an expected URL");
          await expect(page).toHaveURL((u) => urlMatches(u.href, expected, ctx.baseURL), { timeout });
          return;
        case "visible": {
          if (!action.target) throw new VerifyError("visible assertion needs an element or a text");
          const loc = live(ctx, action.target);
          await expect(loc).toBeVisible({ timeout });
          if (expected !== undefined) await expect(loc).toContainText(expected, { timeout, ignoreCase: true });
          return;
        }
        case "hidden":
          if (!action.target) throw new VerifyError("hidden assertion needs an element or a text");
          await expect(live(ctx, action.target)).toBeHidden({ timeout });
          return;
        case "text":
          if (!action.target || expected === undefined) throw new VerifyError("text assertion needs an element and the expected text");
          await expect(live(ctx, action.target)).toContainText(expected, { timeout, ignoreCase: true });
          return;
        case "value":
          if (!action.target || expected === undefined) throw new VerifyError("value assertion needs an element and the expected value");
          await expect(live(ctx, action.target)).toHaveValue(expected, { timeout });
          return;
      }
    }
  }
}

/** First lines of an error, without Playwright's call log. Callers still redact it. */
export function shortError(e: unknown, maxLines = 4): string {
  const msg = e instanceof Error ? e.message : String(e);
  const lines = msg
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");
  const cut = lines.findIndex((l) => /^\s*(Call log|=+ logs =+)/i.test(l));
  return (cut >= 0 ? lines.slice(0, cut) : lines).slice(0, maxLines).join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}
