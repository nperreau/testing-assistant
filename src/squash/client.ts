/**
 * A small client for Squash TM's REST API (`<squash>/api/rest/latest/...`), read-only.
 *
 * The exact JSON shapes vary between Squash TM versions and plugins, so the readers in
 * `convert.ts` accept the known variants and name the missing field when none matches.
 */
import { networkError } from "../server/settings.ts";

export interface SquashConnection {
  /** Squash TM's base address, e.g. https://squash.example.com/squash (no /api/rest). */
  url: string;
  /** "token": a personal API token (Bearer); "basic": user name and password. */
  auth: "token" | "basic";
  username?: string;
  secret: string;
}

export class SquashError extends Error {}
export class SquashNotFound extends SquashError {}

const API = "/api/rest/latest";

/**
 * Turns whatever the user pasted (the address bar of any Squash page, the API docs link, a bare
 * host) into the base address: scheme + host + context path, without a trailing slash.
 */
export function normalizeSquashUrl(input: string): string {
  let s = input.trim();
  if (!s) throw new SquashError("enter the address of Squash TM, e.g. https://squash.example.com/squash");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `${/^(localhost|127\.|\[::1\])/i.test(s) ? "http" : "https"}://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new SquashError(`"${input.trim()}" isn't a web address`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SquashError("the address must start with http:// or https://");
  let path = u.pathname;
  const api = path.indexOf("/api/rest");
  if (api >= 0) path = path.slice(0, api);
  // A page of the app: …/squash/test-case-workspace/test-case/detail/12/content, …/squash/home-workspace, …/squash/login
  const seg = path.split("/");
  const page = seg.findIndex((p) => /-workspace$|^(login|administration|requirement-workspace|campaign-workspace)$/.test(p));
  if (page > 0) path = seg.slice(0, page).join("/");
  path = path.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/** Test case ids from pasted text: bare numbers or Squash links, separated by spaces, commas or lines. */
export function parseTestCaseRefs(text: string): { ids: number[]; unknown: string[] } {
  const ids: number[] = [];
  const unknown: string[] = [];
  for (const tok of text.split(/[\s,;]+/).filter(Boolean)) {
    const m = /^#?(\d+)$/.exec(tok) ?? /test-cases?\/(?:detail\/)?(\d+)/.exec(tok) ?? /[?&#](?:test-?case-?id|id)=(\d+)/i.exec(tok);
    const id = m ? Number(m[1]) : NaN;
    if (Number.isSafeInteger(id) && id > 0) {
      if (!ids.includes(id)) ids.push(id);
    } else unknown.push(tok);
  }
  return { ids, unknown };
}

export class SquashClient {
  constructor(
    readonly conn: SquashConnection,
    private readonly timeoutMs = 15_000,
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json, application/hal+json" };
    if (this.conn.auth === "token") h.authorization = `Bearer ${this.conn.secret}`;
    else h.authorization = `Basic ${Buffer.from(`${this.conn.username ?? ""}:${this.conn.secret}`).toString("base64")}`;
    return h;
  }

  /** GET `<base>/api/rest/latest<path>` and parse the JSON. */
  async get(path: string): Promise<Record<string, unknown>> {
    const url = `${this.conn.url}${API}${path}`;
    let res: Response;
    try {
      // No redirects: Squash sends refused logins to its login page, which would look like success.
      res = await fetch(url, { headers: this.headers(), redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new SquashError(`${this.conn.url}: ${networkError(e)}`);
    }
    const what = this.conn.auth === "token" ? "the API token" : "the user name or password";
    if (res.status === 401) throw new SquashError(`Squash TM refused ${what}`);
    if (res.status === 403) throw new SquashError(`Squash TM refused access (${what} has no right to read this, or the API is disabled)`);
    if (res.status >= 300 && res.status < 400) {
      throw new SquashError(`Squash TM sent a redirect to ${res.headers.get("location") ?? "another page"}: ${what} was refused, or this isn't Squash TM's address`);
    }
    if (res.status === 404) throw new SquashNotFound(`not found in Squash TM: ${API}${path}`);
    if (!res.ok) throw new SquashError(`Squash TM answered HTTP ${res.status} for ${API}${path}`);
    const type = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!/json/i.test(type) || !text.trim().startsWith("{")) {
      throw new SquashError(`${this.conn.url} answered with a web page, not Squash TM's API: check the address (it usually ends with /squash)`);
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new SquashError(`Squash TM's answer for ${API}${path} isn't valid JSON`);
    }
  }

  testCase(id: number) {
    return this.get(`/test-cases/${id}`);
  }

  dataset(id: number) {
    return this.get(`/datasets/${id}`);
  }
}

/**
 * Checks the address and credentials with a cheap call that needs a login. If the address has no
 * context path and nothing answers there, tries `/squash` (Squash TM's default) and returns the
 * address that worked.
 */
export async function checkConnection(conn: SquashConnection): Promise<string> {
  const tryAt = async (url: string) => {
    await new SquashClient({ ...conn, url }).get("/projects?size=1");
    return url;
  };
  try {
    return await tryAt(conn.url);
  } catch (e) {
    const notApi = e instanceof SquashNotFound || (e instanceof SquashError && /web page|redirect/.test(e.message));
    if (!notApi || /\/squash$/i.test(conn.url)) throw e;
    try {
      return await tryAt(`${conn.url}/squash`);
    } catch {
      throw e;
    }
  }
}
