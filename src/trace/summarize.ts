/**
 * One line per recorded action, with its locator as Playwright code (`click getByRole('button', …)`):
 * what the CLI prints, the chat's removed-action note and the recording overlay show to people.
 * The model gets the element in the page's own words instead (explore.ts, `doneLine`).
 */
import { toCode } from "./locator.ts";
import type { TraceAction } from "./trace.schema.ts";

export function summarize(a: TraceAction): string {
  const loc = "target" in a && a.target ? toCode(a.target.locator) : "";
  switch (a.type) {
    case "goto":
      return `goto ${a.url}`;
    case "click":
      return `click ${loc}`;
    case "fill":
      return `fill ${loc} = ${a.value}`;
    case "select":
      return `select ${loc} = ${a.option}`;
    case "check":
      return `check ${loc} = ${a.checked}`;
    case "press":
      return `press ${a.key}${loc ? ` on ${loc}` : ""}`;
    case "assert":
      return `assert ${a.kind}${loc ? ` ${loc}` : ""}${a.expected !== undefined ? ` "${a.expected}"` : ""}`;
  }
}
