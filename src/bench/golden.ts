/**
 * Benchmark cases: a normal test file plus a `bench:` section with golden actions per step.
 * Goldens name elements by their `data-bench-id`, so scoring doesn't depend on locator text.
 *
 *   golden:
 *     s2:
 *       - [ { type: fill, target: email-input, value: "{{EMAIL}}" },     # a nested list = any order
 *           { type: fill, target: password-input, value: "{{PASSWORD}}" } ]
 *       - { type: click, target: sign-in-button }                         # then this
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AssertKind } from "../trace/trace.schema.ts";

const Targets = z.union([z.string(), z.array(z.string()).min(1)]).transform((t) => (Array.isArray(t) ? t : [t]));

export const GoldenActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goto"), url: z.string() }),
  z.object({ type: z.literal("click"), target: Targets }),
  z.object({ type: z.literal("fill"), target: Targets, value: z.string() }),
  z.object({ type: z.literal("select"), target: Targets, option: z.string() }),
  z.object({ type: z.literal("check"), target: Targets, checked: z.boolean() }),
  z.object({ type: z.literal("press"), key: z.string(), target: Targets.optional() }),
  z.object({
    type: z.literal("assert"),
    /** Accepted assertion kinds; any if omitted. */
    kinds: z.array(AssertKind).optional(),
    target: Targets.optional(),
    expected: z.string().optional(),
  }),
]);
export type GoldenAction = z.infer<typeof GoldenActionSchema>;

/** A step's golden: groups in order; actions inside a group in any order. */
const GoldenStepSchema = z
  .array(z.union([GoldenActionSchema, z.array(GoldenActionSchema).min(1)]))
  .min(1)
  .transform((items) => items.map((i) => (Array.isArray(i) ? i : [i])));
export type GoldenStep = GoldenAction[][];

export const BenchSectionSchema = z.object({
  difficulty: z.number().int().min(1).max(3),
  tags: z.array(z.string()).default([]),
  golden: z.record(z.string(), GoldenStepSchema),
});

export interface BenchCase {
  id: string;
  path: string;
  name: string;
  difficulty: number;
  tags: string[];
  golden: Record<string, GoldenStep>;
}

export function loadCase(path: string): BenchCase {
  const abs = resolve(path);
  const raw = parseYaml(readFileSync(abs, "utf8")) as { name?: string; steps?: unknown[]; bench?: unknown };
  const parsed = BenchSectionSchema.safeParse(raw.bench);
  if (!parsed.success) throw new Error(`${abs}: invalid bench section:\n${z.prettifyError(parsed.error)}`);
  const stepIds = (raw.steps ?? []).map((_, i) => `s${i + 1}`);
  const goldenIds = Object.keys(parsed.data.golden);
  const missing = stepIds.filter((s) => !goldenIds.includes(s));
  const extra = goldenIds.filter((s) => !stepIds.includes(s));
  if (missing.length || extra.length) {
    throw new Error(`${abs}: golden must cover every step exactly (missing: ${missing.join(",") || "-"}, unknown: ${extra.join(",") || "-"})`);
  }
  const id = abs.replace(/\\/g, "/").split("/").pop()!.replace(/\.ya?ml$/, "");
  return { id, path: abs, name: raw.name ?? id, ...parsed.data };
}

// ---------- matching what the explorer did ----------

/** One action the explorer performed, reduced to what scoring needs. */
export interface ObservedAction {
  type: GoldenAction["type"];
  /** `data-bench-id` of the targeted element (null: none / not found). */
  benchId?: string | null;
  url?: string;
  value?: string;
  option?: string;
  checked?: boolean;
  key?: string;
  kind?: string;
  expected?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/["'“”]/g, "").replace(/\s+/g, " ").trim();

/** Loose text agreement for assertion texts: either contains the other. */
export function textAgrees(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
}

export function pathOf(url: string, baseURL: string): string {
  const p = new URL(url, baseURL).pathname;
  return p.length > 1 ? p.replace(/\/$/, "") : p;
}

export function matchAction(g: GoldenAction, o: ObservedAction, baseURL: string): boolean {
  if (g.type !== o.type) return false;
  const targetOk = (t?: string[]) => !t || (o.benchId != null && t.includes(o.benchId));
  switch (g.type) {
    case "goto":
      return o.url !== undefined && pathOf(o.url, baseURL) === pathOf(g.url, baseURL);
    case "click":
      return targetOk(g.target);
    case "fill":
      return targetOk(g.target) && (o.value ?? "").trim() === g.value.trim();
    case "select":
      return targetOk(g.target) && norm(o.option ?? "") === norm(g.option);
    case "check":
      return targetOk(g.target) && o.checked === g.checked;
    case "press":
      return targetOk(g.target) && norm(o.key ?? "") === norm(g.key);
    case "assert":
      if (g.kinds && !g.kinds.includes(o.kind as never)) return false;
      if (!targetOk(g.target)) return false;
      return !(g.expected && o.expected) || textAgrees(g.expected, o.expected);
  }
}

export function describeGolden(g: GoldenAction): string {
  const t = "target" in g && g.target ? ` ${g.target.join("|")}` : "";
  switch (g.type) {
    case "goto":
      return `goto ${g.url}`;
    case "fill":
      return `fill${t} = ${g.value}`;
    case "select":
      return `select${t} = ${g.option}`;
    case "check":
      return `check${t} = ${g.checked}`;
    case "press":
      return `press ${g.key}${t}`;
    case "assert":
      return `assert${g.kinds ? ` ${g.kinds.join("|")}` : ""}${t}${g.expected ? ` "${g.expected}"` : ""}`;
    default:
      return `${g.type}${t}`;
  }
}

export function describeObserved(o: ObservedAction): string {
  const t = o.benchId !== undefined ? ` ${o.benchId ?? "(element without bench id)"}` : "";
  switch (o.type) {
    case "goto":
      return `goto ${o.url}`;
    case "fill":
      return `fill${t} = ${o.value}`;
    case "select":
      return `select${t} = ${o.option}`;
    case "check":
      return `check${t} = ${o.checked}`;
    case "press":
      return `press ${o.key}${t}`;
    case "assert":
      return `assert ${o.kind}${t}${o.expected !== undefined ? ` "${o.expected}"` : ""}`;
    default:
      return `${o.type}${t}`;
  }
}

export type StepVerdict =
  | { ok: true }
  | { ok: false; reason: "missing" | "wrong" | "extra"; detail: string };

/** Do the observed actions of one step match its golden groups exactly? */
export function matchStep(groups: GoldenStep, observed: ObservedAction[], baseURL: string): StepVerdict {
  let i = 0;
  for (const group of groups) {
    const slice = observed.slice(i, i + group.length);
    const used = new Set<number>();
    for (const g of group) {
      const k = slice.findIndex((o, idx) => !used.has(idx) && matchAction(g, o, baseURL));
      if (k < 0) {
        if (slice.length < group.length && used.size === slice.length) {
          return { ok: false, reason: "missing", detail: `missing: ${describeGolden(g)}` };
        }
        const got = slice.filter((_, idx) => !used.has(idx)).map(describeObserved).join(", ") || "nothing";
        return { ok: false, reason: "wrong", detail: `expected ${describeGolden(g)}, got ${got}` };
      }
      used.add(k);
    }
    i += group.length;
  }
  if (observed.length > i) {
    return { ok: false, reason: "extra", detail: `extra actions: ${observed.slice(i).map(describeObserved).join(", ")}` };
  }
  return { ok: true };
}
