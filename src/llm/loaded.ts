/**
 * Whether a local server has the model in memory, so the UI can say "Waking up…"
 * while it loads instead of "Thinking…". Only servers that can tell are asked (Ollama, LM Studio, Strata);
 * any doubt (other server, unknown reply) is `undefined`, never a guess. A server that doesn't
 * answer in time (busy loading, down) throws `NoAnswer`: it may well tell next time.
 */

export class NoAnswer extends Error {}

/** Answers must be quick: this runs before each model call. */
const CHECK_TIMEOUT_MS = 1500;

/** Ollama's `/api/ps`: the models in memory right now. */
export async function ollamaLoaded(root: string, model: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const data = (await getJson(`${root}/api/ps`, signal)) as { models?: { name?: string; model?: string }[] } | undefined;
  if (!Array.isArray(data?.models)) return undefined;
  const want = withTag(model);
  return data.models.some((m) => withTag(m.name ?? "") === want || withTag(m.model ?? "") === want);
}

/** LM Studio's `/api/v0/models/{id}`: `state` is "loaded" or "not-loaded". */
export async function lmStudioLoaded(root: string, model: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const data = (await getJson(`${root}/api/v0/models/${encodeURIComponent(model)}`, signal)) as { state?: string } | undefined;
  return data?.state === "loaded" ? true : data?.state === "not-loaded" ? false : undefined;
}

/**
 * Strata's `/health` (no key needed): `"loaded"` is false while the model is unloaded (idle unload,
 * lazy start); the next request loads it. Strata serves one model, so the model asked for doesn't matter.
 */
export async function strataLoaded(root: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const data = (await getJson(`${root}/health`, signal)) as { service?: string; loaded?: unknown } | undefined;
  return data?.service === "strata" && typeof data.loaded === "boolean" ? data.loaded : undefined;
}

/**
 * For an OpenAI-compatible endpoint: only local servers are asked (a hosted API is never "loading"
 * in a way it would tell), LM Studio's way first, then Ollama's (its /v1 endpoint), then Strata's.
 */
export async function localLoaded(endpoint: string, model: string, signal?: AbortSignal): Promise<boolean | undefined> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return undefined;
  const root = endpoint.replace(/\/+$/, "").replace(/\/v1$/, "");
  return (await lmStudioLoaded(root, model, signal)) ?? (await ollamaLoaded(root, model, signal)) ?? (await strataLoaded(root, signal));
}

/** "qwen3" and "qwen3:latest" are the same Ollama model. */
const withTag = (name: string) => (name.includes(":") ? name : `${name}:latest`);

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  } catch {
    throw new NoAnswer(url);
  }
  if (!res.ok) return undefined;
  return res.json().catch(() => undefined);
}
