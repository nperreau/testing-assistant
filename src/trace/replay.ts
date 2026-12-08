/**
 * Runs a trace with plain Playwright, no LLM. Validates every exploration, and is the reference
 * for what a compiled script must do.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Browser } from "playwright";
import { blockedMessage, guardContext, navigationPolicy, pageBlocked } from "../browser/guard.ts";
import { execute, openStartPage, runSetup, shortError, type ExecContext } from "../browser/perform.ts";
import { navigationWatcher, settle, DEFAULT_SETTLE, type SettleOptions } from "../browser/settle.ts";
import type { Redactor } from "../redact.ts";
import { httpCredentials } from "../testfile.ts";
import type { Trace } from "./trace.schema.ts";

export interface ReplayOptions {
  browser: Browser;
  values: Record<string, string>;
  redactor: Redactor;
  baseURL?: string;
  useStatePath?: string;
  /** Saved only if the replay passes. */
  saveStatePath?: string;
  actionTimeout?: number;
  assertTimeout?: number;
  navigationTimeout?: number;
  settle?: SettleOptions;
  onAction?: (actionId: string) => void;
}

export interface ReplayResult {
  passed: boolean;
  failedAction?: string;
  error?: string;
}

export async function replay(trace: Trace, opts: ReplayOptions): Promise<ReplayResult> {
  const baseURL = opts.baseURL ?? trace.baseURL;
  const context = await opts.browser.newContext({
    storageState: opts.useStatePath,
    httpCredentials: httpCredentials(trace.preconditions.httpAuth, opts.values, baseURL),
  });
  context.setDefaultTimeout(opts.actionTimeout ?? 5000);
  // The same limits as while exploring: a site that changed must not take the replay elsewhere.
  const limits = trace.preconditions.navigation;
  const policy = navigationPolicy(baseURL, limits?.allowedDomains, limits?.blockHttp);
  const guard = await guardContext(context, policy);
  const page = await context.newPage();
  const ctx: ExecContext = { page, baseURL, values: opts.values, assertTimeout: opts.assertTimeout ?? 5000, navigationTimeout: opts.navigationTimeout, policy };

  let current = "setup";
  try {
    await runSetup(context, trace.preconditions.setup, baseURL, opts.values);
    const startURL = trace.preconditions.startURL;
    if (startURL) {
      current = "start page";
      const nav = navigationWatcher(page);
      try {
        await openStartPage(ctx, startURL, opts.navigationTimeout);
        await settle(page, opts.settle ?? DEFAULT_SETTLE);
      } finally {
        nav.stop();
      }
      await guard.idle();
      const stopped = pageBlocked(guard.take());
      if (stopped) throw new Error(blockedMessage(stopped, policy));
    }
    for (const step of trace.steps) {
      if (step.status === "not-run") continue;
      for (const action of step.actions) {
        current = action.id;
        const nav = navigationWatcher(page);
        try {
          await execute(ctx, action);
          await settle(page, opts.settle ?? DEFAULT_SETTLE);
        } finally {
          nav.stop();
        }
        await guard.idle();
        const stopped = pageBlocked(guard.take());
        if (stopped) throw new Error(blockedMessage(stopped, policy));
        opts.onAction?.(action.id);
      }
    }
    if (opts.saveStatePath) {
      mkdirSync(dirname(opts.saveStatePath), { recursive: true });
      await context.storageState({ path: opts.saveStatePath });
    }
    return { passed: true };
  } catch (e) {
    return { passed: false, failedAction: current, error: opts.redactor.redact(shortError(e)) };
  } finally {
    await context.close();
  }
}
