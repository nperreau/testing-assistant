import { chromium, firefox, webkit, type Browser } from "playwright";
import { downloadName, engineOf, installBrowser, isInstalled, type InstallState } from "./browsers.ts";
import { SetupError } from "./perform.ts";

export interface LaunchOptions {
  /**
   * Which browser: an installed app Playwright can drive ("chrome", "msedge", …) or one of
   * Playwright's own, "firefox" / "webkit". Undefined or "" = Playwright's Chromium.
   */
  channel?: string;
  headed?: boolean;
  onWarning?: (message: string) => void;
  /** Playwright's browsers are installed when missing; this hears how the download goes. */
  onInstall?: (state: InstallState) => void;
}

export interface LaunchedBrowser {
  browser: Browser;
  /** What actually launched, for the trace's meta. */
  description: string;
}

const TYPES = { chromium, firefox, webkit };

export async function launchBrowser(opts: LaunchOptions): Promise<LaunchedBrowser> {
  const headless = !opts.headed;
  const download = downloadName(opts.channel);
  if (download) {
    if (!isInstalled(opts.channel)) {
      try {
        await installBrowser(download, opts.onInstall);
      } catch (e) {
        throw new SetupError(`${(e as Error).message}\nInstall it by hand with: npx playwright install ${download}`);
      }
    }
    try {
      const browser = await TYPES[engineOf(opts.channel)].launch({ headless });
      return { browser, description: `${download} ${browser.version()}` };
    } catch (e) {
      // Installed, but the system won't start it (seen with Playwright's Firefox on Windows 11).
      if (!String(e).includes("spawn UNKNOWN")) throw e;
      throw new SetupError(
        `Playwright's ${download} is installed but this computer won't start it (spawn UNKNOWN). ` +
          `Choose another browser in Settings → Browser, or reinstall it: npx playwright install --force ${download}`,
      );
    }
  }
  const browser = await TYPES[engineOf(opts.channel)].launch({ channel: opts.channel, headless });
  return { browser, description: `${opts.channel} ${browser.version()}` };
}
