/**
 * The model picker's data, shared by the chat and the "write steps from text" dialog: the
 * profiles from Settings → Model profiles. Each starts on its default from Settings → Model profiles
 * (the decider for runs, the helpers for the rest); without one, on the last one picked there.
 */
import type { Profile, ProviderModels, PublicSettings } from "./api.ts";

export const CHOICE_KEY = "testing-assistant.profile";
/** The last profile picked for writing steps and the other helpers. */
export const HELPER_CHOICE_KEY = "testing-assistant.helper-profile";
/** The decider default "human": the person picks each action in the browser. */
export const HUMAN = "human";

export interface ProfileOption {
  id: string;
  /** The profile's name. */
  name: string;
  /** The name, with the problem when there is one (for a native <select>). */
  label: string;
  /** Why it can't run right now (provider off or removed, model gone from the server). */
  problem?: string;
}

export interface ProfileGroup {
  group: string;
  items: ProfileOption[];
}

/** Why a profile can't run, if it can't. `models` null = not looked up yet. */
export function profileProblem(p: Profile, models: ProviderModels[] | null, settings: PublicSettings): string | undefined {
  const provider = settings.providers.find((x) => x.id === p.providerId);
  if (!provider) return "its provider was removed";
  if (!provider.enabled) return `${provider.name} is off`;
  const listed = models?.find((m) => m.providerId === p.providerId);
  if (listed && !listed.ok) return `${provider.name}: ${listed.error}`;
  if (listed?.ok && !listed.models.some((m) => m.id === p.model)) return `not on ${provider.name} any more`;
  return undefined;
}

/** Profiles grouped by provider, in the order of the settings. */
export function profileGroups(models: ProviderModels[] | null, settings: PublicSettings): ProfileGroup[] {
  const out: ProfileGroup[] = [];
  for (const p of settings.profiles) {
    const provider = settings.providers.find((x) => x.id === p.providerId);
    const group = provider?.name ?? p.providerId;
    let g = out.find((x) => x.group === group);
    if (!g) out.push((g = { group, items: [] }));
    const problem = profileProblem(p, models, settings);
    g.items.push({ id: p.id, name: p.name, label: problem ? `${p.name}  (${problem})` : p.name, problem });
  }
  return out;
}

/** The remembered profile, else the last one run. */
export function savedChoice(settings: PublicSettings): string {
  return localStorage.getItem(CHOICE_KEY) ?? settings.lastProfileId ?? "";
}

/** The decider default, if it is set and still there: a profile id or HUMAN. */
export function deciderDefault(settings: PublicSettings): string | undefined {
  const d = settings.defaultProfiles?.decider;
  return d && (d === HUMAN || settings.profiles.some((p) => p.id === d)) ? d : undefined;
}

/** Where the helpers (writing steps from text, …) start: their default, else the last one picked there, else the chat's. */
export function helperChoice(settings: PublicSettings): string {
  const d = settings.defaultProfiles?.helpers;
  if (d && settings.profiles.some((p) => p.id === d)) return d;
  return localStorage.getItem(HELPER_CHOICE_KEY) ?? savedChoice(settings);
}

/** The first runnable profile, for when the saved one is gone. */
export function firstRunnable(groups: ProfileGroup[]): string {
  const all = groups.flatMap((g) => g.items);
  return (all.find((i) => !i.problem) ?? all[0])?.id ?? "";
}
