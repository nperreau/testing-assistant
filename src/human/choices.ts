/**
 * What a person can do with the element they picked, the likely action first: a button is
 * clicked, a field is filled, a drop-down gets an option chosen, a checkbox is flipped, a heading
 * is checked for its text. The capture popup shows these; the person may change the value first.
 *
 * Works from the snapshot node alone (role, name, value, attributes, children), the same view of
 * the element the AI gets.
 */
import type { ActingDecision } from "../agent/actions.schema.ts";
import type { SnapNode } from "../browser/snapshot.ts";

export interface ActionChoice {
  /** Shown in the popup, e.g. "Click", "Type text", "Check the text". */
  label: string;
  /** The decision as it would be sent, with the current value pre-filled where there is one. */
  decision: ActingDecision;
  /** The field the person may change before confirming. */
  edit?: "value" | "option" | "checked" | "key" | "expected";
  /** For `edit: "option"`: the options to choose from. */
  options?: string[];
}

export interface ElementChoices {
  ref: string;
  role: string;
  name?: string;
  /** Never empty; the first is the default. */
  choices: ActionChoice[];
}

const FIELD_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);
const CHECK_ROLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);
const CLICK_ROLES = new Set(["button", "menuitem", "tab", "option", "treeitem", "row", "gridcell"]);
/** Roles that are read rather than used: their text is what a test checks. */
const TEXT_ROLES = new Set([
  "heading", "paragraph", "alert", "status", "log", "note", "cell", "columnheader", "rowheader", "listitem",
  "caption", "blockquote", "code", "strong", "emphasis", "term", "definition", "label", "generic", "text",
  "dialog", "alertdialog", "tooltip", "marquee", "timer", "time",
]);

const MAX_TEXT = 200;

/** The element's text as the snapshot shows it: its name, its value, and the text of its children. */
export function textOf(node: SnapNode): string {
  const parts: string[] = [];
  const add = (s?: string) => {
    const t = s?.replace(/\s+/g, " ").trim();
    if (t && !parts.includes(t)) parts.push(t);
  };
  const visit = (n: SnapNode) => {
    add(n.name);
    add(n.value);
    for (const c of n.children) visit(c);
  };
  visit(node);
  const text = parts.join(" ");
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

export function choicesFor(node: SnapNode, ref: string): ElementChoices {
  const role = node.role;
  const text = textOf(node);
  const visible: ActionChoice = { label: "Check it is visible", decision: { action: "assert", kind: "visible", ref } };
  const hasText: ActionChoice[] = text
    ? [{ label: "Check the text", decision: { action: "assert", kind: "text", ref, expected: text }, edit: "expected" }]
    : [];
  const click: ActionChoice = { label: "Click", decision: { action: "click", ref } };
  const options = node.children.filter((c) => c.role === "option" && c.name).map((c) => c.name!);

  let choices: ActionChoice[];
  if ((role === "combobox" || role === "listbox") && options.length) {
    // A native <select>: its options are in the snapshot, without refs of their own.
    const selected = node.children.find((c) => c.role === "option" && c.attrs.selected === "true")?.name ?? options[0]!;
    choices = [
      { label: "Choose an option", decision: { action: "select", ref, option: selected }, edit: "option", options },
      { label: "Check the value", decision: { action: "assert", kind: "value", ref, expected: selected }, edit: "expected" },
      visible,
    ];
  } else if (FIELD_ROLES.has(role) || role === "combobox") {
    const value = node.value ?? "";
    choices = [
      { label: "Type text", decision: { action: "fill", ref, value }, edit: "value" },
      { label: "Press a key", decision: { action: "press", ref, key: "Enter" }, edit: "key" },
      { label: "Check the value", decision: { action: "assert", kind: "value", ref, expected: value }, edit: "expected" },
      visible,
    ];
  } else if (CHECK_ROLES.has(role)) {
    const checked = node.attrs.checked === "true";
    choices = [
      { label: checked ? "Uncheck" : "Check", decision: { action: "check", ref, checked: !checked }, edit: "checked" },
      visible,
    ];
  } else if (role === "link") {
    const url = node.props["/url"];
    choices = [
      click,
      ...(url ? [{ label: "Go to its address", decision: { action: "goto", url } } as ActionChoice] : []),
      visible,
      ...hasText,
    ];
  } else if (CLICK_ROLES.has(role)) {
    choices = [click, visible, ...hasText];
  } else if (TEXT_ROLES.has(role) && node.attrs.cursor !== "pointer") {
    // Text is checked; a pointer cursor says the page made it clickable, though.
    choices = hasText.length ? [...hasText, visible, click] : [visible, click];
  } else {
    choices = [click, visible, ...hasText];
  }
  return { ref, role, ...(node.name ? { name: node.name } : {}), choices };
}
