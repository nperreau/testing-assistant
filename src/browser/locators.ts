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

async function isExactly(page: Page, loc: Locator, handle: ElementHandle<Element>): Promise<boolean> {
  const pw = toPlaywright(page, loc);
  if ((await pw.count()) !== 1) return false;
  return pw.evaluate((el, target) => el === target, handle);
}

/**
 * A plain wrapper is best found by its label, and the label sits in a child: a launch-pad tile
 * `<div onclick><i class="icon"></i><div>OPEN FORMULATION</div></div>` (Opcenter) is found by
 * `getByText` on the inner div, never on the tile itself. So for a wrapper (no role worth a
 * locator), target the deepest child that holds all of its visible text instead: clicking or
 * checking that child is clicking or checking the wrapper. Undefined: keep the picked element.
 */
async function retarget(picked: ElementHandle<Element>, role: string): Promise<ElementHandle<Element> | undefined> {
  if (!NO_ROLE_LOCATOR.has(role)) return undefined;
  // No named inner functions here: tsx wraps them in `__name()`, which doesn't exist in the page.
  const found = await picked.evaluateHandle((el) => {
    const text = ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text) return null;
    let cur: Element = el;
    for (;;) {
      const next = Array.from(cur.children).find((c) => ((c as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim() === text);
      if (!next) return cur === el ? null : cur;
      cur = next;
    }
  });
  const child = found.asElement();
  if (!child) await found.dispose();
  return child ?? undefined;
}

interface ShutState {
  /** Under `inert`: clicks and typing don't reach it. */
  inert: boolean;
  /** Under `aria-hidden="true"`: role locators can't see it, but it can be acted on. */
  hidden: boolean;
  /** A visible dialog that doesn't contain it is open. */
  dialogOpen: boolean;
  /** It is drawn on the page (not display:none / visibility:hidden, has a size). */
  visible: boolean;
}

/** How long a page may take to give the page back after a dialog closes (its closing animation). */
const UNSHUT_WAIT_MS = 2000;

async function shutState(el: ElementHandle<Element>): Promise<ShutState> {
  return el
    .evaluate((e) => {
      const inert = e.closest("[inert]") !== null;
      const hidden = e.closest('[aria-hidden="true"]') !== null;
      let dialogOpen = false;
      if (inert || hidden) {
        for (const d of Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'))) {
          if (d.contains(e) || d.closest('[inert], [aria-hidden="true"]')) continue;
          const r = d.getBoundingClientRect();
          if (d.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && r.width * r.height > 0) {
            dialogOpen = true;
            break;
          }
        }
      }
      const r = e.getBoundingClientRect();
      const visible = e.checkVisibility({ visibilityProperty: true }) && r.width * r.height > 0;
      return { inert, hidden, dialogOpen, visible };
    })
    .catch(() => ({ inert: false, hidden: false, dialogOpen: false, visible: true }));
}

/**
 * An element behind an open modal can't be acted on, and role locators can't even see it: say so
 * instead of failing later with a vaguer error. But a page often gives itself back only once the
 * dialog's closing animation ends, and some leave `aria-hidden` on a visible part for good: so
 * wait a little for it to clear, refuse only while a dialog is really open or the element is
 * inert, and otherwise go on (aria-hidden alone doesn't stop a click; other locators find it).
 * Hidden and no longer drawn means what held it closed (a dropdown list): say that instead.
 */
async function checkNotShut(picked: ElementHandle<Element>, node: SnapNode, ref: string): Promise<void> {
  let s = await shutState(picked);
  const until = Date.now() + UNSHUT_WAIT_MS;
  while ((s.inert || s.hidden) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    s = await shutState(picked);
  }
  // Hidden away rather than behind something: what it was in (a dropdown list, a menu) has closed.
  if ((s.inert || s.hidden) && !s.visible) {
    throw new LocatorError(
      `${describe(node)} [ref=${ref}] is no longer shown: the list or menu it was in has closed. ` +
        `Open it again, then pick it`,
    );
  }
  if (s.dialogOpen) {
    throw new LocatorError(
      `${describe(node)} [ref=${ref}] is inert or hidden from assistive technology ` +
        `(probably behind an open dialog); deal with the dialog first`,
    );
  }
  if (s.inert) {
    throw new LocatorError(`${describe(node)} [ref=${ref}] is inert: the page doesn't let clicks or typing reach it right now`);
  }
}

/**
 * Builds a verified target for the element behind `ref`.
 * `node` is that element in the snapshot the model saw (for ancestors and fingerprint).
 */
export async function synthesizeTarget(
  page: Page,
  ref: string,
  node: SnapNode,
  picked: ElementHandle<Element>,
  redactor: Redactor,
  opts: SynthesisOptions,
): Promise<Target> {
  if (!opts.forAssertion) await checkNotShut(picked, node, ref);
  const { role, name } = await roleAndName(page, ref);
  const child = await retarget(picked, role ?? node.role);
  try {
    return await locate(page, ref, node, child ?? picked, role, name, redactor, opts);
  } finally {
    await child?.dispose();
  }
}

/** Candidates for `handle`, kept only if they find exactly that element. */
async function locate(
  page: Page,
  ref: string,
  node: SnapNode,
  handle: ElementHandle<Element>,
  role: string | undefined,
  name: string | undefined,
  redactor: Redactor,
  opts: SynthesisOptions,
): Promise<Target> {
  const info = await domInfo(handle, opts.testIdAttribute);
  const base = baseCandidates(info, role ?? node.role, name ?? node.name, opts.forAssertion);

  const accepted: Locator[] = [];
  for (const c of base) {
    if (await isExactly(page, c, handle)) accepted.push(c);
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
        if (await isExactly(page, c, handle)) {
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
