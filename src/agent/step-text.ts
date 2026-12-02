/**
 * Plain-text helpers for step lists, shared by the server and the web UI (no dependencies).
 */

/** "1. Go to /x", "- Go to /x", "Step 3: Go to /x", "[ ] Go to /x" → "Go to /x". */
export function stripListMarker(line: string): string {
  return line
    .trim()
    .replace(/^(?:(?:step|étape|etape)\s*\d+\s*[:.)-]\s*|\d+\s*[.)\]:-]\s*|[-*•–·]\s+|\[[ xX]?\]\s+)/i, "")
    .trim();
}

const MARKED = /^\s*(?:(?:step|étape|etape)\s*\d+\s*[:.)-]|\d+\s*[.)\]:-]\s|[-*•–·]\s|\[[ xX]?\]\s)/i;

/**
 * Turns a list someone already wrote into steps, without a model: one step per list item
 * (a wrapped line joins the item above it) or, when nothing is marked as a list, per line.
 */
export function splitIntoSteps(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const marked = lines.filter((l) => MARKED.test(l)).length;
  if (marked < 2) return lines.map(stripListMarker).filter(Boolean);

  const steps: string[] = [];
  for (const line of lines) {
    if (MARKED.test(line)) steps.push(stripListMarker(line));
    // A wrapped item continues; text before the first item is a title and is left out.
    else if (steps.length) steps[steps.length - 1] = `${steps[steps.length - 1]} ${line.trim()}`;
  }
  return steps.filter(Boolean);
}
