/**
 * Which browsers can run explorations, and installing Playwright's own ones.
 *
 * The list comes from Playwright's browser registry (an internal module of the pinned
 * playwright-core version; if it ever moves, a fixed list is used instead). Two kinds:
 *   - Playwright's downloads (Chromium, Firefox, WebKit): always listed, installable from here.
 *   - Installed browser apps Playwright can drive (Chrome, Edge, Firefox and their beta/dev
 *     builds): listed only when found on this computer.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium, firefox, webkit } from "playwright";

export type Engine = "chromium" | "firefox" | "webkit";

export interface BrowserOption {
  /** The value saved in settings and given as --channel. "" = Playwright's Chromium. */
  id: string;
  label: string;
  engine: Engine;
  /** Playwright downloads it (otherwise it's a browser app installed on the computer). */
  downloadable: boolean;
  installed: boolean;
  version?: string;
}

interface RegistryExecutable {
  name: string;
  browserName?: string;
  installType: string;
  directory?: string;
  browserVersion?: string;
  title?: string;
  executablePath(): string | undefined;
}

interface Registry {
  executables(): RegistryExecutable[];
  marker(dir: string): string;
}

// Resolved from playwright's own location: playwright-core is its dependency, not ours.
const fromPlaywright = createRequire(createRequire(import.meta.url).resolve("playwright/package.json"));

let cached: Registry | null | undefined;
function registry(): Registry | null {
  if (cached !== undefined) return cached;
  try {
    const r = fromPlaywright("playwright-core/lib/coreBundle").registry;
    const reg = r.registry;
    if (typeof reg?.executables !== "function" || typeof r.browserDirectoryToMarkerFilePath !== "function") throw new Error("unexpected shape");
    cached = { executables: () => reg.executables(), marker: r.browserDirectoryToMarkerFilePath };
  } catch {
    cached = null;
  }
  return cached;
}

/** Playwright's downloadable browsers, by install name. */
const DOWNLOADS: Record<string, { id: string; engine: Engine; fallbackTitle: string }> = {
  chromium: { id: "", engine: "chromium", fallbackTitle: "Chromium" },
  firefox: { id: "firefox", engine: "firefox", fallbackTitle: "Firefox" },
  webkit: { id: "webkit", engine: "webkit", fallbackTitle: "WebKit" },
};

/** Installed apps by channel prefix. Mozilla's Firefox is driven over WebDriver BiDi. */
const APPS: Record<string, string> = { chrome: "Google Chrome", msedge: "Microsoft Edge", "moz-firefox": "Mozilla Firefox" };

/** The install name ("chromium", "firefox", "webkit") for a setting value, if Playwright downloads it. */
export function downloadName(id: string | undefined): string | undefined {
  if (!id || id === "chromium") return "chromium";
  return id === "firefox" || id === "webkit" ? id : undefined;
}

export function engineOf(id: string | undefined): Engine {
  const dl = downloadName(id);
  if (dl) return DOWNLOADS[dl]!.engine;
  const exe = registry()?.executables().find((e) => e.name === id);
  return exe?.browserName === "firefox" || exe?.browserName === "webkit" ? exe.browserName : "chromium";
}

function appLabel(name: string): string | undefined {
  const base = Object.keys(APPS).find((b) => name === b || name.startsWith(`${b}-`));
  if (!base) return undefined;
  const rest = name.slice(base.length + 1).split("-").filter(Boolean);
  return [APPS[base], ...rest.map((r) => r[0]!.toUpperCase() + r.slice(1))].join(" ");
}

function pathOf(e: RegistryExecutable): string | undefined {
  try {
    const p = e.executablePath();
    return p && existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

export function listBrowsers(): BrowserOption[] {
  const reg = registry();
  if (!reg) {
    // Unknown install state: assume present; a launch says otherwise.
    return [
      { id: "chrome", label: "Google Chrome", engine: "chromium", downloadable: false, installed: true },
      { id: "msedge", label: "Microsoft Edge", engine: "chromium", downloadable: false, installed: true },
      ...Object.values(DOWNLOADS).map((d) => ({ id: d.id, label: `Playwright's ${d.fallbackTitle}`, engine: d.engine, downloadable: true, installed: true })),
    ];
  }
  const exes = reg.executables();
  const downloaded = (name: string) => {
    const e = exes.find((x) => x.name === name);
    return !!e?.directory && existsSync(reg.marker(e.directory));
  };
  const apps: BrowserOption[] = [];
  const seen = new Set<string>();
  const downloads: BrowserOption[] = [];
  for (const e of exes) {
    const dl = DOWNLOADS[e.name];
    if (dl && e.installType === "download-by-default") {
      downloads.push({
        id: dl.id,
        label: `Playwright's ${e.title ?? dl.fallbackTitle}`,
        engine: dl.engine,
        downloadable: true,
        // Headless Chromium runs on a separate "headless shell" build; `install chromium` fetches both.
        installed: downloaded(e.name) && (e.name !== "chromium" || downloaded("chromium-headless-shell")),
        version: e.browserVersion,
      });
      continue;
    }
    const label = appLabel(e.name);
    const path = label ? pathOf(e) : undefined;
    // Firefox's beta/nightly lookups fall back to the regular Firefox: list each program once.
    if (!label || !path || seen.has(path.toLowerCase())) continue;
    seen.add(path.toLowerCase());
    const engine: Engine = e.browserName === "firefox" ? "firefox" : "chromium";
    apps.push({ id: e.name, label, engine, downloadable: false, installed: true });
  }
  return [...apps, ...downloads];
}

export function isInstalled(id: string | undefined): boolean {
  const want = id === "chromium" ? "" : (id ?? "");
  return listBrowsers().find((b) => b.id === want)?.installed ?? false;
}

// ---------- installing ----------

export interface InstallState {
  /** Install name: "chromium", "firefox" or "webkit". */
  browser: string;
  status: "running" | "done" | "failed";
  /** What is downloading now, e.g. "Firefox 159.0 (playwright firefox v1572)". */
  title?: string;
  percent: number;
  /** Size of the current download, e.g. "93.3 MiB". */
  total?: string;
  error?: string;
}

/**
 * Reads one line of `playwright install` output (piped, so its plain progress format:
 * a "Downloading …" line, then "|■■■ | 40% of 93.3 MiB" every 10%, then "… downloaded to …").
 */
export function readInstallLine(line: string, s: InstallState): void {
  const text = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
  const dl = /^Downloading (.+?)(?: from https?:\/\/\S+)?$/.exec(text);
  if (dl) {
    s.title = dl[1];
    s.percent = 0;
    s.total = undefined;
    return;
  }
  const pr = /(\d+)% of (.+)$/.exec(text);
  if (pr) {
    s.percent = Math.min(100, Number(pr[1]));
    s.total = pr[2]!.trim();
    return;
  }
  if (/ downloaded to /.test(text)) s.percent = 100;
}

let current: { state: InstallState; child: ChildProcess; done: Promise<void>; listeners: Set<(s: InstallState) => void> } | undefined;
let last: InstallState | undefined;

/** The running install, or the last one to finish. */
export function installState(): InstallState | undefined {
  return current?.state ?? last;
}

export class InstallError extends Error {}

/**
 * Installs one of Playwright's browsers with `playwright install`. One install at a time: asking
 * for the one already running joins it; asking for another waits for it first.
 */
export async function installBrowser(name: string, onProgress?: (s: InstallState) => void): Promise<void> {
  if (!DOWNLOADS[name]) throw new InstallError(`Playwright doesn't download "${name}"; it can install ${Object.keys(DOWNLOADS).join(", ")}`);
  while (current && current.state.browser !== name) await current.done.catch(() => {});
  if (current) {
    if (onProgress) current.listeners.add(onProgress);
    try {
      return await current.done;
    } finally {
      if (onProgress) current?.listeners.delete(onProgress);
    }
  }

  const cli = join(dirname(fromPlaywright.resolve("playwright-core/package.json")), "cli.js");
  // --no-remove: leave browsers other Playwright versions on this computer use.
  const child = spawn(process.execPath, [cli, "install", "--no-remove", name], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const state: InstallState = { browser: name, status: "running", percent: 0 };
  const listeners = new Set<(s: InstallState) => void>(onProgress ? [onProgress] : []);
  const tail: string[] = [];
  const notify = () => {
    for (const l of listeners) l({ ...state });
  };
  const read = (stream: NodeJS.ReadableStream) => {
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        tail.push(line.trim());
        if (tail.length > 15) tail.shift();
        const before = `${state.title}|${state.percent}`;
        readInstallLine(line, state);
        if (`${state.title}|${state.percent}` !== before) notify();
      }
    });
  };
  read(child.stdout!);
  read(child.stderr!);

  const exited = new Promise<void>((ok, fail) => {
    child.on("error", (e) => fail(new InstallError(`couldn't start the Playwright installer: ${e.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) return ok();
      const why = signal || code === null ? "it was stopped" : tail.slice(-6).join("\n") || `exit code ${code}`;
      fail(new InstallError(`installing Playwright's ${DOWNLOADS[name]!.fallbackTitle} failed: ${why}`));
    });
  });
  // Installed is not enough: some builds won't start on some systems (Firefox on Windows 11 here).
  const done = exited.then(() => checkStarts(name));
  current = { state, child, done, listeners };
  notify();
  try {
    await done;
    state.status = "done";
    state.percent = 100;
  } catch (e) {
    state.status = "failed";
    state.error = (e as Error).message;
    throw e;
  } finally {
    notify();
    last = { ...state };
    current = undefined;
  }
}

async function checkStarts(name: string): Promise<void> {
  const type = { chromium, firefox, webkit }[DOWNLOADS[name]!.engine];
  try {
    const browser = await type.launch({ headless: true, timeout: 30_000 });
    await browser.close();
  } catch (e) {
    const why = String((e as Error).message ?? e).split(/\r?\n/)[0];
    throw new InstallError(`Playwright's ${DOWNLOADS[name]!.fallbackTitle} is installed, but this computer won't start it (${why}). Choose another browser.`);
  }
}

/** Stops the running install, if any. */
export function cancelInstall(): boolean {
  if (!current) return false;
  const pid = current.child.pid;
  // The installer downloads in a child process of its own: stop the whole tree.
  if (process.platform === "win32" && pid) spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else current.child.kill();
  return true;
}
