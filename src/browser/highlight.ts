/**
 * Where an action's element is on screen, so the UI can draw a box over it on the screenshot.
 * Measuring only reads the page: nothing is drawn into the site itself.
 */
import type { Locator, Page } from "playwright";
import type { Target, TraceAction } from "../trace/trace.schema.ts";

/** A rectangle as fractions (0–1) of the viewport, so it fits the screenshot at any size. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A screenshot and the box of the action's element on it. */
export interface Highlight {
  /** File name of the screenshot the box belongs to. */
  screenshot: string;
  box: Box;
  /** The viewport in CSS pixels: the screenshot's aspect ratio. */
  viewport: { width: number; height: number };
  /** "before" when the element was gone after the action (a click that left the page): the shot is from just before it. */
  moment: "before" | "after";
}

/** How long to look for the element: it is either there already or the box is skipped. */
const MEASURE_TIMEOUT_MS = 500;

/** The element worth boxing, or nothing (goto, a key press on the page, url and hidden checks). */
export function highlightTarget(action: TraceAction): Target | undefined {
  switch (action.type) {
    case "click":
    case "fill":
    case "select":
    case "check":
      return action.target;
    case "press":
      return action.target;
    case "assert":
      return action.kind === "url" || action.kind === "hidden" ? undefined : action.target;
    default:
      return undefined;
  }
}

/** Clips a box in CSS pixels to the viewport and turns it into fractions; nothing if no part of it shows. */
export function normalizeBox(
  box: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): Box | undefined {
  if (viewport.width <= 0 || viewport.height <= 0) return undefined;
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(viewport.width, box.x + box.width);
  const bottom = Math.min(viewport.height, box.y + box.height);
  if (right - left < 1 || bottom - top < 1) return undefined;
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  return {
    x: round(left / viewport.width),
    y: round(top / viewport.height),
    width: round((right - left) / viewport.width),
    height: round((bottom - top) / viewport.height),
  };
}

/** The element's box on screen right now, or nothing (not found, several matches, off screen). Never throws. */
export async function measure(page: Page, locate: () => Locator): Promise<{ box: Box; viewport: Highlight["viewport"] } | undefined> {
  try {
    const raw = await locate().boundingBox({ timeout: MEASURE_TIMEOUT_MS });
    if (!raw) return undefined;
    const viewport = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
    const box = normalizeBox(raw, viewport);
    return box && { box, viewport };
  } catch {
    return undefined;
  }
}
