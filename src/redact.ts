/**
 * The single gate for secrets. Every piece of text that leaves the harness — prompts,
 * decision log, trace, events, error messages fed back to the model — goes through one Redactor.
 *
 * Known variable values become `{{VAR}}`. Other sensitive strings (e.g. whatever is currently
 * typed into a password field) become `•••`.
 */

/** Values shorter than this are not redacted by value: they would mangle unrelated text. */
const MIN_LENGTH = 3;

export class Redactor {
  private readonly replacements = new Map<string, string>();

  constructor(values: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(values)) this.add(value, `{{${name}}}`);
  }

  /** Short values that can't be redacted by value; callers may want to warn about these. */
  static tooShort(values: Record<string, string>): string[] {
    return Object.entries(values)
      .filter(([, v]) => v.length < MIN_LENGTH)
      .map(([k]) => k);
  }

  add(value: string, replacement = "•••") {
    if (value.length < MIN_LENGTH || this.replacements.has(value)) return;
    this.replacements.set(value, replacement);
    // Also catch the value as it appears inside JSON strings.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value && !this.replacements.has(escaped)) this.replacements.set(escaped, replacement);
  }

  /** The strings hidden from the model: variable values and secrets seen on pages (e.g. to mask them in screenshots). */
  secrets(): string[] {
    return [...this.replacements.keys()];
  }

  redact(text: string): string {
    if (this.replacements.size === 0 || !text) return text;
    // Longest first, so a value that contains another is replaced whole.
    const keys = [...this.replacements.keys()].sort((a, b) => b.length - a.length);
    let out = text;
    for (const k of keys) out = out.split(k).join(this.replacements.get(k)!);
    return out;
  }

  /** Redacts every string inside a JSON-serialisable value. */
  redactDeep<T>(value: T): T {
    return JSON.parse(this.redact(JSON.stringify(value))) as T;
  }
}
