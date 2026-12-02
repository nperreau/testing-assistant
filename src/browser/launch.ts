import { chromium, type Browser } from "playwright";

export interface LaunchOptions {
  /** Playwright channel, e.g. "chrome" or "msedge". Undefined = Playwright's bundled Chromium. */
  channel?: string;
  headed?: boolean;
  /** Called when the bundled browser is missing and system Chrome is used instead. */
  onWarning?: (message: string) => void;
}

export interface LaunchedBrowser {
  browser: Browser;
  /** What actually launched, for the trace's meta. */
  description: string;
}

export async function launchBrowser(opts: LaunchOptions): Promise<LaunchedBrowser> {
  const headless = !opts.headed;
  if (opts.channel) {
    const browser = await chromium.launch({ channel: opts.channel, headless });
    return { browser, description: `${opts.channel} ${browser.version()}` };
  }
  try {
    const browser = await chromium.launch({ headless });
    return { browser, description: `chromium ${browser.version()}` };
  } catch (e) {
    if (!String(e).includes("Executable doesn't exist")) throw e;
    opts.onWarning?.(
      "Playwright's bundled Chromium is not installed; using system Chrome (channel \"chrome\"). " +
        "Run `npx playwright install chromium` or set the channel explicitly to silence this.",
    );
    const browser = await chromium.launch({ channel: "chrome", headless });
    return { browser, description: `chrome ${browser.version()} (fallback)` };
  }
}
