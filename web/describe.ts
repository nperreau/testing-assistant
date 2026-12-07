/**
 * Plain-language descriptions of recorded actions, for the chat and the action list.
 */
import type { Trace } from "./api.ts";

type TraceAction = Trace["steps"][number]["actions"][number];
type Locator = NonNullable<Extract<TraceAction, { type: "click" }>["target"]>["locator"];

const ROLE_NOUN: Record<string, string> = {
  textbox: "field",
  searchbox: "search field",
  combobox: "dropdown",
  listbox: "list",
  option: "option",
  button: "button",
  link: "link",
  checkbox: "checkbox",
  radio: "radio button",
  switch: "switch",
  heading: "heading",
  tab: "tab",
  menuitem: "menu item",
  status: "status message",
  alert: "alert",
  dialog: "dialog",
  row: "row",
  cell: "cell",
};

/** `the "Email" field`, `the "Delete" button in the "Bob" row`. */
export function describeLocator(loc: Locator): string {
  switch (loc.kind) {
    case "role": {
      const noun = ROLE_NOUN[loc.role] ?? loc.role;
      return loc.name ? `the "${loc.name}" ${noun}` : `the ${noun}`;
    }
    case "label":
      return `the field labelled "${loc.text}"`;
    case "placeholder":
      return `the "${loc.text}" field`;
    case "text":
      return `the text "${loc.text}"`;
    case "testid":
      return `the element with test id "${loc.value}"`;
    case "within":
      return `${describeLocator(loc.inner)} in ${describeLocator(loc.container)}`;
    case "nth":
      return `${describeLocator(loc.base)} (match #${loc.index + 1})`;
  }
}

/** A short sentence for one action, e.g. `Type {{EMAIL}} into the "Email" field`. */
export function describeAction(a: TraceAction): string {
  const el = "target" in a && a.target ? describeLocator(a.target.locator) : "";
  switch (a.type) {
    case "goto":
      return `Open ${a.url}`;
    case "click":
      return `Click ${el}`;
    case "fill":
      return `Type ${a.value} into ${el}`;
    case "select":
      return `Choose "${a.option}" in ${el}`;
    case "check":
      return `${a.checked ? "Tick" : "Untick"} ${el}`;
    case "press":
      return `Press ${a.key}${el ? ` in ${el}` : ""}`;
    case "assert": {
      const exp = a.expected !== undefined ? `"${a.expected}"` : "";
      switch (a.kind) {
        case "url":
          return `Check the page address is ${a.expected}`;
        case "visible":
          return `Check ${el || exp} is visible${el && exp ? ` and shows ${exp}` : ""}`;
        case "hidden":
          return `Check ${el || exp} is not visible`;
        case "text":
          return `Check ${el} shows ${exp}`;
        case "value":
          return `Check ${el} contains ${exp}`;
      }
    }
  }
}

const THIRD_PERSON: Record<string, string> = {
  Open: "Opens",
  Click: "Clicks",
  Type: "Types",
  Choose: "Chooses",
  Tick: "Ticks",
  Untick: "Unticks",
  Press: "Presses",
  Check: "Checks",
};

/** What the assistant did, for a screenshot's caption, e.g. `Clicks the "Save" button`. */
export function narrateAction(a: TraceAction): string {
  const text = describeAction(a);
  const verb = text.split(" ", 1)[0]!;
  const said = THIRD_PERSON[verb];
  return said ? said + text.slice(verb.length) : text;
}

/** Playwright code for the locator (what the compiled test will use). */
export function locatorCode(loc: Locator): string {
  const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  switch (loc.kind) {
    case "testid":
      return `getByTestId(${q(loc.value)})`;
    case "role": {
      const o: string[] = [];
      if (loc.name !== undefined) o.push(`name: ${q(loc.name)}`);
      if (loc.exact) o.push("exact: true");
      return `getByRole(${q(loc.role)}${o.length ? `, { ${o.join(", ")} }` : ""})`;
    }
    case "label":
      return `getByLabel(${q(loc.text)}${loc.exact ? ", { exact: true }" : ""})`;
    case "placeholder":
      return `getByPlaceholder(${q(loc.text)}${loc.exact ? ", { exact: true }" : ""})`;
    case "text":
      return `getByText(${q(loc.text)}${loc.exact ? ", { exact: true }" : ""})`;
    case "within":
      return `${locatorCode(loc.container)}.${locatorCode(loc.inner)}`;
    case "nth":
      return `${locatorCode(loc.base)}.nth(${loc.index})`;
  }
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
