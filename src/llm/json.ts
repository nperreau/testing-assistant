/**
 * Getting one JSON object out of a model's free-form reply.
 * Handles <think> blocks, ```json fences and text around the object.
 */

export class JsonExtractError extends Error {}

export function extractJson(reply: string): unknown {
  let text = reply;
  // Reasoning models: drop <think>…</think>, and an unclosed <think> prefix up to its end tag.
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const close = text.toLowerCase().lastIndexOf("</think>");
  if (close >= 0) text = text.slice(close + "</think>".length);

  const start = text.indexOf("{");
  if (start < 0) {
    throw new JsonExtractError(text.trim() ? "the reply contains no JSON object" : "the reply is empty");
  }

  // Scan to the matching brace, respecting strings.
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      const candidate = text.slice(start, i + 1);
      try {
        return JSON.parse(candidate);
      } catch (e) {
        throw new JsonExtractError(`the JSON object is malformed: ${(e as Error).message}`);
      }
    }
  }
  throw new JsonExtractError("the JSON object is not closed");
}
