/**
 * Loads a YAML test file, resolves variable values from the environment / .env,
 * and checks everything that can be checked before a browser starts.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { hostAllowed, isLoopback, navigationPolicy } from "./browser/guard.ts";

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export const OnStepFailure = z.enum(["stop", "continue"]);
export type OnStepFailure = z.infer<typeof OnStepFailure>;

export const SetupRequestSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("POST"),
  /** Relative to baseURL; may contain {{VAR}}. */
  url: z.string().min(1),
  /** JSON body; strings may contain {{VAR}}. */
  body: z.unknown().optional(),
  /** Form fields (application/x-www-form-urlencoded); values may contain {{VAR}}. */
  form: z.record(z.string(), z.string()).optional(),
});
export type SetupRequest = z.infer<typeof SetupRequestSchema>;

export const HttpAuthSchema = z.object({
  username: z.string().regex(VAR_NAME, "httpAuth.username: the name of a variable"),
  password: z.string().regex(VAR_NAME, "httpAuth.password: the name of a secret variable"),
});
export type HttpAuth = z.infer<typeof HttpAuthSchema>;

/** Playwright's httpCredentials for a context, sent only to the site's own origin. */
export function httpCredentials(auth: HttpAuth | null | undefined, values: Record<string, string>, baseURL: string) {
  if (!auth) return undefined;
  const username = values[auth.username];
  const password = values[auth.password];
  if (username === undefined || password === undefined) throw new TestFileError(`browser sign-in: no value for ${username === undefined ? auth.username : auth.password}`);
  return { username, password, origin: new URL(baseURL).origin };
}

/**
 * A host the test's pages may be on besides the site's own: "login.example.com", or
 * "*.example.com" for every subdomain. A pasted address ("https://login.example.com/start") is
 * cut down to its host.
 */
export const AllowedDomainSchema = z
  .string()
  .transform((s) => {
    const t = s.trim().toLowerCase();
    return /^[a-z][a-z0-9+.-]*:\/\//.test(t) && URL.canParse(t) ? new URL(t).hostname : t;
  })
  .pipe(
    z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/, 'allowedDomains: a host like "login.example.com", or "*.example.com" for its subdomains'),
  );

export const SquashLinkSchema = z.object({
  url: z.string(),
  testCaseId: z.number().int().positive(),
  datasetId: z.number().int().positive().optional(),
});
export type SquashLink = z.infer<typeof SquashLinkSchema>;

export const TestFileSchema = z.object({
  name: z.string().min(1),
  baseURL: z.url(),
  /**
   * The page the browser opens before the first step, so no step has to be "Go to ...": a path on
   * the site ("/app/"), or a full address on one of the test's hosts.
   */
  startURL: z.string().trim().min(1).optional(),
  variables: z
    .record(
      z.string().regex(VAR_NAME, "variable names: letters, digits, underscore"),
      z.object({
        from: z.literal("env").default("env"),
        /** Environment variable to read; defaults to the variable's own name. */
        env: z.string().optional(),
        secret: z.boolean().default(false),
      }),
    )
    .default({}),
  settings: z
    .object({
      onStepFailure: OnStepFailure.default("stop"),
      /**
       * The steps may name things in another language or wording than the site ("Ouvrir Formulation"
       * for a tile "OPEN FORMULATION"): the model is told to match them to the page's own words.
       */
      translate: z.boolean().default(true),
      /**
       * Refuse every unencrypted (plain http) request the browser would make, pages and what they
       * load alike, so nothing typed into a page travels in the clear. Requests to this computer
       * (localhost) are never blocked: they don't cross a network.
       */
      blockHttp: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Hosts the pages may go to besides the site's own (a sign-in page on another address, a second
   * application). Anywhere else, the browser is stopped: by a goto, a link, a redirect or a popup.
   */
  allowedDomains: z.array(AllowedDomainSchema).default([]),
  saveState: z.string().optional(),
  useState: z.string().optional(),
  /**
   * The site asks for a user name and password in the browser's own box (HTTP / Windows sign-in),
   * not in the page. Names of variables: `password` must be a secret one.
   */
  httpAuth: HttpAuthSchema.optional(),
  /** HTTP requests run before exploring and again before the replay, e.g. to reset test data. */
  setup: z.array(SetupRequestSchema).default([]),
  steps: z.array(z.string().min(1)).min(1),
  /** The Squash TM test case this test was imported from (re-importing updates this file). */
  squash: SquashLinkSchema.optional(),
});

export type TestFile = z.infer<typeof TestFileSchema>;

export interface LoadedTest {
  file: TestFile;
  /** Absolute path of the test file. */
  path: string;
  dir: string;
  steps: { id: string; text: string }[];
  /** Real variable values. Never sent to the model, never written to disk. */
  values: Record<string, string>;
  secrets: Set<string>;
  useStatePath?: string;
  saveStatePath?: string;
}

export interface LoadOptions {
  baseURL?: string;
  onStepFailure?: OnStepFailure;
  /** Absolute paths that replace the file's useState / saveState (used by tests). */
  useStatePath?: string;
  saveStatePath?: string;
}

export class TestFileError extends Error {}

/** Loads `.env` from the given directories (first wins; never overrides real env vars). */
export function loadEnvFiles(dirs: string[]) {
  for (const d of dirs) {
    const p = resolve(d, ".env");
    if (existsSync(p)) process.loadEnvFile(p);
  }
}

export function resolveVariables(
  variables: TestFile["variables"],
): { values: Record<string, string>; secrets: Set<string> } {
  const values: Record<string, string> = {};
  const secrets = new Set<string>();
  const missing: string[] = [];
  for (const [name, spec] of Object.entries(variables)) {
    const envName = spec.env ?? name;
    const v = process.env[envName];
    if (v === undefined || v === "") missing.push(envName);
    else values[name] = v;
    if (spec.secret) secrets.add(name);
  }
  if (missing.length) {
    throw new TestFileError(`Missing environment variables: ${missing.join(", ")} (set them or add them to a .env file)`);
  }
  return { values, secrets };
}

export function placeholdersIn(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1]!);
}

/** Replaces `{{VAR}}` with real values. Unknown variables throw. */
export function substitute(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (_, name: string) => {
    const v = values[name];
    if (v === undefined) throw new Error(`unknown variable {{${name}}}`);
    return v;
  });
}

/** `substitute` applied to every string inside a JSON-like value. */
export function substituteDeep<T>(value: T, values: Record<string, string>): T {
  if (typeof value === "string") return substitute(value, values) as T;
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, values)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, values)])) as T;
  }
  return value;
}

/** What's wrong with the browser sign-in, if anything: its variables must exist, the password one secret. */
export function httpAuthProblem(file: Pick<TestFile, "httpAuth" | "variables">): string | undefined {
  const auth = file.httpAuth;
  if (!auth) return undefined;
  for (const name of [auth.username, auth.password]) {
    if (!(name in file.variables)) return `browser sign-in uses ${name}, which is not declared under variables`;
  }
  if (!file.variables[auth.password]!.secret) return `browser sign-in password ${auth.password} must be a secret variable`;
  return undefined;
}

/**
 * What's wrong with where the test itself goes, if anything: its own site and its setup requests
 * must pass the rules its pages are held to.
 */
export function navigationProblem(file: Pick<TestFile, "baseURL" | "startURL" | "allowedDomains" | "settings" | "setup">): string | undefined {
  const base = new URL(file.baseURL);
  if (base.protocol !== "http:" && base.protocol !== "https:") return `baseURL must be an http or https address, not ${base.protocol}`;
  const policy = navigationPolicy(file.baseURL, file.allowedDomains, file.settings.blockHttp);
  const plainHttp = (u: URL) => policy.blockHttp && u.protocol === "http:" && !isLoopback(u.hostname);
  if (plainHttp(base)) {
    return `the site ${file.baseURL} is plain http, which the test blocks: use its https address, or turn off "Block unencrypted http" (settings.blockHttp: false)`;
  }
  if (file.startURL) {
    const u = URL.canParse(file.startURL, base) ? new URL(file.startURL, file.baseURL.endsWith("/") ? file.baseURL : `${file.baseURL}/`) : undefined;
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return `the start page ${file.startURL} must be a path on the site, like /app/, or an http or https address`;
    if (plainHttp(u)) return `the start page ${file.startURL} is plain http, which the test blocks (settings.blockHttp)`;
    if (!hostAllowed(policy, u.hostname)) return `the start page ${file.startURL} is on ${u.hostname}, which is not one of the test's sites: add it under allowedDomains`;
  }
  for (const r of file.setup) {
    // Placeholders stand for values: only an address written out can be checked here.
    if (/\{\{/.test(r.url)) continue;
    const u = new URL(r.url, file.baseURL.endsWith("/") ? file.baseURL : `${file.baseURL}/`);
    if (plainHttp(u)) return `setup request ${r.method} ${r.url} is plain http, which the test blocks (settings.blockHttp)`;
    if (!hostAllowed(policy, u.hostname)) return `setup request ${r.method} ${r.url} goes to ${u.hostname}, which is not one of the test's sites: add it under allowedDomains`;
  }
  return undefined;
}

export function loadTest(path: string, opts: LoadOptions = {}): LoadedTest {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new TestFileError(`Test file not found: ${abs}`);
  const dir = dirname(abs);

  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(abs, "utf8"));
  } catch (e) {
    throw new TestFileError(`${abs}: invalid YAML: ${(e as Error).message}`);
  }
  const parsed = TestFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TestFileError(`${abs}: invalid test file:\n${z.prettifyError(parsed.error)}`);
  }
  const file = parsed.data;
  if (opts.baseURL) file.baseURL = opts.baseURL;
  if (opts.onStepFailure) file.settings.onStepFailure = opts.onStepFailure;

  const steps = file.steps.map((text, i) => ({ id: `s${i + 1}`, text }));
  for (const s of steps) {
    for (const name of placeholdersIn(s.text)) {
      if (!(name in file.variables)) {
        throw new TestFileError(`${abs}: step ${s.id} uses {{${name}}}, which is not declared under variables`);
      }
    }
  }

  const authProblem = httpAuthProblem(file);
  if (authProblem) throw new TestFileError(`${abs}: ${authProblem}`);
  // After the overrides: it is the site really used that counts.
  const navProblem = navigationProblem(file);
  if (navProblem) throw new TestFileError(`${abs}: ${navProblem}`);

  loadEnvFiles([dir, process.cwd()]);
  const { values, secrets } = resolveVariables(file.variables);

  const rel = (p?: string) => (p === undefined ? undefined : isAbsolute(p) ? p : resolve(dir, p));
  const useStatePath = file.useState === undefined ? undefined : (opts.useStatePath ?? rel(file.useState));
  if (useStatePath && !existsSync(useStatePath)) {
    throw new TestFileError(
      `Saved state not found: ${useStatePath}. Run the test that has "saveState: ${file.useState}" first.`,
    );
  }

  return { file, path: abs, dir, steps, values, secrets, useStatePath, saveStatePath: file.saveState === undefined ? undefined : (opts.saveStatePath ?? rel(file.saveState)) };
}
