/**
 * The one place that knows how a snapshot ref becomes an element.
 *
 * Uses Playwright's `aria-ref=<ref>` selector. It is registered in Playwright's selector engines
 * (and used by Playwright's own MCP server) but is not in the typed public API, so it is isolated
 * here and covered by a test: an upgrade that breaks it fails loudly.
 */
import type { ElementHandle, Locator, Page } from "playwright";

export class RefError extends Error {}

export function refLocator(page: Page, ref: string): Locator {
  return page.locator(`aria-ref=${ref}`);
}

export async function resolveRef(page: Page, ref: string): Promise<ElementHandle<Element>> {
  const loc = refLocator(page, ref);
  const n = await loc.count().catch(() => 0);
  if (n !== 1) throw new RefError(`ref ${ref} does not point to an element on the current page`);
  const handle = await loc.elementHandle({ timeout: 2000 });
  if (!handle) throw new RefError(`ref ${ref} does not point to an element on the current page`);
  return handle;
}
