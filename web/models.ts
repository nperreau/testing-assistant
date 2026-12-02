/**
 * The model picker's data, shared by the chat and the "write steps from text" dialog.
 * The picked model is remembered in localStorage, so both start on the same one.
 */
import type { ModelChoice, ProviderModels, PublicSettings } from "./api.ts";

export const CHOICE_KEY = "testing-assistant.model";

export const keyOf = (c: ModelChoice) => `${c.providerId}::${c.model}`;

export const fromKey = (k: string): ModelChoice => {
  const i = k.indexOf("::");
  return { providerId: k.slice(0, i), model: k.slice(i + 2) };
};

export interface ModelGroup {
  group: string;
  items: { key: string; label: string }[];
  error?: string;
}

export function modelGroups(models: ProviderModels[] | null, settings: PublicSettings): ModelGroup[] {
  const out: ModelGroup[] = [];
  for (const pm of models ?? []) {
    const p = settings.providers.find((x) => x.id === pm.providerId);
    if (!p) continue;
    out.push({
      group: p.name,
      error: pm.ok ? undefined : pm.error,
      items: pm.models.map((m) => ({ key: keyOf({ providerId: p.id, model: m.id }), label: m.detail ? `${m.id}  (${m.detail})` : m.id })),
    });
  }
  return out;
}

/** The remembered model, else the last one run. */
export function savedChoice(settings: PublicSettings): string {
  return localStorage.getItem(CHOICE_KEY) ?? (settings.lastModel ? keyOf(settings.lastModel) : "");
}
