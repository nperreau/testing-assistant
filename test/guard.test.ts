/**
 * Where the browser may go: the test's own sites only, and no plain http. Checked with the real
 * browser against two local servers that stand for "the site" (127.0.0.1) and "somewhere else"
 * (localhost: another host name, so another site as far as the rules go).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { gotoProblem, hostAllowed, isLoopback, navigationPolicy, violation } from "../src/browser/guard.ts";
import { launchBrowser } from "../src/browser/launch.ts";
import { loadConfig } from "../src/config.ts";
import { ScriptedModel } from "../src/llm/backends/scripted.ts";
import { Redactor } from "../src/redact.ts";
import { AllowedDomainSchema, loadTest, TestFileSchema } from "../src/testfile.ts";
import { replay } from "../src/trace/replay.ts";

describe("the rules", () => {
  const policy = navigationPolicy("https://app.example.com/start", ["Login.Example.com", "*.partner.org"]);

  test("the site's own host and the listed ones are allowed, nothing else", () => {
    expect(policy.hosts).toEqual(["app.example.com", "login.example.com", "*.partner.org"]);
    expect(hostAllowed(policy, "app.example.com")).toBe(true);
    expect(hostAllowed(policy, "LOGIN.example.com")).toBe(true);
    expect(hostAllowed(policy, "a.b.partner.org")).toBe(true);
    // A wildcard is for subdomains; a look-alike ending is not one.
    expect(hostAllowed(policy, "partner.org")).toBe(false);
    expect(hostAllowed(policy, "evilpartner.org")).toBe(false);
    expect(hostAllowed(policy, "example.com")).toBe(false);
    expect(hostAllowed(policy, "app.example.com.evil.net")).toBe(false);
  });

  test("a page may not leave; what a page loads may come from anywhere, but not over plain http", () => {
    const u = (s: string) => new URL(s);
    expect(violation(policy, u("https://evil.net/x"), true)).toBe("domain");
    expect(violation(policy, u("https://cdn.evil.net/font.woff"), false)).toBeUndefined();
    expect(violation(policy, u("http://app.example.com/"), true)).toBe("http");
    expect(violation(policy, u("http://cdn.net/a.js"), false)).toBe("http");
    expect(violation({ ...policy, blockHttp: false }, u("http://app.example.com/"), true)).toBeUndefined();
    // This computer is not a network.
    for (const h of ["localhost", "app.localhost", "127.0.0.1", "127.8.9.1", "[::1]"]) expect(isLoopback(h)).toBe(true);
    for (const h of ["localhost.evil.net", "128.0.0.1", "10.0.0.1"]) expect(isLoopback(h)).toBe(false);
    expect(violation(navigationPolicy("http://localhost:3000"), u("http://localhost:3000/login"), true)).toBeUndefined();
  });

  test("a goto only opens web pages", () => {
    expect(gotoProblem("file:///C:/Users/me/secrets.txt", policy)).toMatch(/can't open a file: address/);
    expect(gotoProblem("javascript:alert(1)")).toMatch(/can't open a javascript: address/);
    expect(gotoProblem("https://evil.net/?x=1", policy)).toMatch(/evil\.net was not opened: this test may only go to app\.example\.com, login\.example\.com, \*\.partner\.org/);
    expect(gotoProblem("https://app.example.com/login", policy)).toBeUndefined();
  });
});

describe("the test file", () => {
  const file = (extra: object) => TestFileSchema.parse({ name: "T", baseURL: "https://app.example.com", steps: ["Go to /"], ...extra });

  test("blocking plain http is on unless turned off; no extra host unless listed", () => {
    expect(file({}).settings.blockHttp).toBe(true);
    expect(file({}).allowedDomains).toEqual([]);
    expect(file({ settings: { blockHttp: false } }).settings.blockHttp).toBe(false);
  });

  test("a pasted address is cut down to its host; anything else that isn't a host is refused", () => {
    expect(AllowedDomainSchema.parse(" https://Login.Example.com/start?x=1 ")).toBe("login.example.com");
    expect(AllowedDomainSchema.parse("*.example.org")).toBe("*.example.org");
    expect(AllowedDomainSchema.parse("intranet")).toBe("intranet");
    for (const bad of ["*", "a b", "exa*mple.com", "example.com/path", ""]) expect(AllowedDomainSchema.safeParse(bad).success).toBe(false);
  });

  test("a site on plain http needs the block turned off, except on this computer", () => {
    const dir = mkdtempSync(join(tmpdir(), "explorer-guard-file-"));
    const write = (name: string, body: string) => {
      const p = join(dir, name);
      writeFileSync(p, body);
      return p;
    };
    const yaml = (base: string, extra = "") => `name: T\nbaseURL: ${base}\n${extra}steps:\n  - Go to /\n`;
    expect(() => loadTest(write("a.yaml", yaml("http://intranet.example.com")))).toThrow(/is plain http, which the test blocks: use its https address, or turn off/);
    expect(loadTest(write("b.yaml", yaml("http://intranet.example.com", "settings:\n  blockHttp: false\n"))).file.settings.blockHttp).toBe(false);
    expect(loadTest(write("c.yaml", yaml("http://localhost:3000"))).file.baseURL).toBe("http://localhost:3000");
    // The override counts, not what the file says.
    expect(() => loadTest(write("d.yaml", yaml("https://app.example.com")), { baseURL: "http://staging.example.com" })).toThrow(/is plain http/);
    // Setup requests are sent by the tool itself: held to the same rules.
    expect(() => loadTest(write("e.yaml", yaml("https://app.example.com", "setup:\n  - { url: https://other.example.net/reset }\n")))).toThrow(
      /setup request POST https:\/\/other\.example\.net\/reset goes to other\.example\.net, which is not one of the test's sites/,
    );
  });
});

describe("in the browser", () => {
  const channel = loadConfig().browser.channel;
  let tmp: string;
  let site: Server;
  let other: Server;
  let siteUrl: string;
  let otherUrl: string;
  /** Requests that reached "somewhere else". */
  const otherHits: string[] = [];

  const listen = (server: Server) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  const html = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Guard</title></head><body>${body}</body></html>`;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "explorer-guard-"));
    other = createServer((req, res) => {
      otherHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" }).end(html("<h1>Somewhere else</h1>"));
    });
    otherUrl = `http://localhost:${await listen(other)}`;
    site = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/redirect") return void res.writeHead(302, { location: `${otherUrl}/landing` }).end();
      const pages: Record<string, string> = {
        "/": `<h1>Home</h1>
          <a href="${otherUrl}/landing">Partner site</a>
          <a href="/redirect">Leave by redirect</a>
          <a href="${otherUrl}/popup" target="_blank">Partner in a new tab</a>
          <a href="/inside">Inside</a>`,
        "/inside": "<h1>Inside</h1>",
        "/mixed": `<h1>Mixed</h1><img src="http://images.example/pic.png" alt="pic">`,
        "/plain": `<h1>Plain</h1><a href="http://insecure.example/">Insecure</a>`,
      };
      const body = pages[path];
      res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(html(body ?? "<h1>Not found</h1>"));
    });
    siteUrl = `http://127.0.0.1:${await listen(site)}`;
  });
  afterAll(() => {
    site?.close();
    other?.close();
    site?.closeAllConnections();
    other?.closeAllConnections();
  });

  let n = 0;
  async function run(steps: string[], decisions: Record<string, object[]>, extra = "") {
    const name = `case-${++n}`;
    const y = join(tmp, `${name}.yaml`);
    const d = join(tmp, `${name}.decisions.json`);
    writeFileSync(y, `name: ${name}\nbaseURL: ${siteUrl}\n${extra}steps:\n${steps.map((s) => `  - ${JSON.stringify(s)}`).join("\n")}\n`);
    writeFileSync(d, JSON.stringify({ steps: decisions }));
    const events: ExploreEvent[] = [];
    const before = otherHits.length;
    const result = await explore({
      test: loadTest(y),
      decider: new AiDecider(new ScriptedModel(d)),
      channel,
      runsDir: join(tmp, "runs"),
      onEvent: (e) => events.push(e),
    });
    const of = <T extends ExploreEvent["type"]>(type: T) => events.filter((e): e is Extract<ExploreEvent, { type: T }> => e.type === type);
    /** The page each decision of a step was asked on. */
    const urlsSeen = (stepId: string) =>
      readFileSync(result.logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { stepId: string; messages: { content: string }[] })
        .filter((l) => l.stepId === stepId)
        .map((l) => /^URL: (\S*)/m.exec(l.messages[1]!.content)![1]!);
    return {
      ...result,
      rejected: of("rejected").map((e) => e.message),
      warnings: of("warning").map((e) => e.message),
      urlsSeen,
      hits: otherHits.slice(before),
    };
  }

  const home = { s1: [{ action: "goto", url: "/" }, { action: "done" }] };
  const giveUp = { action: "fail", reason: "the step needs another site" };

  test("a goto to another site is refused before anything is sent", async () => {
    const r = await run(["Go to /", "Open the partner site"], { ...home, s2: [{ action: "goto", url: `${otherUrl}/landing?token=abc` }, giveUp] });
    expect(r.rejected).toEqual(["localhost was not opened: this test may only go to 127.0.0.1. Stay on this site"]);
    expect(r.hits).toEqual([]);
    expect(r.trace.steps[1]!.status).toBe("failed");
  });

  test("a goto to a file of this computer is refused", async () => {
    const r = await run(["Go to /", "Open a file"], { ...home, s2: [{ action: "goto", url: "file:///C:/Windows/win.ini" }, giveUp] });
    expect(r.rejected[0]).toMatch(/^can't open a file: address/);
    expect(r.urlsSeen("s2")).toEqual([`${siteUrl}/`, `${siteUrl}/`]);
  });

  test("a click on a link to another site is stopped: the page stays, the user is told what to add", async () => {
    const r = await run(["Go to /", "Open the partner site"], { ...home, s2: [{ action: "click", target: { role: "link", name: "Partner site" } }, giveUp] });
    expect(r.rejected).toEqual([
      'localhost was not opened: this test may only go to 127.0.0.1. Stay on this site; do something else, or reply "fail" if the step needs that address',
    ]);
    expect(r.hits).toEqual([]);
    expect(r.urlsSeen("s2")).toEqual([`${siteUrl}/`, `${siteUrl}/`]);
    expect(r.warnings).toEqual([expect.stringMatching(/^The browser was stopped from going to localhost, which is not one of the test's sites\. .*add localhost to the test's allowed domains/)]);
    // The click was not recorded: the test must not replay a way out.
    expect(r.trace.steps[1]!.actions).toEqual([]);
  });

  test("a link that opens another site in a new tab is stopped too", async () => {
    const r = await run(["Go to /", "Open the partner site"], { ...home, s2: [{ action: "click", target: { role: "link", name: "Partner in a new tab" } }, giveUp] });
    expect(r.rejected[0]).toMatch(/^localhost was not opened/);
    expect(r.hits).toEqual([]);
  });

  test("a redirect of the site to another one: nothing is read from or typed into the page it leads to", async () => {
    const r = await run(["Go to /", "Follow the redirect"], { ...home, s2: [{ action: "click", target: { role: "link", name: "Leave by redirect" } }, giveUp] });
    expect(r.rejected[0]).toMatch(/^localhost was not opened: this test may only go to 127\.0\.0\.1/);
    // Asked again on a page of the site (or a blank one), never on the other site.
    // (The redirect itself was followed inside the browser, so that one request did reach the other
    // site: the page is taken back where it lands. See guardContext.)
    expect(r.urlsSeen("s2")[1]).toBe(`${siteUrl}/`);
    expect(r.trace.steps[1]!.actions).toEqual([]);

    const direct = await run(["Follow the redirect"], { s1: [{ action: "goto", url: "/redirect" }, giveUp] });
    expect(direct.rejected[0]).toMatch(/^localhost was not opened/);
    // Nothing to go back to: a blank page.
    expect(direct.urlsSeen("s1")[1]).toBe("about:blank");
  });

  test("a listed host is allowed, in the exploration and in the replay; a replay with the host taken out is stopped", async () => {
    const r = await run(
      ["Go to /", "Open the partner site", 'Check that it says "Somewhere else"'],
      {
        ...home,
        s2: [{ action: "click", target: { role: "link", name: "Partner site" } }, { action: "done" }],
        s3: [{ action: "assert", kind: "visible", expected: "Somewhere else" }, { action: "done" }],
      },
      "allowedDomains: [localhost]\n",
    );
    expect(r.rejected).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(r.trace.preconditions.navigation).toEqual({ allowedDomains: ["localhost"], blockHttp: true });
    expect(r.hits.length).toBeGreaterThanOrEqual(2);

    const { browser } = await launchBrowser({ channel });
    try {
      const narrowed = { ...r.trace, preconditions: { ...r.trace.preconditions, navigation: { allowedDomains: [], blockHttp: true } } };
      const before = otherHits.length;
      const again = await replay(narrowed, { browser, values: {}, redactor: new Redactor() });
      expect(again).toMatchObject({ passed: false, failedAction: "s2.a1", error: expect.stringMatching(/^localhost was not opened/) });
      expect(otherHits.length).toBe(before);
    } finally {
      await browser.close();
    }
  });

  test("plain http: a page isn't opened, and what a page loads over it is dropped with a warning", async () => {
    const r = await run(
      ["Go to /plain", "Open the insecure site"],
      { s1: [{ action: "goto", url: "/plain" }, { action: "done" }], s2: [{ action: "click", target: { role: "link", name: "Insecure" } }, giveUp] },
      "allowedDomains: [insecure.example]\n",
    );
    expect(r.rejected[0]).toMatch(/^insecure\.example was not opened: it is plain http, which this test blocks/);
    expect(r.warnings).toEqual([expect.stringMatching(/^The browser was stopped from opening insecure\.example over unencrypted http/)]);

    const mixed = await run(["Go to /mixed"], { s1: [{ action: "goto", url: "/mixed" }, { action: "done" }] });
    expect(mixed.rejected).toEqual([]);
    expect(mixed.trace.status).toBe("complete");
    expect(mixed.warnings).toEqual([expect.stringMatching(/^A request to images\.example over unencrypted http was blocked/)]);
  });

  test("with the block turned off, plain http is let through", async () => {
    const r = await run(["Go to /mixed"], { s1: [{ action: "goto", url: "/mixed" }, { action: "done" }] }, "settings:\n  blockHttp: false\n");
    expect(r.warnings).toEqual([]);
    expect(r.trace.preconditions.navigation).toEqual({ allowedDomains: [], blockHttp: false });
  });
});
