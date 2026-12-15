/**
 * Model profiles: settings that follow from capabilities, defaults filled in at run time,
 * what servers report, and turning old settings (one last model) into a first profile.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fromOllama, fromOpenAiList, fromLmStudio } from "../src/server/capabilities.ts";
import { newProfileId, prefill, profileName, type ModelInfo } from "../src/server/profiles.ts";
import { DEFAULT_PROVIDERS, listTimeout, ProfileSchema, resolveProfile, SettingsSchema, SettingsStore, type Profile } from "../src/server/settings.ts";

const settings = SettingsSchema.parse({ providers: DEFAULT_PROVIDERS });
const profile = (p: Partial<Profile>): Profile => ProfileSchema.parse({ id: "p", name: "P", providerId: "lmstudio", model: "m", ...p });
const yes = (k: string): ModelInfo => ({ capabilities: { [k]: { value: "yes", source: "server" } } });

describe("pre-filled settings", () => {
  test("vision → screenshots always; reasoning → reasoning on", () => {
    const p = prefill(profile({}), undefined, { capabilities: { vision: { value: "yes" }, reasoning: { value: "yes" } } });
    expect(p.screenshots).toBe("always");
    expect(p.reasoning).toBe("on");
  });

  test("only for what was just found, and never over a choice the user made", () => {
    // Already known to reason, and the user chose "default": a new test doesn't flip it.
    expect(prefill(profile({ reasoning: "default" }), yes("reasoning"), yes("reasoning")).reasoning).toBe("default");
    expect(prefill(profile({ reasoning: "off" }), undefined, yes("reasoning")).reasoning).toBe("off");
    expect(prefill(profile({ screenshots: "on-request" }), undefined, yes("vision")).screenshots).toBe("on-request");
    expect(prefill(profile({}), undefined, { capabilities: { reasoning: { value: "no" } } }).reasoning).toBe("default");
  });

  test("a model with a short context gets that context", () => {
    expect(prefill(profile({}), undefined, { capabilities: {}, contextMax: 4096 }).contextLength).toBe(4096);
    expect(prefill(profile({}), undefined, { capabilities: {}, contextMax: 131072 }).contextLength).toBeUndefined();
  });
});

describe("resolving a profile for a run", () => {
  test("blank settings use the Model behavior defaults", () => {
    const r = resolveProfile(profile({}), settings);
    expect(r).toMatchObject({ name: "P", provider: "LM Studio", maxTokens: 1024, temperature: 0, json: "auto", requireReason: false });
    expect(r.reasoning).toBeUndefined();
    expect(r.contextLength).toBeUndefined();
  });

  test("its own settings win; reasoning on uses the larger budget", () => {
    const info = yes("reasoning");
    const r = resolveProfile(profile({ info, reasoning: "on", maxTokens: 800, temperature: 0.5, json: "json-mode", requireReason: true }), settings);
    expect(r).toMatchObject({ reasoning: "on", maxTokens: 4096, temperature: 0.5, json: "json-mode", requireReason: true });
    expect(resolveProfile(profile({ info, reasoning: "on", reasoningMaxTokens: 9000 }), settings).maxTokens).toBe(9000);
  });

  test("a model not known to reason gets no switch (its setting is hidden)", () => {
    expect(resolveProfile(profile({ reasoning: "on" }), settings).reasoning).toBeUndefined();
    const r = resolveProfile(profile({ reasoning: "on", info: { capabilities: { reasoning: { value: "no", source: "test" } } } }), settings);
    expect(r.reasoning).toBeUndefined();
    expect(r.maxTokens).toBe(1024);
  });

  test("Ollama gets a context window: the profile's, else the provider's, else 8192", () => {
    expect(resolveProfile(profile({ providerId: "ollama" }), settings).contextLength).toBe(8192);
    expect(resolveProfile(profile({ providerId: "ollama", contextLength: 16384 }), settings).contextLength).toBe(16384);
  });
});

describe("what servers report", () => {
  test("Ollama's /api/show", () => {
    const info = fromOllama({
      capabilities: ["completion", "vision", "thinking"],
      model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40960 },
      details: { parameter_size: "8.2B", quantization_level: "Q4_K_M" },
    });
    expect(info).toEqual({
      capabilities: {
        vision: { value: "yes", source: "server" },
        reasoning: { value: "yes", source: "server" },
        tools: { value: "no", source: "server" },
      },
      contextMax: 40960,
      detail: "8.2B · Q4_K_M",
    });
    // An Ollama too old to list capabilities: nothing known.
    expect(fromOllama({}).capabilities).toEqual({});
  });

  test("OpenRouter-style /models entries", () => {
    const info = fromOpenAiList({
      id: "x",
      context_length: 128000,
      architecture: { input_modalities: ["text"] },
      supported_parameters: ["reasoning", "structured_outputs"],
    });
    expect(info.capabilities).toMatchObject({ vision: { value: "no" }, reasoning: { value: "yes" }, tools: { value: "no" }, structured: { value: "yes" } });
    expect(info.contextMax).toBe(128000);
    expect(fromOpenAiList({ id: "x", max_model_len: 32768 })).toEqual({ capabilities: {}, contextMax: 32768 });
  });

  test("LM Studio: llm means no vision; nothing said about reasoning", () => {
    expect(fromLmStudio({ id: "x", type: "llm" }).capabilities).toEqual({ vision: { value: "no", source: "server" } });
  });
});

describe("names and ids", () => {
  test("profile names drop the publisher; ids are unique", () => {
    expect(profileName("qwen/qwen3-vl-8b")).toBe("qwen3-vl-8b");
    expect(profileName("qwen3:8b")).toBe("qwen3:8b");
    expect(newProfileId("Qwen3 8B · thinking", [])).toBe("qwen3-8b-thinking");
    expect(newProfileId("Qwen3 8B · thinking", ["qwen3-8b-thinking"])).toBe("qwen3-8b-thinking-2");
  });
});

describe("settings from before profiles", () => {
  test("the last model run becomes the first profile, and that is saved", () => {
    const dir = mkdtempSync(join(tmpdir(), "explorer-profiles-"));
    const old = { ...SettingsSchema.parse({ providers: DEFAULT_PROVIDERS }), lastModel: { providerId: "ollama", model: "qwen3:8b" } } as Record<string, unknown>;
    delete old.profiles;
    delete old.lastProfileId;
    writeFileSync(join(dir, "ui.json"), JSON.stringify(old));
    const s = new SettingsStore(dir).get();
    expect(s.profiles).toHaveLength(1);
    expect(s.profiles[0]).toMatchObject({ name: "qwen3:8b", providerId: "ollama", model: "qwen3:8b", contextLength: 8192, reasoning: "default" });
    expect(s.profiles[0]!.info.capabilities).toEqual({});
    expect(s.lastProfileId).toBe(s.profiles[0]!.id);
    expect(JSON.parse(readFileSync(join(dir, "ui.json"), "utf8")).profiles).toHaveLength(1);
    // Read again: not made twice.
    expect(new SettingsStore(dir).get().profiles).toHaveLength(1);
  });

  test("a built-in provider added since (Strata) is offered once, turned off; removed, it stays removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "explorer-profiles-"));
    const before = DEFAULT_PROVIDERS.filter((p) => p.id !== "strata");
    writeFileSync(join(dir, "ui.json"), JSON.stringify({ providers: before, profiles: [] }));
    const store = new SettingsStore(dir);
    expect(store.get().providers.map((p) => p.id)).toEqual([...before.map((p) => p.id), "strata"]);
    expect(store.get().providers.find((p) => p.id === "strata")).toMatchObject({ enabled: false, endpoint: "http://127.0.0.1:8080/v1" });
    expect(JSON.parse(readFileSync(join(dir, "ui.json"), "utf8")).offeredProviders).toContain("strata");

    store.save({ ...store.get(), providers: store.get().providers.filter((p) => p.id !== "strata") });
    expect(new SettingsStore(dir).get().providers.some((p) => p.id === "strata")).toBe(false);
  });

  test("new settings have every built-in provider, already offered", () => {
    const s = new SettingsStore(mkdtempSync(join(tmpdir(), "explorer-profiles-"))).get();
    expect(s.providers.map((p) => p.id)).toEqual(DEFAULT_PROVIDERS.map((p) => p.id));
    expect(s.offeredProviders).toEqual(DEFAULT_PROVIDERS.map((p) => p.id));
  });

  test("default profiles for runs and for writing steps are kept apart; a removed profile's default is cleared", () => {
    const store = new SettingsStore(mkdtempSync(join(tmpdir(), "explorer-profiles-")));
    const a = profile({ id: "a", name: "A" });
    const b = profile({ id: "b", name: "B" });
    store.save({ ...store.get(), profiles: [a, b], defaultProfiles: { decider: "a", helpers: "b" } });
    expect(new SettingsStore(store.dir).get().defaultProfiles).toEqual({ decider: "a", helpers: "b" });

    store.save({ ...store.get(), profiles: [a], defaultProfiles: { decider: "a", helpers: "b" } });
    expect(store.get().defaultProfiles).toEqual({ decider: "a" });

    store.save({ ...store.get(), profiles: [], defaultProfiles: { decider: "human", helpers: "a" } });
    expect(store.get().defaultProfiles).toEqual({ decider: "human" });
  });

  test("older settings have no default profiles", () => {
    expect(settings.defaultProfiles).toEqual({});
  });

  test("no last model: no profiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "explorer-profiles-"));
    writeFileSync(join(dir, "ui.json"), JSON.stringify({ providers: DEFAULT_PROVIDERS }));
    expect(new SettingsStore(dir).get().profiles).toEqual([]);
  });
});

describe("model list timeout", () => {
  test("a server on this computer gets 4 s, a hosted API longer (a cold connection can take seconds)", () => {
    const p = (endpoint: string) => ({ id: "x", name: "x", kind: "openai-compatible" as const, endpoint, enabled: true });
    expect(listTimeout(p("http://localhost:1234/v1"))).toBe(4000);
    expect(listTimeout(p("http://127.0.0.1:47831/v1"))).toBe(4000);
    expect(listTimeout(p("https://api.anthropic.com"))).toBe(10000);
    expect(listTimeout(p("http://192.168.1.20:1234/v1"))).toBe(10000);
    expect(listTimeout(p("not a url"))).toBe(4000);
  });
});
