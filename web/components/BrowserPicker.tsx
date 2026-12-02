import { useEffect, useRef, useState } from "react";
import { api, type BrowserOption, type InstallState } from "../api.ts";

interface Props {
  value: string;
  onChange(id: string): void;
  onError(e: unknown): void;
}

const installName = (id: string) => id || "chromium";
/** "Firefox 159.0 (playwright firefox v1572)" → "Firefox 159.0" */
const shortTitle = (t?: string) => t?.replace(/\s*\(playwright [^)]*\)$/, "");

/**
 * The browser runs explore with: installed apps Playwright can drive, and Playwright's own
 * browsers, which are downloaded (with progress) when chosen.
 */
export function BrowserPicker({ value, onChange, onError }: Props) {
  const [browsers, setBrowsers] = useState<BrowserOption[] | null>(null);
  const [install, setInstall] = useState<InstallState | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const refresh = async () => {
    window.clearTimeout(timer.current);
    try {
      const r = await api.browsers();
      setBrowsers(r.browsers);
      setInstall(r.install);
      if (r.install?.status === "running") timer.current = window.setTimeout(() => void refresh(), 500);
    } catch (e) {
      onError(e);
    }
  };

  useEffect(() => {
    void refresh();
    return () => window.clearTimeout(timer.current);
  }, []);

  const startInstall = async (id: string) => {
    try {
      const r = await api.installBrowser(installName(id));
      setInstall(r.install);
      timer.current = window.setTimeout(() => void refresh(), 300);
    } catch (e) {
      onError(e);
    }
  };

  const choose = (id: string) => {
    onChange(id);
    const b = browsers?.find((x) => x.id === id);
    if (b?.downloadable && !b.installed && install?.status !== "running") void startInstall(id);
  };

  const selected = browsers?.find((b) => b.id === value);
  const running = install?.status === "running" ? install : null;
  const lastForThis = install && install.browser === installName(value) ? install : null;
  const apps = browsers?.filter((b) => !b.downloadable) ?? [];
  const downloads = browsers?.filter((b) => b.downloadable) ?? [];
  const optionText = (b: BrowserOption) =>
    `${b.label}${b.version ? ` ${b.version}` : ""}${b.downloadable && !b.installed ? " (not installed yet)" : ""}`;

  return (
    <div className="browser-picker">
      <label className="field">
        <span>Browser to explore with</span>
        <select value={value} onChange={(e) => choose(e.target.value)} disabled={!browsers}>
          {!selected && <option value={value}>{browsers ? `${value || "Playwright's Chromium"} (not found on this computer)` : "Loading browsers…"}</option>}
          {apps.length > 0 && (
            <optgroup label="Installed on this computer">
              {apps.map((b) => (
                <option key={b.id} value={b.id}>
                  {optionText(b)}
                </option>
              ))}
            </optgroup>
          )}
          {downloads.length > 0 && (
            <optgroup label="Playwright's browsers (downloaded when chosen)">
              {downloads.map((b) => (
                <option key={b.id} value={b.id}>
                  {optionText(b)}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>

      {running ? (
        <div className="install" role="status" aria-live="polite">
          <div className="install-head">
            <span>
              {running.percent >= 100 ? "Unpacking" : "Downloading"} {shortTitle(running.title) ?? `Playwright's ${running.browser}`}…{" "}
              {running.percent < 100 && <>{running.percent}%{running.total ? ` of ${running.total}` : ""}</>}
            </span>
            <button className="link small" onClick={() => void api.cancelInstall().then(refresh, onError)}>
              Cancel
            </button>
          </div>
          <div className="progress" aria-hidden>
            <div style={{ width: `${Math.max(2, running.percent)}%` }} />
          </div>
        </div>
      ) : lastForThis?.status === "failed" && selected?.installed ? (
        <p className="provider-check bad">{lastForThis.error}</p>
      ) : selected?.downloadable && !selected.installed ? (
        <div className="install">
          {lastForThis?.status === "failed" && <p className="provider-check bad">{lastForThis.error}</p>}
          <div className="install-head">
            <span className="muted">Not installed yet.</span>
            <button className="btn ghost small" onClick={() => void startInstall(value)}>
              Install
            </button>
          </div>
        </div>
      ) : lastForThis?.status === "done" && selected?.installed ? (
        <p className="provider-check ok">✓ Installed{selected.version ? ` (${selected.version})` : ""}.</p>
      ) : null}
    </div>
  );
}
