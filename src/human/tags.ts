/**
 * Marks each element of a snapshot with its ref, so code in the page (the capture overlay) can
 * tell which ref the person is pointing at. Playwright keeps its own ref → element map out of the
 * page's reach; this is the way back.
 *
 * The mark is a JavaScript property, not an attribute: the page's CSS and selectors can't see it,
 * and neither can locators. Each tagging has a generation number; marks from an older one (an
 * element that left the snapshot) don't count.
 */
import type { Page } from "playwright";
import type { Snapshot } from "../browser/snapshot.ts";
import { refLocator } from "../browser/refs.ts";

/** Property on each marked element: `{ ref, gen, role }`. */
export const TAG_PROP = "__explorerRef";
/** Property on `window`: the generation that counts. */
export const GEN_PROP = "__explorerRefGen";

/** Lookups in flight at once: a page with many elements is tagged in a few round trips' time. */
const PARALLEL = 32;

let generation = 0;

export interface TagResult {
  gen: number;
  tagged: number;
  /** Refs whose element couldn't be marked (gone, or in a frame that isn't supported). */
  missed: number;
}

export async function tagRefs(page: Page, snap: Snapshot): Promise<TagResult> {
  const gen = ++generation;
  const refs = [...snap.byRef.entries()];
  let tagged = 0;
  for (let i = 0; i < refs.length; i += PARALLEL) {
    const results = await Promise.all(
      refs.slice(i, i + PARALLEL).map(([ref, node]) =>
        refLocator(page, ref)
          .evaluate(
            (el, a) => {
              (el as unknown as Record<string, unknown>)[a.prop] = { ref: a.ref, gen: a.gen, role: a.role };
            },
            { ref, gen, role: node.role, prop: TAG_PROP },
            { timeout: 1000 },
          )
          .then(() => true, () => false),
      ),
    );
    tagged += results.filter(Boolean).length;
  }
  // Set last: until now, the previous marks were still the ones that counted.
  await page.evaluate((a) => {
    (window as unknown as Record<string, unknown>)[a.prop] = a.gen;
  }, { gen, prop: GEN_PROP });
  return { gen, tagged, missed: refs.length - tagged };
}

/** Roles a person means to use when pointing anywhere inside them (at an icon in a button, say). */
export const CONTROL_ROLES = [
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem",
  "checkbox", "radio", "switch", "textbox", "searchbox", "spinbutton", "combobox", "slider",
];

/**
 * The marked element the person means when pointing at `el`, as `{ el, ref, role }`: the nearest
 * marked element going up (out of shadow roots too), unless it sits inside a control (a button,
 * a link, a field…): then the control. A label stands for its control: pointing at "Email
 * notifications" means the checkbox. Undefined: nothing marked there.
 * Runs in the page (a source string: the overlay embeds it, and no eval is needed).
 */
export const targetForElementSource = `(el) => {
  const gen = window[${JSON.stringify(GEN_PROP)}];
  const controls = ${JSON.stringify(CONTROL_ROLES)};
  const tagOf = (e) => {
    const t = e && e[${JSON.stringify(TAG_PROP)}];
    return t && t.gen === gen ? { el: e, ref: t.ref, role: t.role } : undefined;
  };
  const label = el && el.closest ? el.closest("label") : null;
  if (label && label.control && tagOf(label.control)) return tagOf(label.control);
  let nearest;
  let cur = el;
  while (cur) {
    const t = tagOf(cur);
    if (t && controls.includes(t.role)) return t;
    if (t && !nearest) nearest = t;
    if (cur.parentElement) cur = cur.parentElement;
    else {
      const root = cur.getRootNode && cur.getRootNode();
      cur = root && root.host ? root.host : null;
    }
  }
  return nearest;
}`;

/** The ref behind the element at a point of the viewport (CSS pixels), if any. */
export async function refAtPoint(page: Page, x: number, y: number): Promise<string | undefined> {
  // A string, not eval in the page: pages with a strict Content-Security-Policy forbid eval.
  const r = await page.evaluate<string | null>(`((${targetForElementSource})(document.elementFromPoint(${x}, ${y})) || {}).ref ?? null`);
  return r ?? undefined;
}
