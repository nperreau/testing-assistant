/**
 * The workspace: a folder of YAML test files, a `.env` with their variable values, and
 * `.runs/<test>/<run>/` with every run (events, trace, screenshots, decision log).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { HttpAuthSchema, httpAuthProblem, navigationProblem, placeholdersIn, TestFileSchema, type HttpAuth, type SquashLink } from "../testfile.ts";
import type { ImportedTest } from "../squash/convert.ts";
import { readEnvFile, writeEnvValue } from "./envfile.ts";
import type { ResolvedProfile } from "./settings.ts";

const ID = /^[a-z0-9][a-z0-9-]*$/;

/**
 * This computer's own environment variables, taken before any .env is loaded. A test variable
 * with one of these names would read the computer's value (Windows ignores case: `username`).
 */
const OS_ENV = new Set(Object.keys(process.env).map((k) => k.toLowerCase()));

export interface TestSummary {
  id: string;
  name: string;
  steps: number;
  lastRun?: RunMeta;
}

export interface VariableDto {
  name: string;
  secret: boolean;
  /** Only for non-secret variables. */
  value?: string;
  hasValue: boolean;
}

export interface TestDto {
  id: string;
  name: string;
  baseURL: string;
  /** The page opened before the first step: a path on the site, or a full address ("" = none). */
  startURL: string;
  steps: string[];
  variables: VariableDto[];
  onStepFailure: "stop" | "continue";
  /** The AI may match the steps' words to a page in another language (on by default). */
  translate: boolean;
  /** Browser sign-in: the variables holding the user name and password. */
  httpAuth: HttpAuth | null;
  /** Hosts the pages may go to besides the site's own. */
  allowedDomains: string[];
  /** Every unencrypted (plain http) request is refused, except to this computer (on by default). */
  blockHttp: boolean;
  /** Settings the UI doesn't edit (setup, useState, saveState), kept as they are. */
  advanced: string[];
  /** The Squash TM test case it was imported from. */
  squash?: SquashLink;
}

export interface SquashImportResult {
  id: string;
  name: string;
  /** false: an existing test (imported earlier from the same test case) was updated. */
  created: boolean;
  /** Variables whose dataset value was written to .env. */
  valuesWritten: string[];
  /** Variables that already had another value in .env (shared by all tests): left as they were. */
  valueConflicts: string[];
  warnings: string[];
}

export const SaveTestSchema = z.object({
  name: z.string().trim().min(1, "give the test a name"),
  baseURL: z.url("the site URL must be a full URL, like http://localhost:3000"),
  startURL: z.string().trim().default(""),
  steps: z.array(z.string()).transform((s) => s.map((x) => x.trim()).filter(Boolean)).pipe(z.array(z.string()).min(1, "add at least one step")),
  variables: z.array(
    z.object({
      name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "variable names: letters, digits and _"),
      secret: z.boolean(),
      /** undefined = keep the stored value. */
      value: z.string().optional(),
    }),
  ),
  onStepFailure: z.enum(["stop", "continue"]),
  translate: z.boolean().default(true),
  httpAuth: HttpAuthSchema.nullable().default(null),
  allowedDomains: z.array(z.string()).default([]).transform((d) => d.map((x) => x.trim()).filter(Boolean)),
  blockHttp: z.boolean().default(true),
});
export type SaveTest = z.infer<typeof SaveTestSchema>;

export interface RunMeta {
  runId: string;
  testId: string;
  testName: string;
  model: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "complete" | "incomplete" | "error" | "stopped";
  stepsPassed?: number;
  stepsTotal?: number;
  error?: string;
  /** The reasoning switch the run used (absent = the model's default). */
  reasoning?: "on" | "off";
  /** The model profile with the settings the run used (absent for runs from before profiles). */
  profile?: ResolvedProfile;
  /** Paused after each step for the user to continue. */
  stepByStep?: true;
  /** A person picked the actions in the browser (absent: the AI did). */
  decider?: "human";
  /** The AI could ask the person for help in the browser when it was stuck. */
  askHuman?: true;
  /** Resumed an earlier run: its first `steps` steps were replayed as recorded. */
  resumedFrom?: { runId: string; steps: number };
  /** The process that ran it: a "running" run whose process is gone was cut off (see `abandoned`). */
  owner?: { host: string; pid: number };
  /** Listed as "stopped" because it was still "running" when its process ended (app closed, crash). */
  abandoned?: true;
}

/** Runs older than this, still "running" and from before runs recorded their process, were cut off. */
const OWNERLESS_RUN_LIMIT_MS = 12 * 3600_000;

export class Workspace {
  readonly envFile: string;
  /** Whether this process is running `runId` now (set by the RunManager). */
  isActive: (runId: string) => boolean = () => false;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.envFile = join(dir, ".env");
    // A fresh copy of the example values, if the workspace ships one.
    const example = join(dir, ".env.example");
    if (!existsSync(this.envFile) && existsSync(example)) writeFileSync(this.envFile, readFileSync(example, "utf8"));
    this.loadEnv();
  }

  /** Variable values into the process environment (where the explorer reads them). */
  loadEnv() {
    for (const [k, v] of Object.entries(readEnvFile(this.envFile))) process.env[k] = v;
  }

  testPath(id: string): string {
    if (!ID.test(id)) throw new NotFound(`no test "${id}"`);
    return join(this.dir, `${id}.yaml`);
  }

  list(): TestSummary[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".yaml") && !f.startsWith("."))
      .map((f) => f.slice(0, -5))
      .filter((id) => ID.test(id))
      .map((id) => {
        const raw = this.raw(id);
        return { id, name: String(raw.name ?? id), steps: Array.isArray(raw.steps) ? raw.steps.length : 0, lastRun: this.runs(id)[0] };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private raw(id: string): Record<string, unknown> {
    const p = this.testPath(id);
    if (!existsSync(p)) throw new NotFound(`no test "${id}"`);
    return (parseYaml(readFileSync(p, "utf8")) ?? {}) as Record<string, unknown>;
  }

  get(id: string): TestDto {
    const raw = this.raw(id);
    const env = readEnvFile(this.envFile);
    const vars = (raw.variables ?? {}) as Record<string, { secret?: boolean; env?: string }>;
    return {
      id,
      name: String(raw.name ?? id),
      baseURL: String(raw.baseURL ?? ""),
      startURL: typeof raw.startURL === "string" ? raw.startURL : "",
      steps: Array.isArray(raw.steps) ? raw.steps.map(String) : [],
      variables: Object.entries(vars).map(([name, spec]) => {
        const value = env[spec?.env ?? name] ?? process.env[spec?.env ?? name];
        const secret = !!spec?.secret;
        return { name, secret, value: secret ? undefined : value, hasValue: value !== undefined && value !== "" };
      }),
      onStepFailure: (raw.settings as { onStepFailure?: "stop" | "continue" } | undefined)?.onStepFailure ?? "stop",
      translate: (raw.settings as { translate?: unknown } | undefined)?.translate !== false,
      httpAuth: HttpAuthSchema.safeParse(raw.httpAuth).data ?? null,
      allowedDomains: Array.isArray(raw.allowedDomains) ? raw.allowedDomains.map(String) : [],
      blockHttp: (raw.settings as { blockHttp?: unknown } | undefined)?.blockHttp !== false,
      advanced: ["setup", "useState", "saveState"].filter((k) => raw[k] !== undefined),
      ...(raw.squash && typeof raw.squash === "object" ? { squash: raw.squash as SquashLink } : {}),
    };
  }

  /** Creates a new test with a starter step; returns its id. */
  create(name: string, baseURL = "http://127.0.0.1:3000"): string {
    const id = this.freeId(name);
    writeFileSync(join(this.dir, `${id}.yaml`), stringifyYaml({ name, baseURL, steps: ["Go to /"] }));
    return id;
  }

  /** A file id made from the name that no test uses yet. */
  private freeId(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "test";
    let id = base;
    for (let i = 2; existsSync(join(this.dir, `${id}.yaml`)); i++) id = `${base}-${i}`;
    return id;
  }

  /** Reads a test file keeping its comments and layout, so a small change leaves the rest as written. */
  private doc(id: string) {
    const p = this.testPath(id);
    if (!existsSync(p)) throw new NotFound(`no test "${id}"`);
    return parseDocument(readFileSync(p, "utf8"));
  }

  /** Changes the test's display name. The file (and its past runs) keep their id. */
  rename(id: string, name: string) {
    const n = name.trim();
    if (!n) throw new ValidationError("give the test a name");
    const doc = this.doc(id);
    doc.set("name", n);
    writeFileSync(this.testPath(id), doc.toString({ lineWidth: 0 }));
  }

  /** Copies a test to a new file named "<name> copy" (runs aren't copied); returns the new id. */
  duplicate(id: string): string {
    const doc = this.doc(id);
    const taken = new Set(this.list().map((t) => t.name));
    const base = `${String(doc.get("name") ?? id)} copy`;
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base} ${i}`;
    doc.set("name", name);
    // Re-importing from Squash TM updates the original, not the copy.
    doc.delete("squash");
    const copy = this.freeId(name);
    writeFileSync(join(this.dir, `${copy}.yaml`), doc.toString({ lineWidth: 0 }));
    return copy;
  }

  save(id: string, input: unknown): TestDto {
    const t = SaveTestSchema.parse(input);
    const declared = new Set(t.variables.map((v) => v.name));
    const undeclared = [...new Set(t.steps.flatMap(placeholdersIn))].filter((n) => !declared.has(n));
    if (undeclared.length) {
      throw new ValidationError(`the steps use ${undeclared.map((n) => `{{${n}}}`).join(", ")}: add ${undeclared.length > 1 ? "them" : "it"} under Variables`);
    }

    const raw = existsSync(this.testPath(id)) ? this.raw(id) : {};
    const out: Record<string, unknown> = { name: t.name, baseURL: t.baseURL };
    if (t.startURL) out.startURL = t.startURL;
    if (t.variables.length) {
      out.variables = Object.fromEntries(t.variables.map((v) => [v.name, v.secret ? { from: "env", secret: true } : { from: "env" }]));
    }
    // Defaults are left out of the file.
    const settings: Record<string, unknown> = {};
    if (t.onStepFailure !== "stop") settings.onStepFailure = t.onStepFailure;
    if (!t.translate) settings.translate = false;
    if (!t.blockHttp) settings.blockHttp = false;
    if (Object.keys(settings).length) out.settings = settings;
    if (t.httpAuth) out.httpAuth = t.httpAuth;
    if (t.allowedDomains.length) out.allowedDomains = t.allowedDomains;
    for (const k of ["setup", "useState", "saveState"]) if (raw[k] !== undefined) out[k] = raw[k];
    if (raw.squash !== undefined) out.squash = raw.squash;
    out.steps = t.steps;
    if (raw.bench !== undefined) out.bench = raw.bench;

    const check = TestFileSchema.safeParse(out);
    if (!check.success) throw new ValidationError(z.prettifyError(check.error));
    const authProblem = httpAuthProblem(check.data);
    if (authProblem) throw new ValidationError(authProblem);
    const navProblem = navigationProblem(check.data);
    if (navProblem) throw new ValidationError(navProblem);
    // As the file's schema tidied them (a pasted address cut down to its host).
    if (check.data.allowedDomains.length) out.allowedDomains = [...new Set(check.data.allowedDomains)];
    writeFileSync(this.testPath(id), stringifyYaml(out, { lineWidth: 0 }));

    for (const v of t.variables) {
      if (v.value === undefined) continue;
      writeEnvValue(this.envFile, v.name, v.value);
      if (v.value) process.env[v.name] = v.value;
      else delete process.env[v.name];
    }
    return this.get(id);
  }

  /** Whether a new variable can't take this name: the computer's environment already has it. */
  reservedName = (name: string): boolean => {
    const own = Object.keys(readEnvFile(this.envFile)).some((k) => k.toLowerCase() === name.toLowerCase());
    return !own && OS_ENV.has(name.toLowerCase());
  };

  /** Tests imported from this Squash TM test case. */
  findSquash(url: string, testCaseId: number): string[] {
    return this.list()
      .map((t) => t.id)
      .filter((id) => {
        const sq = this.raw(id).squash as Partial<SquashLink> | undefined;
        return sq?.url === url && sq.testCaseId === testCaseId;
      });
  }

  /**
   * Writes an imported Squash TM test case: a new test, or, if one was imported from the same
   * test case before, an update of its name, steps and variables (its site URL and other
   * settings stay). Dataset values go to .env only where a variable has no other value yet.
   */
  importSquash(imp: ImportedTest, squashUrl: string, baseURL: string): SquashImportResult {
    const existing = this.findSquash(squashUrl, imp.testCaseId);
    if (existing.length > 1) {
      throw new ValidationError(`tests ${existing.join(", ")} were all imported from Squash test case ${imp.testCaseId}: delete all but one, then import again`);
    }
    const id = existing[0] ?? this.freeId(imp.name);
    const raw = existing[0] ? this.raw(id) : {};
    const oldVars = (raw.variables ?? {}) as Record<string, { secret?: boolean; env?: string }>;

    const out: Record<string, unknown> = { name: imp.name, baseURL: existing[0] ? raw.baseURL : baseURL };
    if (raw.startURL !== undefined) out.startURL = raw.startURL;
    const vars: Record<string, unknown> = Object.fromEntries(
      imp.variables.map((v) => {
        const secret = oldVars[v.name]?.secret ?? v.secret;
        return [v.name, secret ? { from: "env", secret: true } : { from: "env" }];
      }),
    );
    // The browser sign-in's variables aren't in Squash TM: keep them.
    const auth = HttpAuthSchema.safeParse(raw.httpAuth).data;
    for (const name of auth ? [auth.username, auth.password] : []) if (oldVars[name] && !vars[name]) vars[name] = oldVars[name];
    if (Object.keys(vars).length) out.variables = vars;
    for (const k of ["settings", "httpAuth", "allowedDomains", "setup", "useState", "saveState"]) if (raw[k] !== undefined) out[k] = raw[k];
    out.squash = { url: squashUrl, testCaseId: imp.testCaseId, ...(imp.datasetId ? { datasetId: imp.datasetId } : {}) } satisfies SquashLink;
    out.steps = imp.steps;

    const check = TestFileSchema.safeParse(out);
    if (!check.success) throw new ValidationError(z.prettifyError(check.error));
    writeFileSync(join(this.dir, `${id}.yaml`), stringifyYaml(out, { lineWidth: 0 }));

    const env = readEnvFile(this.envFile);
    const valuesWritten: string[] = [];
    const valueConflicts: string[] = [];
    for (const v of imp.variables) {
      if (v.value === undefined) continue;
      const current = env[v.name];
      if (current !== undefined && current !== "" && current !== v.value) {
        valueConflicts.push(v.name);
        continue;
      }
      if (current === v.value) continue;
      writeEnvValue(this.envFile, v.name, v.value);
      if (v.value) process.env[v.name] = v.value;
      valuesWritten.push(v.name);
    }
    return { id, name: imp.name, created: !existing[0], valuesWritten, valueConflicts, warnings: imp.warnings };
  }

  delete(id: string) {
    rmSync(this.testPath(id), { force: true });
  }

  // ---------- runs ----------

  runsDir(testId: string): string {
    return join(this.dir, ".runs", testId);
  }

  runDir(testId: string, runId: string): string {
    if (!ID.test(testId) || !/^[A-Za-z0-9-]+$/.test(runId)) throw new NotFound("no such run");
    return join(this.runsDir(testId), runId);
  }

  runs(testId: string): RunMeta[] {
    const dir = this.runsDir(testId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((r) => join(dir, r, "meta.json"))
      .filter(existsSync)
      .map((p) => JSON.parse(readFileSync(p, "utf8")) as RunMeta)
      .map((m) => (m.status === "running" && this.abandoned(m) ? { ...m, status: "stopped" as const, abandoned: true as const } : m))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /**
   * A run saved as "running" that no process is running any more. Only a run of this computer (or
   * container) can be judged: another one's process can't be seen from here.
   */
  private abandoned(m: RunMeta): boolean {
    if (this.isActive(m.runId)) return false;
    const o = m.owner;
    if (!o) return Date.now() - Date.parse(m.startedAt) > OWNERLESS_RUN_LIMIT_MS;
    if (o.host !== hostname()) return false;
    if (o.pid === process.pid) return true; // this process, which isn't running it
    try {
      process.kill(o.pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
}

export class NotFound extends Error {}
export class ValidationError extends Error {}
