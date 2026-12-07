import { describe, expect, test } from "vitest";
import { highlightTarget, normalizeBox } from "../src/browser/highlight.ts";
import type { Target, TraceAction } from "../src/trace/trace.schema.ts";

const vp = { width: 1000, height: 500 };

describe("normalizeBox", () => {
  test("a box inside the viewport becomes fractions of it", () => {
    expect(normalizeBox({ x: 100, y: 50, width: 200, height: 100 }, vp)).toEqual({ x: 0.1, y: 0.1, width: 0.2, height: 0.2 });
  });

  test("a box partly off screen is clipped to what shows", () => {
    expect(normalizeBox({ x: -50, y: 450, width: 100, height: 100 }, vp)).toEqual({ x: 0, y: 0.9, width: 0.05, height: 0.1 });
  });

  test("a box entirely off screen, or empty, gives nothing", () => {
    expect(normalizeBox({ x: 100, y: 600, width: 50, height: 20 }, vp)).toBeUndefined();
    expect(normalizeBox({ x: 100, y: -40, width: 50, height: 20 }, vp)).toBeUndefined();
    expect(normalizeBox({ x: 100, y: 100, width: 0, height: 20 }, vp)).toBeUndefined();
    expect(normalizeBox({ x: 1, y: 1, width: 5, height: 5 }, { width: 0, height: 0 })).toBeUndefined();
  });
});

describe("highlightTarget", () => {
  const target = { locator: { kind: "role", role: "button", name: "Go" } } as unknown as Target;
  const a = (x: object) => x as TraceAction;

  test("actions on an element are boxed", () => {
    for (const type of ["click", "fill", "select", "check"]) expect(highlightTarget(a({ type, target }))).toBe(target);
    expect(highlightTarget(a({ type: "press", key: "Enter", target }))).toBe(target);
    expect(highlightTarget(a({ type: "assert", kind: "visible", target }))).toBe(target);
    expect(highlightTarget(a({ type: "assert", kind: "text", target, expected: "x" }))).toBe(target);
  });

  test("goto, a key press on the page, url and hidden checks are not", () => {
    expect(highlightTarget(a({ type: "goto", url: "/" }))).toBeUndefined();
    expect(highlightTarget(a({ type: "press", key: "Enter" }))).toBeUndefined();
    expect(highlightTarget(a({ type: "assert", kind: "url", expected: "/x" }))).toBeUndefined();
    expect(highlightTarget(a({ type: "assert", kind: "hidden", target }))).toBeUndefined();
  });
});
