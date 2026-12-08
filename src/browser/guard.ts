/**
 * Where a test's browser may go. Whoever picks the actions (a model reading a page that may hold
 * someone else's text, or a person), the pages stay on the sites the test names, and nothing is
 * sent over unencrypted http. That is what makes it safe to type a secret variable into a page.
 *
 * Enforced on the browser context, not on the "goto" action alone: a click on a link, a form
 * sent elsewhere, a script that moves the page and a popup all pass through the same check.
 */
import type { BrowserContext, Page, Request } from "playwright";

export interface NavigationPolicy {
  /** Hosts the pages may be on, lowercase: an exact host, or "*.example.com" for its subdomains. The site's own host comes first. */
  hosts: string[];
  /** Refuse every plain-http request, except to this computer. */
  blockHttp: boolean;
}

export interface Blocked {
  host: string;
  /** "domain": a page tried to go to a host outside the list. "http": a plain-http request. */
  reason: "domain" | "http";
  /** A whole page was going there (not an image, a script or a background request). */
  navigation: boolean;
}

/** An action that isn't allowed by the test's navigation settings: feedback for whoever chose it. */
export class BlockedError extends Error {}

/** Lowercase host without port, as `URL.hostname` gives it (IPv6 keeps its brackets). */
const hostOf = (url: URL) => url.hostname.toLowerCase();

/** This computer: nothing sent there crosses a network, so plain http is fine. */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "[::1]" || /^127(\.\d{1,3}){3}$/.test(h);
}

export function navigationPolicy(baseURL: string, allowedDomains: string[] = [], blockHttp = true): NavigationPolicy {
  const own = hostOf(new URL(baseURL));
  return { hosts: [...new Set([own, ...allowedDomains.map((d) => d.toLowerCase())])], blockHttp };
}

export function hostAllowed(policy: NavigationPolicy, hostname: string): boolean {
  const h = hostname.toLowerCase();
  return policy.hosts.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** Why a request to `url` is refused, if it is. `navigation`: a whole page is going there. */
export function violation(policy: NavigationPolicy, url: URL, navigation: boolean): Blocked["reason"] | undefined {
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (policy.blockHttp && url.protocol === "http:" && !isLoopback(hostOf(url))) return "http";
  if (navigation && !hostAllowed(policy, hostOf(url))) return "domain";
  return undefined;
}

/** Why a "goto" may not open `url` (already resolved against the site), if it may not. */
export function gotoProblem(url: string, policy?: NavigationPolicy): string | undefined {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return `can't open a ${u.protocol} address: only pages of a website (http or https)`;
  }
  if (!policy) return undefined;
  const reason = violation(policy, u, true);
  return reason && blockedMessage({ host: hostOf(u), reason, navigation: true }, policy);
}

/** What happened, for whoever chose the action (and for a failed replay). */
export function blockedMessage(b: Blocked, policy: NavigationPolicy): string {
  if (b.reason === "http") {
    return `${b.host} was not opened: it is plain http, which this test blocks (settings.blockHttp). Only https pages can be opened`;
  }
  return `${b.host} was not opened: this test may only go to ${policy.hosts.join(", ")}. Stay on ${policy.hosts.length > 1 ? "these sites" : "this site"}`;
}

/** The same, for the person who owns the test: what to change if the test needs it. */
export function blockedAdvice(b: Blocked): string {
  if (b.reason === "http") {
    return b.navigation
      ? `The browser was stopped from opening ${b.host} over unencrypted http. If the test needs it, use its https address, or turn off "Block unencrypted http" (settings.blockHttp: false).`
      : `A request to ${b.host} over unencrypted http was blocked (an image, script or background request of the page). The page may miss that part; turn off "Block unencrypted http" (settings.blockHttp: false) if the test needs it.`;
  }
  return `The browser was stopped from going to ${b.host}, which is not one of the test's sites. If the test needs it (a sign-in page on another address, for example), add ${b.host} to the test's allowed domains (allowedDomains).`;
}

export interface Guard {
  /** Resolves once a page that got out anyway (see below) has been taken back. */
  idle(): Promise<void>;
  /** What was blocked since the last call. */
  take(): Blocked[];
}

function isPageNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // No frame yet: the first address of a tab that is just being opened (a link with
    // target="_blank", window.open). A frame inside a page exists before it goes anywhere.
    return request.serviceWorker() === null;
  }
}

/**
 * Applies the policy to every page of the context, popups included.
 *
 * Requests are checked before they leave. A redirect answered by a server is followed inside the
 * browser without a new check, so pages are also checked where they land: one that ended up
 * outside is taken back (or blanked) before anything is read from it or typed into it. The request
 * that got there was sent, though: the list can't stop an allowed site from redirecting elsewhere.
 */
export async function guardContext(context: BrowserContext, policy: NavigationPolicy): Promise<Guard> {
  const blocked: Blocked[] = [];
  let pending: Promise<void> = Promise.resolve();

  await context.route("**/*", async (route) => {
    const request = route.request();
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return route.fallback();
    }
    const navigation = isPageNavigation(request);
    const reason = violation(policy, url, navigation);
    if (!reason) return route.fallback();
    blocked.push({ host: hostOf(url), reason, navigation });
    // "aborted" leaves the page where it is, instead of putting an error page in its place.
    await route.abort(navigation ? "aborted" : "blockedbyclient").catch(() => {});
  });

  const watch = (page: Page) => {
    page.on("framenavigated", (frame) => {
      if (frame.parentFrame() !== null) return;
      let url: URL;
      try {
        url = new URL(frame.url());
      } catch {
        return;
      }
      const reason = violation(policy, url, true);
      if (!reason) return;
      blocked.push({ host: hostOf(url), reason, navigation: true });
      pending = pending.then(async () => {
        const back = await page.goBack({ waitUntil: "commit", timeout: 5000 }).catch(() => null);
        if (!back) await page.goto("about:blank").catch(() => {});
      });
    });
  };
  for (const p of context.pages()) watch(p);
  context.on("page", watch);

  return {
    idle: async () => {
      // A page taken back may land on one that leaves again: wait until nothing is left to do.
      for (let last; last !== pending; ) {
        last = pending;
        await last;
      }
    },
    take: () => blocked.splice(0),
  };
}

/** The first whole-page navigation among `list`, if any: the action that caused it didn't do what it meant. */
export function pageBlocked(list: Blocked[]): Blocked | undefined {
  return list.find((b) => b.navigation);
}
