/**
 * Minimal .env reading/writing for values the UI manages (variable values, API keys).
 * Writes keep every other line of the file as it was.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/;

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const m = LINE.exec(line);
    if (m) out[m[1]!] = unquote(m[2]!);
  }
  return out;
}

/** Sets (or, with "", removes) one variable. */
export function writeEnvValue(path: string, name: string, value: string) {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
  const quoted = /[\s#"'=]/.test(value) ? JSON.stringify(value) : value;
  const idx = lines.findIndex((l) => LINE.exec(l)?.[1] === name);
  if (value === "") {
    if (idx >= 0) lines.splice(idx, 1);
  } else if (idx >= 0) {
    lines[idx] = `${name}=${quoted}`;
  } else {
    if (lines.length && lines.at(-1) === "") lines.pop();
    lines.push(`${name}=${quoted}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n").replace(/\n*$/, "\n"));
}
