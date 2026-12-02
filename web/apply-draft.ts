/**
 * Putting a draft of steps (written from pasted text) into the test being edited.
 * Pure, so it can be tested without a browser.
 */
import type { StepDraft } from "./api.ts";
import type { Draft } from "./components/Editor.tsx";

/** Steps nobody has written yet: empty, or the "Go to /" a new test starts with. */
export function isStarter(steps: string[]): boolean {
  const filled = steps.map((s) => s.trim()).filter(Boolean);
  return filled.length === 0 || (filled.length === 1 && filled[0] === "Go to /");
}

export interface ApplyOptions {
  mode: "replace" | "append";
  /** The steps as reviewed (may differ from draft.steps). */
  steps: string[];
  useName: boolean;
  useBaseURL: boolean;
}

export function applyDraft(d: Draft, draft: Pick<StepDraft, "name" | "baseURL" | "variables">, o: ApplyOptions): Draft {
  const incoming = o.steps.map((s) => s.trim()).filter(Boolean);
  const steps = o.mode === "replace" || isStarter(d.steps) ? incoming : [...d.steps.filter((s) => s.trim()), ...incoming];

  const variables = [...d.variables];
  for (const v of draft.variables) {
    if (!incoming.some((s) => s.includes(`{{${v.name}}}`))) continue;
    const i = variables.findIndex((x) => x.name === v.name);
    if (i < 0) {
      variables.push({ name: v.name, secret: v.secret, hasValue: false, edit: v.value ?? "" });
    } else if (v.value && !variables[i]!.hasValue && !variables[i]!.edit) {
      // Fill a declared variable that has no value yet; never overwrite one.
      variables[i] = { ...variables[i]!, edit: v.value };
    }
  }

  return {
    ...d,
    name: o.useName && draft.name ? draft.name : d.name,
    baseURL: o.useBaseURL && draft.baseURL ? draft.baseURL : d.baseURL,
    steps: steps.length ? steps : [""],
    variables,
  };
}
