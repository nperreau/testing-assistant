import { describe, expect, it } from "vitest";
import { downloadName, engineOf, listBrowsers, readInstallLine, type InstallState } from "../src/browser/browsers.ts";

describe("playwright install output", () => {
  it("follows each download's progress", () => {
    const s: InstallState = { browser: "chromium", status: "running", percent: 0 };
    readInstallLine("Downloading Chrome for Testing 159.0.8154.6 (playwright chromium v1255) from https://cdn.playwright.dev/x.zip", s);
    expect(s).toMatchObject({ title: "Chrome for Testing 159.0.8154.6 (playwright chromium v1255)", percent: 0 });
    readInstallLine("|■■■■■■■■■■■■■■■■■■■■■■■■                                                        |  30% of 172.5 MiB", s);
    expect(s).toMatchObject({ percent: 30, total: "172.5 MiB" });
    readInstallLine("Chrome for Testing 159.0.8154.6 (playwright chromium v1255) downloaded to C:\\x\\chromium-1255", s);
    expect(s.percent).toBe(100);
    // The second download (headless shell) starts over.
    readInstallLine("Downloading Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255) from https://cdn.playwright.dev/y.zip", s);
    expect(s).toMatchObject({ title: "Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255)", percent: 0, total: undefined });
  });

  it("ignores colour codes and other lines", () => {
    const s: InstallState = { browser: "firefox", status: "running", percent: 40, total: "90 MiB" };
    readInstallLine("\x1b[2mFailed to install browsers\x1b[22m", s);
    expect(s).toMatchObject({ percent: 40, total: "90 MiB" });
  });
});

describe("browser list", () => {
  const list = listBrowsers();

  it("always offers Playwright's three browsers", () => {
    const downloads = list.filter((b) => b.downloadable);
    expect(downloads.map((b) => b.id).sort()).toEqual(["", "firefox", "webkit"]);
    expect(downloads.map((b) => b.engine).sort()).toEqual(["chromium", "firefox", "webkit"]);
  });

  it("lists installed apps only, once each, and no helper downloads", () => {
    const apps = list.filter((x) => !x.downloadable);
    for (const b of apps) {
      expect(b.installed).toBe(true);
      expect(b.id).toMatch(/^(chrome|msedge|moz-firefox)(-|$)/);
      expect(b.engine).toBe(b.id.startsWith("moz-") ? "firefox" : "chromium");
    }
    expect(new Set(apps.map((b) => b.label)).size).toBe(apps.length);
    expect(list.some((b) => /ffmpeg|winldd|headless|wsl/.test(b.id))).toBe(false);
  });

  it("maps setting values to engines", () => {
    expect(downloadName("")).toBe("chromium");
    expect(downloadName("firefox")).toBe("firefox");
    expect(downloadName("chrome")).toBeUndefined();
    expect(engineOf("firefox")).toBe("firefox");
    expect(engineOf("webkit")).toBe("webkit");
    expect(engineOf("msedge")).toBe("chromium");
    expect(engineOf("moz-firefox")).toBe("firefox");
  });
});
