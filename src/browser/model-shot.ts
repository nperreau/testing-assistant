/**
 * Screenshots for vision models. The page text the model gets goes through the Redactor; pixels
 * can't, so anything that shows a secret is masked before the shot is taken: password fields,
 * fields whose value holds a variable's value, and elements whose text holds one.
 *
 * Fails closed: if the page can't be checked for secrets (or the shot fails), there is no shot.
 * What can't be checked: text drawn in a canvas or an image, and closed shadow roots.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import type { ChatImage } from "../llm/types.ts";
import type { Redactor } from "../redact.ts";

const MASK_ATTR = "data-explorer-mask";

/** JPEG quality: enough to read the page's text, small enough to send every turn. */
const QUALITY = 70;

/**
 * The visible part of the page as the model may see it, saved as `<name>.jpg` in `dir` when one
 * is given. Undefined when it couldn't be taken safely.
 */
export async function screenshotForModel(page: Page, redactor: Redactor, dir: string | undefined, name: string): Promise<ChatImage | undefined> {
  const secrets = redactor.secrets();
  const frames = page.frames();
  let image: Buffer;
  try {
    // Every frame is checked; one that can't be (cross-origin and gone, say) means no shot.
    await Promise.all(frames.map((f) => f.evaluate(`(${MARK_SECRETS})(${JSON.stringify({ secrets, attr: MASK_ATTR })})`)));
    image = await page.screenshot({
      type: "jpeg",
      quality: QUALITY,
      timeout: 5000,
      mask: frames.map((f) => f.locator(`[${MASK_ATTR}]`)),
      maskColor: "#808080",
    });
  } catch {
    return undefined;
  } finally {
    await Promise.all(frames.map((f) => f.evaluate(`(${UNMARK})(${JSON.stringify(MASK_ATTR)})`).catch(() => {})));
  }
  let file: string | undefined;
  if (dir) {
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${name}.jpg`), image);
      file = `${name}.jpg`;
    } catch {
      // The model still gets it; only the run's record of it is missing.
    }
  }
  return { mediaType: "image/jpeg", data: image.toString("base64"), ...(file ? { file } : {}) };
}

/*
 * The in-page parts are strings: tsx/esbuild would wrap named inner functions in a `__name`
 * helper that doesn't exist in the page.
 */

/** In the page: tags what shows a secret, open shadow roots included. */
const MARK_SECRETS = `({ secrets, attr }) => {
  const has = (t) => !!t && secrets.some((s) => t.includes(s));
  const visit = (root) => {
    for (const f of root.querySelectorAll("input, textarea, select")) {
      if ((f.type === "password" && f.value) || has(f.value) || has(f.placeholder)) f.setAttribute(attr, "");
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (has(n.nodeValue)) n.parentElement?.setAttribute(attr, "");
    }
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit(document);
}`;

/** In the page: takes the tags away again. */
const UNMARK = `(attr) => {
  const visit = (root) => {
    for (const el of root.querySelectorAll("[" + attr + "]")) el.removeAttribute(attr);
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit(document);
}`;
