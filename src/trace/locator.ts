/**
 * Locators stored as data, so any compiler can render them.
 * `toPlaywright` turns one into a live Playwright locator; `toCode` renders it as Playwright code.
 */
import { z } from "zod";
import type { Locator as PWLocator, Page } from "playwright";

export type Locator =
  | { kind: "testid"; value: string }
  | { kind: "role"; role: string; name?: string; exact?: boolean }
  | { kind: "label"; text: string; exact?: boolean }
  | { kind: "placeholder"; text: string; exact?: boolean }
  | { kind: "text"; text: string; exact?: boolean }
  | { kind: "within"; container: Locator; inner: Locator }
  | { kind: "nth"; base: Locator; index: number };

export const LocatorSchema: z.ZodType<Locator> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("testid"), value: z.string() }),
    z.object({ kind: z.literal("role"), role: z.string(), name: z.string().optional(), exact: z.boolean().optional() }),
    z.object({ kind: z.literal("label"), text: z.string(), exact: z.boolean().optional() }),
    z.object({ kind: z.literal("placeholder"), text: z.string(), exact: z.boolean().optional() }),
    z.object({ kind: z.literal("text"), text: z.string(), exact: z.boolean().optional() }),
    z.object({ kind: z.literal("within"), container: LocatorSchema, inner: LocatorSchema }),
    z.object({ kind: z.literal("nth"), base: LocatorSchema, index: z.number().int().min(0) }),
  ]),
);

type Scope = Page | PWLocator;
type AriaRole = Parameters<Page["getByRole"]>[0];

export function toPlaywright(scope: Scope, loc: Locator): PWLocator {
  switch (loc.kind) {
    case "testid":
      return scope.getByTestId(loc.value);
    case "role": {
      const opts: { name?: string; exact?: boolean } = {};
      if (loc.name !== undefined) opts.name = loc.name;
      if (loc.exact !== undefined) opts.exact = loc.exact;
      return scope.getByRole(loc.role as AriaRole, opts);
    }
    case "label":
      return scope.getByLabel(loc.text, exactOpt(loc.exact));
    case "placeholder":
      return scope.getByPlaceholder(loc.text, exactOpt(loc.exact));
    case "text":
      return scope.getByText(loc.text, exactOpt(loc.exact));
    case "within":
      return toPlaywright(toPlaywright(scope, loc.container), loc.inner);
    case "nth":
      return toPlaywright(scope, loc.base).nth(loc.index);
  }
}

const exactOpt = (exact?: boolean) => (exact === undefined ? undefined : { exact });

const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const exactCode = (exact?: boolean) => (exact === undefined ? "" : `, { exact: ${exact} }`);

/** Playwright code for a locator, without the leading `page.`. */
export function toCode(loc: Locator): string {
  switch (loc.kind) {
    case "testid":
      return `getByTestId(${q(loc.value)})`;
    case "role": {
      const opts: string[] = [];
      if (loc.name !== undefined) opts.push(`name: ${q(loc.name)}`);
      if (loc.exact !== undefined) opts.push(`exact: ${loc.exact}`);
      return `getByRole(${q(loc.role)}${opts.length ? `, { ${opts.join(", ")} }` : ""})`;
    }
    case "label":
      return `getByLabel(${q(loc.text)}${exactCode(loc.exact)})`;
    case "placeholder":
      return `getByPlaceholder(${q(loc.text)}${exactCode(loc.exact)})`;
    case "text":
      return `getByText(${q(loc.text)}${exactCode(loc.exact)})`;
    case "within":
      return `${toCode(loc.container)}.${toCode(loc.inner)}`;
    case "nth":
      return `${toCode(loc.base)}.nth(${loc.index})`;
  }
}
