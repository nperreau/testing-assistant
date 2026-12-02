/**
 * Turns whatever API link someone pastes into the base URL an OpenAI-compatible client needs.
 *
 *   localhost:1234                               → http://localhost:1234/v1
 *   http://192.168.1.20:1234/                    → http://192.168.1.20:1234/v1
 *   http://localhost:1234/v1/chat/completions    → http://localhost:1234/v1
 *   http://localhost:1234/api/v0/models          → http://localhost:1234/v1   (LM Studio's own REST API)
 *   http://localhost:1234/v1/models/qwen/qwen3-8b → http://localhost:1234/v1 + model "qwen/qwen3-8b"
 */
export interface NormalizedEndpoint {
  endpoint: string;
  /** A model named in the link itself, if any. */
  model?: string;
}

export class EndpointError extends Error {}

export function normalizeOpenAiEndpoint(input: string): NormalizedEndpoint {
  let s = input.trim();
  if (!s) throw new EndpointError("paste the API link, e.g. http://localhost:1234/v1");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new EndpointError(`"${input.trim()}" is not a valid link`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new EndpointError("the link must start with http:// or https://");

  let path = decodeURIComponent(u.pathname).replace(/\/+$/, "");
  let model: string | undefined;
  const m = /^(.*?)\/models\/(.+)$/.exec(path);
  if (m) {
    path = m[1]!;
    model = m[2];
  }
  path = path.replace(/\/(chat\/completions|completions|models|embeddings|responses)$/, "");
  // LM Studio's native REST API (/api/v0) → its OpenAI-compatible one. Not /api/v1: that is
  // OpenRouter's (and others') OpenAI-compatible base.
  path = path.replace(/\/api\/v0$/, "/v1");
  if (path === "") path = "/v1";
  return { endpoint: `${u.origin}${path}`, model };
}
