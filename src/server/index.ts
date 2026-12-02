/**
 * `explorer ui`: the local web app.
 */
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { startSite, type RunningSite } from "../../bench/site/server.ts";
import { loadConfig } from "../config.ts";
import { startUiServer, type UiServer } from "./http.ts";
import { RunManager } from "./runs.ts";
import { SettingsStore } from "./settings.ts";
import { Workspace } from "./workspace.ts";

export interface UiOptions {
  /** Folder with the test files (default: ./tests). */
  workspace: string;
  port: number;
  /** Also start the fixture site on 127.0.0.1:3000 (for the example tests). */
  fixture: boolean;
  open: boolean;
  dev?: boolean;
  /** Where settings and API keys are stored (default: ./.explorer). */
  settingsDir?: string;
}

export interface RunningUi {
  ui: UiServer;
  site?: RunningSite;
  runs: RunManager;
  close(): Promise<void>;
}

export async function startUi(opts: UiOptions): Promise<RunningUi> {
  const config = loadConfig();
  const ws = new Workspace(resolve(opts.workspace));
  const settings = new SettingsStore(resolve(opts.settingsDir ?? ".explorer"));
  const runs = new RunManager(ws, settings, { config });
  const site = opts.fixture ? await startSite(3000).catch(() => undefined) : undefined;
  const ui = await startUiServer({ ws, settings, runs, port: opts.port, dev: opts.dev });
  if (opts.open) openBrowser(ui.url);
  return {
    ui,
    site,
    runs,
    close: async () => {
      await ui.close();
      await site?.close();
    },
  };
}

function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  spawn(cmd, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

export const DEFAULT_WORKSPACE = join("tests");
