import { chromium, firefox, webkit, type Browser, type BrowserType } from "playwright";
import { SetupError } from "./perform.ts";

export interface LaunchOptions {
  /**
   * Which browser: a Chromium channel ("chrome", "msedge"), or Playwright's own "firefox" or
   * "webkit". Undefined = Playwright's bundled Chromium.
   */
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

/** Browsers Playwright ships itself rather than using an installed channel. */
const ENGINES: Record<string, { type: BrowserType; label: string }> = {
  firefox: { type: firefox, label: "Firefox" },
  webkit: { type: webkit, label: "WebKit" },
};

const missing = (e: unknown) => String(e).includes("Executable doesn't exist");

export async function launchBrowser(opts: LaunchOptions): Promise<LaunchedBrowser> {
  const headless = !opts.headed;
  const engine = opts.channel ? ENGINES[opts.channel] : undefined;
  if (engine) {
    try {
      const browser = await engine.type.launch({ headless });
      return { browser, description: `${opts.channel} ${browser.version()}` };
    } catch (e) {
      if (!missing(e)) throw e;
      throw new SetupError(`Playwright's ${engine.label} is not installed: run \`npx playwright install ${opts.channel}\`, then start the run again.`);
    }
  }
  if (opts.channel) {
    const browser = await chromium.launch({ channel: opts.channel, headless });
    return { browser, description: `${opts.channel} ${browser.version()}` };
  }
  try {
    const browser = await chromium.launch({ headless });
    return { browser, description: `chromium ${browser.version()}` };
  } catch (e) {
    if (!missing(e)) throw e;
    opts.onWarning?.(
      "Playwright's bundled Chromium is not installed; using system Chrome (channel \"chrome\"). " +
        "Run `npx playwright install chromium` or set the channel explicitly to silence this.",
    );
    const browser = await chromium.launch({ channel: "chrome", headless });
    return { browser, description: `chrome ${browser.version()} (fallback)` };
  }
}
