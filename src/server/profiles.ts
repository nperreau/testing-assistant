/**
 * Model profiles: a model from a provider plus the settings to run it with. Several profiles can
 * use the same model ("Qwen3 · thinking" and "Qwen3 · fast").
 *
 * Plain functions with no Node or zod imports: the web app uses them too.
 */

export const CAPABILITIES = ["vision", "reasoning", "tools", "structured"] as const;
export type CapabilityName = (typeof CAPABILITIES)[number];
export type CapabilityValue = "yes" | "no" | "unknown";
/** server = the server said so; test = a live test showed it; you = set by hand. Never guessed. */
export type CapabilitySource = "server" | "test" | "you";
export interface Capability {
  value: CapabilityValue;
  source?: CapabilitySource;
}
export type Capabilities = Partial<Record<CapabilityName, Capability>>;

/** What is known about a model: from its server, a live test, or the user. */
export interface ModelInfo {
  capabilities: Capabilities;
  /** The longest context the model supports. */
  contextMax?: number;
  /** The context the server loaded it with (LM Studio, llama.cpp), when that is smaller. */
  contextLoaded?: number;
  /** Size and quantization, e.g. "8B · Q4_K_M". */
  detail?: string;
}

/** `missing`: for a capability the explorer needs, what lacking it means (shown in red with "!"). */
export const CAPABILITY_LABELS: Record<CapabilityName, { icon: string; label: string; help: string; missing?: string }> = {
  vision: { icon: "👁", label: "Vision", help: "Can look at images. Not used yet: screenshots will be sent to vision models later." },
  reasoning: { icon: "🧠", label: "Reasoning", help: "Can think before answering. Its profile chooses whether it does." },
  tools: { icon: "🔧", label: "Tools", help: "Can call tools. Not used by the explorer yet." },
  structured: {
    icon: "{ }",
    label: "JSON schema",
    help: "The server accepts a JSON schema for the answer, so every answer is an action in the exact format the explorer reads.",
    missing:
      "The explorer needs it: it reads each answer as an action in a fixed JSON format, and a JSON schema makes the server keep the model to that format. " +
      "This server doesn't take one, so the format is only asked for (JSON mode, or in the prompt): answers that don't fit are retried, " +
      "and the step fails if they keep failing. Small models get it wrong more often.",
  },
};

/** A capability the explorer needs and the model is known not to have. */
export const isMissing = (info: ModelInfo | undefined, k: CapabilityName): boolean => !!CAPABILITY_LABELS[k].missing && capabilityOf(info, k) === "no";

export const capabilityOf = (info: ModelInfo | undefined, k: CapabilityName): CapabilityValue => info?.capabilities[k]?.value ?? "unknown";

export interface Prefillable {
  reasoning: "default" | "on" | "off";
  screenshots: "off" | "on-request" | "always";
  contextLength?: number;
}

/** Ollama's context window when a profile doesn't set one. */
export const OLLAMA_DEFAULT_CONTEXT = 8192;

/**
 * Settings that follow from what the model can do, for what it was just found able to do
 * (`before` = what was known until now, empty for a new profile). Only settings still at their
 * defaults change, so a choice the user made stays.
 *   vision → send screenshots always; reasoning → reasoning on;
 *   a context shorter than Ollama's default → that context.
 */
export function prefill<T extends Prefillable>(p: T, before: ModelInfo | undefined, after: ModelInfo): T {
  const became = (k: CapabilityName) => capabilityOf(after, k) === "yes" && capabilityOf(before, k) !== "yes";
  const out = { ...p };
  if (became("reasoning") && out.reasoning === "default") out.reasoning = "on";
  if (became("vision") && out.screenshots === "off") out.screenshots = "always";
  if (after.contextMax && after.contextMax < OLLAMA_DEFAULT_CONTEXT && out.contextLength === undefined) out.contextLength = after.contextMax;
  return out;
}

/** A first name for a profile: the model id without its publisher ("qwen/qwen3-vl-8b" → "qwen3-vl-8b"). */
export function profileName(modelId: string): string {
  return modelId.slice(modelId.lastIndexOf("/") + 1) || modelId;
}

/** An id for a new profile, from its name, not among `taken`. */
export function newProfileId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "model";
  let id = base;
  for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
  return id;
}

/** "262144" → "262k". */
export function shortTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_048_576).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1024)}k`;
  return String(n);
}
