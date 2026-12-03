/**
 * Turns the element the model picked into a stable locator.
 *
 * A candidate is accepted only if it matches exactly one element AND that element is the one
 * the model chose. Unique-but-wrong is rejected.
 */
import type { ElementHandle, Page } from "playwright";
import { toPlaywright, type Locator } from "../trace/locator.ts";
import type { Fingerprint, Target } from "../trace/trace.schema.ts";
import type { Redactor } from "../redact.ts";
import { refLocator } from "./refs.ts";
import { ancestors, describe, parseAriaSnapshot, type SnapNode } from "./snapshot.ts";

/** Roles that make useful containers when they have a name. */
const CONTAINER_ROLES = new Set([
  "dialog", "alertdialog", "form", "listitem", "region", "navigation", "main", "banner",
  "contentinfo", "complementary", "group", "table", "list", "tabpanel", "menu", "listbox", "article",
]);
/** Roles that never make a useful role locator. */
const NO_ROLE_LOCATOR = new Set(["generic", "text", "none", "presentation", "paragraph"]);

const MAX_TEXT = 80;
const MAX_ALTERNATES = 3;

export interface SynthesisOptions {
  testIdAttribute: string;
  forAssertion?: boolean;
}

interface DomInfo {
  tag: string;
  testId: string | null;
  attrs: Record<string, string>;
  labels: string[];
  placeholder: string | null;
  text: string;
}

export class LocatorError extends Error {}

/** Role and full accessible name from Playwright's default-mode snapshot of just this element. */
async function roleAndName(page: Page, ref: string): Promise<{ role?: string; name?: string }> {
  const yaml = await refLocator(page, ref).ariaSnapshot({ timeout: 2000 }).catch(() => "");
  const first = parseAriaSnapshot(yaml)[0];
  if (!first || first.role === "text") return {};
  return { role: first.role, name: first.name };
}

async function domInfo(handle: ElementHandle<Element>, testIdAttribute: string): Promise<DomInfo> {
  return handle.evaluate((el, testIdAttr) => {
    const keep = ["id", "name", "type", "href", "aria-label", "autocomplete", "title", "alt", "role"];
    const attrs: Record<string, string> = {};
    for (const a of keep) {
      const v = el.getAttribute(a);
      if (v !== null && v !== "") attrs[a] = v;
    }
    const tid = el.getAttribute(testIdAttr);
    if (tid) attrs[testIdAttr] = tid;
    const labels =
      "labels" in el && (el as HTMLInputElement).labels
        ? Array.from((el as HTMLInputElement).labels!).map((l) => (l.textContent ?? "").trim()).filter(Boolean)
        : [];
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? "").trim();
    return {
      tag: el.tagName.toLowerCase(),
      testId: tid,
      attrs,
      labels,
      placeholder: el.getAttribute("placeholder"),
      text,
    };
  }, testIdAttribute);
}

/**
 * Candidates that don't need a container, in priority order.
 * For assertions, an unnamed role (`getByRole('status')`) beats the element's own text: locating
 * the element by the very text being asserted would make the check say little.
 */
function baseCandidates(info: DomInfo, role?: string, name?: string, forAssertion = false): Locator[] {
  const out: Locator[] = [];
  if (info.testId) out.push({ kind: "testid", value: info.testId });
  const roleOk = role && !NO_ROLE_LOCATOR.has(role);
  if (roleOk && name) out.push({ kind: "role", role, name, exact: true });
  for (const l of info.labels) out.push({ kind: "label", text: l, exact: true });
  if (info.placeholder) out.push({ kind: "placeholder", text: info.placeholder, exact: true });
  const text: Locator | undefined =
    info.text && info.text.length <= MAX_TEXT && !info.text.includes("\n")
      ? { kind: "text", text: info.text, exact: true }
      : undefined;
  const bareRole: Locator | undefined = roleOk && !name ? { kind: "role", role } : undefined;
  for (const c of forAssertion ? [bareRole, text] : [text, bareRole]) if (c) out.push(c);
  return out;
}

/** Containers from the snapshot tree, nearest first. Rows are unnamed in AI mode: use the first cell's text. */
function containerCandidates(node: SnapNode): Locator[] {
  const out: Locator[] = [];
  for (const a of ancestors(node)) {
    if (a.role === "row") {
      const firstCell = a.children.find((c) => (c.role === "cell" || c.role === "gridcell") && (c.name || c.value));
      const text = firstCell?.name ?? firstCell?.value;
      if (text) out.push({ kind: "role", role: "row", name: text, exact: false });
    } else if (a.name && CONTAINER_ROLES.has(a.role)) {
      out.push({ kind: "role", role: a.role, name: a.name, exact: true });
    }
  }
  return out;
}

/**
 * The locator matches exactly one element, and it is the target. With `textChild`, an element
 * inside the target that holds all of the target's visible text counts too: a wrapper like
 * `<div onclick><i class="icon"></i><div>OPEN FORMULATION</div></div>` is found by its text on
 * the inner div, and clicking or checking that div is clicking or checking the wrapper.
 */
async function isExactly(page: Page, loc: Locator, handle: ElementHandle<Element>, textChild = false): Promise<boolean> {
  const pw = toPlaywright(page, loc);
  if ((await pw.count()) !== 1) return false;
  return pw.evaluate(
    (el, [target, textChild]) => {
      if (el === target) return true;
      if (!textChild || !target.contains(el)) return false;
      const visible = (e: Element) => ((e as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
      const text = visible(target);
      return text !== "" && visible(el) === text;
    },
    [handle, textChild] as const,
  );
}

/**
 * Builds a verified target for the element behind `ref`.
 * `node` is that element in the snapshot the model saw (for ancestors and fingerprint).
 */
export async function synthesizeTarget(
  page: Page,
  ref: string,
  node: SnapNode,
  handle: ElementHandle<Element>,
  redactor: Redactor,
  opts: SynthesisOptions,
): Promise<Target> {
  // An inert / aria-hidden element (typically the page behind a modal) can't be acted on, and role
  // locators can't even see it: say so instead of failing later with a vaguer error.
  if (!opts.forAssertion) {
    const shut = await handle.evaluate((el) => el.closest('[inert], [aria-hidden="true"]') !== null).catch(() => false);
    if (shut) {
      throw new LocatorError(
        `${describe(node)} [ref=${ref}] is inert or hidden from assistive technology ` +
          `(probably behind an open dialog); deal with the dialog first`,
      );
    }
  }
  const [{ role, name }, info] = await Promise.all([roleAndName(page, ref), domInfo(handle, opts.testIdAttribute)]);
  const base = baseCandidates(info, role ?? node.role, name ?? node.name, opts.forAssertion);
  // A plain wrapper (no role worth a locator) may be found through the child that holds its text.
  const textChild = NO_ROLE_LOCATOR.has(role ?? node.role);

  const accepted: Locator[] = [];
  for (const c of base) {
    if (await isExactly(page, c, handle, textChild)) accepted.push(c);
    if (accepted.length > MAX_ALTERNATES) break;
  }

  let fragile = false;
  if (accepted.length === 0) {
    // Scoped: a unique container + a candidate inside it.
    const inner = base.filter((c) => c.kind !== "testid");
    outer: for (const container of containerCandidates(node)) {
      if ((await toPlaywright(page, container).count()) !== 1) continue;
      for (const i of inner) {
        const c: Locator = { kind: "within", container, inner: i };
        if (await isExactly(page, c, handle, textChild)) {
          accepted.push(c);
          if (accepted.length > MAX_ALTERNATES) break outer;
        }
      }
    }
  }

  if (accepted.length === 0) {
    // Last resort: position among the matches of the best candidate.
    for (const c of base) {
      const index = await toPlaywright(page, c).evaluateAll((els, t) => (els as Element[]).indexOf(t), handle);
      if (index >= 0) {
        accepted.push({ kind: "nth", base: c, index });
        fragile = true;
        break;
      }
    }
  }

  if (accepted.length === 0) {
    throw new LocatorError(`could not build a stable locator for ${ref} (${describe(node)})`);
  }

  const fingerprint: Fingerprint = {
    tag: info.tag,
    role: role ?? node.role,
    name: name ?? node.name,
    attrs: info.attrs,
    ancestors: ancestors(node)
      .filter((a) => a.name || a.role === "row" || CONTAINER_ROLES.has(a.role))
      .map((a) => describe(a)),
    text: info.text ? info.text.slice(0, 200) : undefined,
  };

  return redactor.redactDeep({
    locator: accepted[0]!,
    alternates: accepted.slice(1, 1 + MAX_ALTERNATES),
    fragile,
    fingerprint,
  });
}

/** Target for a text assertion with no element ref: the text itself. */
export async function textTarget(page: Page, text: string, timeout = 5000): Promise<Target> {
  const loc: Locator = { kind: "text", text };
  // The text may still be on its way (slow pages): wait for it like an assertion would.
  await toPlaywright(page, loc).first().waitFor({ state: "attached", timeout }).catch(() => {});
  const n = await toPlaywright(page, loc).count();
  if (n === 0) throw new LocatorError(`no element contains the text ${JSON.stringify(text)}`);
  return n === 1
    ? { locator: loc, alternates: [], fragile: false }
    : { locator: { kind: "nth", base: loc, index: 0 }, alternates: [], fragile: false };
}
