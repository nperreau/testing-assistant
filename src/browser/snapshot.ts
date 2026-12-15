/**
 * Page snapshot built on Playwright's own accessibility snapshot:
 * `page.ariaSnapshot({ mode: "ai", boxes: true })` → parse → redact / compact / trim → text for the model.
 *
 * Example input line:  `- textbox "Email" [ref=e6] [box=320,119,177,21]: alice@example.com`
 */
import type { Page } from "playwright";
import { parse as parseYaml } from "yaml";
import type { Redactor } from "../redact.ts";
import { refLocator } from "./refs.ts";

export interface SnapNode {
  role: string;
  name?: string;
  ref?: string;
  /** `[level=1]` → { level: "1" }, `[checked]` → { checked: "true" }. Excludes ref and box. */
  attrs: Record<string, string>;
  box?: { x: number; y: number; w: number; h: number };
  /** Text after the colon, e.g. an input's value or a paragraph's text. */
  value?: string;
  /** Pseudo-properties such as `/url`. */
  props: Record<string, string>;
  children: SnapNode[];
  parent?: SnapNode;
}

export interface Snapshot {
  url: string;
  title: string;
  roots: SnapNode[];
  byRef: Map<string, SnapNode>;
}

// ---------- parsing ----------

export interface Head {
  role: string;
  name?: string;
  attrs: Record<string, string>;
}

/** Parses `button "Sign in" [ref=e10] [box=…]` into role, name and attributes. */
export function parseHead(head: string): Head {
  let i = 0;
  const s = head.trim();
  const roleMatch = /^[^\s"[]+/.exec(s);
  if (!roleMatch) throw new Error(`cannot parse snapshot line: ${head}`);
  const role = roleMatch[0];
  i = role.length;
  let name: string | undefined;
  const attrs: Record<string, string> = {};

  while (i < s.length) {
    if (s[i] === " ") {
      i++;
      continue;
    }
    if (s[i] === '"') {
      // JSON-style quoted string with escapes.
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      name = JSON.parse(s.slice(i, j + 1)) as string;
      i = j + 1;
      continue;
    }
    if (s[i] === "[") {
      const j = s.indexOf("]", i);
      if (j < 0) break;
      const body = s.slice(i + 1, j);
      const eq = body.indexOf("=");
      if (eq < 0) attrs[body] = "true";
      else attrs[body.slice(0, eq)] = body.slice(eq + 1);
      i = j + 1;
      continue;
    }
    // Unknown token (e.g. a regex name in a template); skip to next space.
    const sp = s.indexOf(" ", i);
    i = sp < 0 ? s.length : sp;
  }
  return { role, name, attrs };
}

function toNode(item: unknown, parent?: SnapNode): SnapNode | { prop: [string, string] } | undefined {
  let head: string;
  let body: unknown;
  if (typeof item === "string") {
    head = item;
  } else if (item && typeof item === "object" && !Array.isArray(item)) {
    const entries = Object.entries(item as Record<string, unknown>);
    if (entries.length !== 1) return undefined;
    [head, body] = entries[0]!;
    if (head.startsWith("/")) return { prop: [head, String(body ?? "")] };
  } else {
    return undefined;
  }

  const h = parseHead(head);
  const { ref, box, ...attrs } = h.attrs;
  const node: SnapNode = { role: h.role, name: h.name, ref, attrs, props: {}, children: [], parent };
  if (box) {
    const [x, y, w, hh] = box.split(",").map(Number);
    node.box = { x: x!, y: y!, w: w!, h: hh! };
  }
  if (Array.isArray(body)) {
    for (const child of body) {
      const c = toNode(child, node);
      if (!c) continue;
      if ("prop" in c) node.props[c.prop[0]] = c.prop[1];
      else node.children.push(c);
    }
  } else if (body !== undefined && body !== null) {
    node.value = String(body);
  }
  return node;
}

export function parseAriaSnapshot(yaml: string): SnapNode[] {
  const doc = parseYaml(yaml) as unknown;
  if (!Array.isArray(doc)) return [];
  const roots: SnapNode[] = [];
  for (const item of doc) {
    const n = toNode(item);
    if (n && !("prop" in n)) roots.push(n);
  }
  return roots;
}

export function* walk(nodes: SnapNode[]): Generator<SnapNode> {
  for (const n of nodes) {
    yield n;
    yield* walk(n.children);
  }
}

export function indexByRef(roots: SnapNode[]): Map<string, SnapNode> {
  const m = new Map<string, SnapNode>();
  for (const n of walk(roots)) if (n.ref) m.set(n.ref, n);
  return m;
}

export function ancestors(node: SnapNode): SnapNode[] {
  const out: SnapNode[] = [];
  for (let p = node.parent; p; p = p.parent) out.push(p);
  return out;
}

export function isInIframe(node: SnapNode): boolean {
  return ancestors(node).some((a) => a.role === "iframe");
}

/** How far an iframe's page starts inside the iframe's box: its border plus its padding. */
export type FrameInsets = Map<string, { x: number; y: number }>;

/**
 * Playwright gives the boxes of an iframe's contents in that iframe's own coordinates (its top-left
 * corner is 0,0). Moves them onto the main page by adding where each iframe's page starts, nested
 * iframes included. Inside an iframe without a box nothing is known about where things are, so
 * those boxes are dropped (the node then counts as where its nearest boxed ancestor is).
 */
export function placeFrameBoxes(roots: SnapNode[], insets: FrameInsets): void {
  const place = (nodes: SnapNode[], dx: number, dy: number, known: boolean): void => {
    for (const n of nodes) {
      // Where the node is in the coordinates it came with: those of the frame it is in.
      const own = n.box && { ...n.box };
      if (n.box) {
        if (known) n.box = { ...n.box, x: n.box.x + dx, y: n.box.y + dy };
        else delete n.box;
      }
      if (n.role === "iframe") {
        const inset = (n.ref && insets.get(n.ref)) || { x: 0, y: 0 };
        if (own && known) place(n.children, dx + own.x + inset.x, dy + own.y + inset.y, true);
        else place(n.children, 0, 0, false);
      } else {
        place(n.children, dx, dy, known);
      }
    }
  };
  place(roots, 0, 0, true);
}

async function frameInsets(page: Page, roots: SnapNode[]): Promise<FrameInsets> {
  const insets: FrameInsets = new Map();
  const frames = [...walk(roots)].filter((n) => n.role === "iframe" && n.ref && n.box);
  await Promise.all(
    frames.map(async (n) => {
      const inset = await refLocator(page, n.ref!)
        .evaluate(
          (el) => {
            const cs = getComputedStyle(el);
            return { x: el.clientLeft + parseFloat(cs.paddingLeft), y: el.clientTop + parseFloat(cs.paddingTop) };
          },
          undefined,
          { timeout: 2000 },
        )
        .catch(() => undefined);
      if (inset && Number.isFinite(inset.x) && Number.isFinite(inset.y)) insets.set(n.ref!, inset);
    }),
  );
  return insets;
}

/** `button "Sign in"`, used for fingerprints, observed diffs and messages. */
export function describe(node: Pick<SnapNode, "role" | "name" | "value">): string {
  const label = node.name ?? (node.value && node.value.length <= 60 ? node.value : undefined);
  return label !== undefined ? `${node.role} ${JSON.stringify(label)}` : node.role;
}

// ---------- capture ----------

export async function takeSnapshot(page: Page, redactor: Redactor): Promise<Snapshot> {
  // Whatever is typed into a password field right now is secret, even if it isn't a known variable.
  const passwords = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]"))
        .map((i) => i.value)
        .filter(Boolean),
    )
    .catch(() => [] as string[]);
  for (const p of passwords) redactor.add(p);

  const yaml = await page.ariaSnapshot({ mode: "ai", boxes: true });
  const roots = parseAriaSnapshot(yaml);
  placeFrameBoxes(roots, await frameInsets(page, roots));

  // The AI snapshot doesn't say whether a dialog is modal. A cookie banner with role="dialog"
  // must not hide the page, so ask the DOM: native modal <dialog>, aria-modal="true", or a page
  // whose every other visible part is inert / aria-hidden (what OOUI, e.g. Wikipedia, does).
  for (const n of walk(roots)) {
    if (!DIALOG_ROLES.has(n.role) || !n.ref) continue;
    const modal = await refLocator(page, n.ref)
      .evaluate(
        (el) => {
          if (el.matches(":modal") || el.getAttribute("aria-modal") === "true") return true;
          // No named inner functions here: tsx wraps them in `__name()`, which doesn't exist in the page.
          const SHUT = '[inert], [aria-hidden="true"]';
          if (el.closest(SHUT)) return false;
          // Every visible sibling of the dialog and of its ancestors must be shut, and at least one must exist.
          let shutSiblings = 0;
          for (let a: Element = el; a.parentElement && a !== document.body; a = a.parentElement) {
            for (const s of Array.from(a.parentElement.children)) {
              if (s === a) continue;
              const r = s.getBoundingClientRect();
              if (!s.checkVisibility({ visibilityProperty: true }) || r.width * r.height === 0) continue;
              if (!s.closest(SHUT)) return false;
              shutSiblings++;
            }
          }
          return shutSiblings > 0;
        },
        undefined,
        { timeout: 2000 },
      )
      .catch(() => false);
    if (modal) n.attrs.modal = "true";
  }
  for (const n of walk(roots)) {
    if (n.name !== undefined) n.name = redactor.redact(n.name);
    if (n.value !== undefined) n.value = redactor.redact(n.value);
  }
  return { url: redactor.redact(page.url()), title: redactor.redact(await page.title()), roots, byRef: indexByRef(roots) };
}

// ---------- rendering for the model ----------

export interface RenderOptions {
  /** Drop unnamed `generic` wrappers, `/url` lines and `[cursor=pointer]`. */
  compact: boolean;
  /** Rough budget in tokens (chars / 4). */
  maxTokens: number;
  viewport?: { width: number; height: number } | null;
}

const DIALOG_ROLES = new Set(["dialog", "alertdialog"]);

const CHECKABLE = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);

function renderLines(nodes: SnapNode[], opts: RenderOptions, depth: number, keep: (n: SnapNode) => boolean): string[] {
  const lines: string[] = [];
  for (const n of nodes) {
    if (!keep(n)) continue;
    const unwrap = opts.compact && n.role === "generic" && n.name === undefined && n.value === undefined;
    if (unwrap) {
      lines.push(...renderLines(n.children, opts, depth, keep));
      continue;
    }
    let head = n.role;
    if (n.name !== undefined) head += ` ${JSON.stringify(n.name)}`;
    for (const [k, v] of Object.entries(n.attrs)) {
      if (opts.compact && k === "cursor") continue;
      // Playwright's [active] is the focused element; models read it as "on" (seen: Qwen3.5-9B
      // took an unticked, focused checkbox for ticked and clicked it again).
      const name = opts.compact && k === "active" ? "focused" : k;
      head += v === "true" ? ` [${name}]` : ` [${name}=${v}]`;
    }
    // A box with no [checked] is unticked; say so rather than leave the model to infer it.
    if (opts.compact && CHECKABLE.has(n.role) && n.attrs.checked === undefined) head += " [unchecked]";
    if (n.ref) head += ` [ref=${n.ref}]`;
    const indent = "  ".repeat(depth);
    const value = n.value !== undefined ? `: ${n.value}` : "";
    lines.push(`${indent}- ${head}${value}`);
    if (!opts.compact) {
      for (const [k, v] of Object.entries(n.props)) lines.push(`${indent}  - ${k}: ${v}`);
    }
    lines.push(...renderLines(n.children, opts, depth + 1, keep));
  }
  return lines;
}

/**
 * Nodes without a box (text runs) are where their nearest boxed ancestor is. Treating them as
 * always visible would keep every off-screen paragraph that contains text, i.e. most of a long page.
 * Inside an iframe, only what is within the iframe's box shows (the rest is scrolled away in it).
 */
function inViewport(n: SnapNode, vp: { width: number; height: number }): boolean {
  let b: SnapNode | undefined = n;
  while (b && !b.box) b = b.parent;
  if (!b?.box) return true;
  const overlaps = (r: NonNullable<SnapNode["box"]>, x: number, y: number, w: number, h: number) =>
    r.y < y + h && r.y + r.h > y && r.x < x + w && r.x + r.w > x;
  const box = b.box;
  if (!overlaps(box, 0, 0, vp.width, vp.height)) return false;
  for (const a of ancestors(b)) if (a.role === "iframe" && a.box && !overlaps(box, a.box.x, a.box.y, a.box.w, a.box.h)) return false;
  return true;
}

/** How much of the page the model did not get. */
export interface RenderInfo {
  /** Lines of the page (or of the open modal) before any trimming. */
  totalLines: number;
  /** Lines left out because they are outside the visible part of the page. */
  offscreenLines: number;
  /** Lines cut at the end to fit the budget: the model can't see or use them at all. */
  cutLines: number;
}

/** Text of the snapshot as the model sees it: no boxes, redacted already, trimmed to budget. */
export function renderSnapshot(snap: Snapshot, opts: RenderOptions): string {
  return renderSnapshotWithInfo(snap, opts).text;
}

export function renderSnapshotWithInfo(snap: Snapshot, opts: RenderOptions): { text: string; info: RenderInfo } {
  const maxChars = opts.maxTokens * 4;
  const notes: string[] = [];

  // 1. An open modal dialog: only its contents (the rest of the page is inert).
  let roots = snap.roots;
  const modals = [...walk(snap.roots)].filter((n) => DIALOG_ROLES.has(n.role) && n.attrs.modal === "true");
  if (modals.length) {
    roots = modals;
    notes.push("# A modal dialog is open: only the dialog is shown.");
  }

  let lines = renderLines(roots, opts, 0, () => true);
  const info: RenderInfo = { totalLines: lines.length, offscreenLines: 0, cutLines: 0 };

  // 2. Over budget: keep only what is inside the viewport (plus ancestors of kept nodes).
  if (lines.join("\n").length > maxChars && opts.viewport) {
    const vp = opts.viewport;
    const keepSet = new Set<SnapNode>();
    for (const n of walk(roots)) {
      if (inViewport(n, vp)) {
        keepSet.add(n);
        for (const a of ancestors(n)) keepSet.add(a);
      }
    }
    const reduced = renderLines(roots, opts, 0, (n) => keepSet.has(n));
    if (reduced.length < lines.length) {
      info.offscreenLines = lines.length - reduced.length;
      notes.push(`# Only elements in the visible part of the page are shown (${info.offscreenLines} lines hidden).`);
      lines = reduced;
    }
  }

  // 3. Still over budget: cut.
  let out = lines.join("\n");
  if (out.length > maxChars) {
    let used = 0;
    let kept = 0;
    for (const l of lines) {
      if (used + l.length + 1 > maxChars) break;
      used += l.length + 1;
      kept++;
    }
    info.cutLines = lines.length - kept;
    out = lines.slice(0, kept).join("\n") + `\n# … ${info.cutLines} more lines not shown`;
  }
  return { text: [...notes, out].join("\n"), info };
}
