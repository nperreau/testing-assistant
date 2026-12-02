/**
 * Squash TM test case → test file content (name, one-line steps, `{{VAR}}` variables).
 *
 * - Classic test cases: each step's action becomes a step; its expected result becomes a
 *   "Check: …" step right after it (optional).
 * - Call steps: the called test case's steps are inlined (cycles and depth are guarded).
 * - Keyword (BDD) test cases: "Given …", "When …" lines. Scripted (Gherkin) ones: the script's steps.
 * - Parameters `${name}` become `{{name}}` (characters a variable name can't have become `_`).
 * - A dataset gives the variables their values.
 *
 * Squash fields are rich text (HTML); everything is flattened to one line of plain text.
 */
import { SquashError, type SquashClient } from "./client.ts";

export interface ImportOptions {
  /** Add each expected result as a "Check: …" step (default true). */
  checks?: boolean;
  /** Add the prerequisite as the first step (default false). */
  prerequisite?: boolean;
  /** Dataset whose values the variables get. */
  datasetId?: number;
}

export interface ImportedVariable {
  name: string;
  /** The parameter's name in Squash. */
  squashName: string;
  secret: boolean;
  /** From the chosen dataset. */
  value?: string;
}

export interface ImportedTest {
  testCaseId: number;
  name: string;
  reference?: string;
  kind: string;
  steps: string[];
  variables: ImportedVariable[];
  prerequisite?: string;
  datasets: { id: number; name: string }[];
  datasetId?: number;
  warnings: string[];
}

type Json = Record<string, unknown>;

const SECRET_NAME = /pass|secret|token|key|pin|otp|cvv|cvc|card|iban|mdp/i;
const MAX_CALL_DEPTH = 10;

// ---------- text ----------

const NAMED: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", hellip: "…", ndash: "–", mdash: "—", euro: "€", deg: "°", oelig: "œ", OElig: "Œ",
  aelig: "æ", AElig: "Æ", szlig: "ß", copy: "©", reg: "®", trade: "™", middot: "·", times: "×", bull: "•",
};
const MARKS: Record<string, string> = { acute: "́", grave: "̀", circ: "̂", uml: "̈", tilde: "̃", cedil: "̧", ring: "̊" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    if (NAMED[e] !== undefined) return NAMED[e]!;
    const m = /^([a-z])(acute|grave|circ|uml|tilde|cedil|ring)$/i.exec(e);
    return m ? (m[1]! + MARKS[m[2]!]!).normalize("NFC") : all;
  });
}

/** Rich text (HTML) → one line of plain text. */
export function htmlToLine(html: unknown): string {
  if (typeof html !== "string") return "";
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split(/\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

// ---------- parameters ----------

const PARAM = /\$\{\s*([^}\s]+)\s*\}/g;

/** Maps Squash parameter names to variable names, keeping them distinct. */
class ParamNames {
  readonly byParam = new Map<string, string>();
  private readonly used = new Set<string>();

  name(param: string): string {
    const known = this.byParam.get(param);
    if (known) return known;
    let base = param.replace(/[^A-Za-z0-9_]/g, "_");
    if (!/^[A-Za-z_]/.test(base)) base = `_${base}`;
    let name = base;
    for (let i = 2; this.used.has(name); i++) name = `${base}_${i}`;
    this.used.add(name);
    this.byParam.set(param, name);
    return name;
  }

  /** `${param}` → `{{name}}` (Gherkin `<param>` placeholders are left as they are). */
  rewrite(text: string): string {
    return text.replace(PARAM, (_, p: string) => `{{${this.name(p)}}}`);
  }
}

// ---------- reading Squash JSON (tolerant) ----------

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);
const arr = (...vs: unknown[]): Json[] | undefined => {
  for (const v of vs) {
    if (Array.isArray(v)) return v.filter((x): x is Json => !!x && typeof x === "object");
    // HAL: { _embedded: { "test-steps": [...] } }
    if (v && typeof v === "object" && "_embedded" in v) {
      const emb = (v as Json)._embedded;
      if (emb && typeof emb === "object") {
        const first = Object.values(emb as Json).find(Array.isArray);
        if (first) return (first as unknown[]).filter((x): x is Json => !!x && typeof x === "object");
      }
    }
  }
  return undefined;
};
const fields = (o: Json) => Object.keys(o).filter((k) => !k.startsWith("_")).join(", ") || "none";

function stepKind(s: Json): "call" | "keyword" | "action" | "unknown" {
  const t = String(s._type ?? s.type ?? "").toLowerCase();
  if (t.includes("call") || s.called_test_case !== undefined || s.calledTestCase !== undefined) return "call";
  if (t.includes("keyword") || s.keyword !== undefined) return "keyword";
  if (t.includes("action") || s.action !== undefined || s.expected_result !== undefined || s.expectedResult !== undefined) return "action";
  return "unknown";
}

const KEYWORDS: Record<string, string> = { GIVEN: "Given", WHEN: "When", THEN: "Then", AND: "And", BUT: "But" };

/** The step lines of a Gherkin script (keywords kept; structure, tables and tags dropped). */
export function gherkinSteps(script: string): string[] {
  const out: string[] = [];
  for (const raw of script.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#") || l.startsWith("@") || l.startsWith("|") || l.startsWith('"""')) continue;
    if (/^[^\s:]+( [^\s:]+){0,3}\s*:/.test(l) && !/^(given|when|then|and|but|\*|soit|étant|etant|quand|lorsque|alors|et|mais)\b/i.test(l)) continue; // Feature:, Scenario:, Fonctionnalité:, Scénario:, Examples:…
    out.push(l);
  }
  return out;
}

// ---------- the conversion ----------

interface Ctx {
  client: SquashClient;
  opts: ImportOptions;
  params: ParamNames;
  warnings: string[];
  steps: string[];
}

async function addSteps(ctx: Ctx, tc: Json, path: number[]): Promise<void> {
  const id = num(tc.id) ?? path.at(-1)!;
  const where = path.length > 1 ? ` (in called test case ${id})` : "";
  const kind = String(tc.kind ?? tc.test_case_kind ?? "STANDARD").toUpperCase();
  const script = str(tc.script);

  if (kind.includes("EXPLORATORY")) throw new SquashError(`test case ${id} is exploratory: it has a charter, not steps, so there is nothing to import`);

  if (kind.includes("SCRIPTED") || kind.includes("GHERKIN") || (script && !tc.steps)) {
    if (!script?.trim()) throw new SquashError(`scripted test case ${id} has no script (fields: ${fields(tc)})`);
    for (const l of gherkinSteps(script)) ctx.steps.push(ctx.params.rewrite(l));
    return;
  }

  const steps = arr(tc.steps, tc.test_steps, tc.testSteps);
  if (!steps) throw new SquashError(`Squash TM's answer for test case ${id} has no list of steps (fields: ${fields(tc)})`);
  const ordered = steps.map((s, i) => ({ s, i: num(s.index) ?? i })).sort((a, b) => a.i - b.i).map((x) => x.s);

  for (const [n, s] of ordered.entries()) {
    switch (stepKind(s)) {
      case "action": {
        const action = htmlToLine(s.action);
        const expected = htmlToLine(s.expected_result ?? s.expectedResult);
        if (action) ctx.steps.push(ctx.params.rewrite(action));
        if (expected && ctx.opts.checks !== false) ctx.steps.push(ctx.params.rewrite(`Check: ${expected}`));
        if (!action && !expected) ctx.warnings.push(`step ${n + 1}${where} is empty: skipped`);
        break;
      }
      case "keyword": {
        const kw = String(s.keyword ?? "").toUpperCase();
        const text = htmlToLine(s.action ?? s.action_word ?? s.actionWord ?? s.text);
        if (text) ctx.steps.push(ctx.params.rewrite(`${KEYWORDS[kw] ?? (kw ? kw[0] + kw.slice(1).toLowerCase() : "")} ${text}`.trim()));
        else ctx.warnings.push(`keyword step ${n + 1}${where}: no text found (fields: ${fields(s)}), skipped`);
        break;
      }
      case "call": {
        const called = (s.called_test_case ?? s.calledTestCase) as Json | number | undefined;
        const calledId = typeof called === "object" && called ? num(called.id) : num(called);
        if (!calledId) {
          ctx.warnings.push(`call step ${n + 1}${where}: the called test case has no id, skipped`);
          break;
        }
        if (path.includes(calledId)) {
          ctx.warnings.push(`test case ${calledId} calls itself (directly or not): the repeated call was skipped`);
          break;
        }
        if (path.length >= MAX_CALL_DEPTH) {
          ctx.warnings.push(`call step ${n + 1}${where}: calls nested deeper than ${MAX_CALL_DEPTH}, skipped`);
          break;
        }
        const calledTc = await ctx.client.testCase(calledId);
        if (s.called_dataset || s.calledDataset) {
          ctx.warnings.push(`test case ${calledId} is called with its own dataset; its parameters became variables of this test without those values`);
        }
        await addSteps(ctx, calledTc, [...path, calledId]);
        break;
      }
      default:
        ctx.warnings.push(`step ${n + 1}${where} has an unknown type "${String(s._type ?? "?")}" (fields: ${fields(s)}): skipped`);
    }
  }
}

/** Reads the parameter values of a dataset: `{ squashParamName: value }`. */
export function datasetValues(ds: Json): Record<string, string> | undefined {
  const list = arr(ds.parameters, ds.parameter_values, ds.parameterValues, ds.values, ds.dataset_param_values);
  if (!list) return undefined;
  const out: Record<string, string> = {};
  for (const p of list) {
    const param = p.parameter as Json | undefined;
    const name = str(p.parameter_name) ?? str(p.parameterName) ?? str(param?.name) ?? str(p.name);
    const value = str(p.parameter_value) ?? str(p.parameterValue) ?? str(p.value);
    if (name !== undefined && value !== undefined) out[name] = value;
  }
  return Object.keys(out).length || list.length === 0 ? out : undefined;
}

export async function importTestCase(client: SquashClient, testCaseId: number, opts: ImportOptions = {}): Promise<ImportedTest> {
  const tc = await client.testCase(testCaseId);
  const name = htmlToLine(tc.name) || `Squash test case ${testCaseId}`;
  const reference = htmlToLine(tc.reference) || undefined;
  const ctx: Ctx = { client, opts, params: new ParamNames(), warnings: [], steps: [] };

  // Declared parameters first, so their names win over ones only found in the text.
  for (const p of arr(tc.parameters) ?? []) {
    const n = str(p.name);
    if (n) ctx.params.name(n);
  }

  const prerequisite = htmlToLine(tc.prerequisite) || undefined;
  if (prerequisite && opts.prerequisite) ctx.steps.push(ctx.params.rewrite(prerequisite));
  await addSteps(ctx, tc, [testCaseId]);
  if (ctx.steps.length === 0) throw new SquashError(`test case ${testCaseId} "${name}" has no steps to import`);

  const datasets = (arr(tc.datasets) ?? [])
    .map((d) => ({ id: num(d.id)!, name: htmlToLine(d.name) || `Dataset ${String(d.id)}` }))
    .filter((d) => d.id !== undefined);

  let values: Record<string, string> = {};
  if (opts.datasetId !== undefined) {
    const ds = await client.dataset(opts.datasetId);
    const v = datasetValues(ds);
    if (!v) ctx.warnings.push(`couldn't read the values of dataset ${opts.datasetId} (fields: ${fields(ds)}); the variables have no values`);
    else values = v;
  }

  // Only parameters the steps actually use become variables.
  const used = new Set(ctx.steps.flatMap((s) => [...s.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)].map((m) => m[1]!)));
  const variables: ImportedVariable[] = [...ctx.params.byParam]
    .filter(([, n]) => used.has(n))
    .map(([squashName, n]) => ({
      name: n,
      squashName,
      secret: SECRET_NAME.test(squashName),
      ...(values[squashName] !== undefined ? { value: values[squashName] } : {}),
    }));

  return {
    testCaseId,
    name: reference ? `${reference} - ${name}` : name,
    reference,
    kind: String(tc.kind ?? "STANDARD"),
    steps: ctx.steps,
    variables,
    prerequisite,
    datasets,
    datasetId: opts.datasetId,
    warnings: ctx.warnings,
  };
}
