import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProviderModels, PublicSettings, SaveTest, TestDto } from "../api.ts";
import { DraftFromText } from "./DraftFromText.tsx";
import { StepTips } from "./StepTips.tsx";

export interface DraftVariable {
  name: string;
  secret: boolean;
  /** Stored value (non-secret) as loaded. */
  stored?: string;
  hasValue: boolean;
  /** undefined = unchanged. */
  edit?: string;
}

export interface Draft {
  name: string;
  baseURL: string;
  /** The page opened before the first step ("" = none: the browser starts blank). */
  startURL: string;
  steps: string[];
  variables: DraftVariable[];
  onStepFailure: "stop" | "continue";
  /** The AI may match the steps' words to a page in another language. */
  translate: boolean;
  /** Browser sign-in: names of the variables holding the user name and password. */
  httpAuth: { username: string; password: string } | null;
  /** Hosts the pages may go to besides the site's own, one per row as typed (empty rows are dropped on save). */
  allowedDomains: string[];
  /** Refuse every unencrypted (plain http) request. */
  blockHttp: boolean;
}

/** Hosts in pasted text: separated by commas, spaces or new lines. */
export const splitDomains = (text: string): string[] => text.split(/[\s,;]+/).filter(Boolean);

/** A typed host as the server will keep it: lower case, and a pasted address cut down to its host. */
export function normalizeHost(text: string): string {
  const t = text.trim().toLowerCase();
  return /^[a-z][a-z0-9+.-]*:\/\//.test(t) && URL.canParse(t) ? new URL(t).hostname : t;
}

/** The address the start page opens on, or null while the site URL or the start page isn't one. */
export function startAddress(baseURL: string, startURL: string): string | null {
  const start = startURL.trim();
  const base = baseURL.trim();
  if (!start || !URL.canParse(base)) return null;
  const u = URL.canParse(start, base.endsWith("/") ? base : `${base}/`) ? new URL(start, base.endsWith("/") ? base : `${base}/`) : null;
  return u && (u.protocol === "http:" || u.protocol === "https:") ? u.href : null;
}

/** The host of the site URL, which the pages may always go to; null while the URL isn't one yet. */
export function siteHost(baseURL: string): string | null {
  const t = baseURL.trim();
  if (!t) return null;
  for (const url of [t, `http://${t}`]) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && URL.canParse(url)) return new URL(url).hostname || null;
  }
  return null;
}

export function draftFromTest(t: TestDto): Draft {
  return {
    name: t.name,
    baseURL: t.baseURL,
    startURL: t.startURL,
    steps: t.steps.length ? t.steps : [""],
    variables: t.variables.map((v) => ({ name: v.name, secret: v.secret, stored: v.value, hasValue: v.hasValue })),
    onStepFailure: t.onStepFailure,
    translate: t.translate,
    httpAuth: t.httpAuth,
    allowedDomains: [...t.allowedDomains],
    blockHttp: t.blockHttp,
  };
}

export function draftToSave(d: Draft): SaveTest {
  return {
    name: d.name,
    baseURL: d.baseURL,
    startURL: d.startURL.trim(),
    steps: d.steps,
    variables: d.variables.map((v) => ({ name: v.name, secret: v.secret, value: v.edit })),
    onStepFailure: d.onStepFailure,
    translate: d.translate,
    httpAuth: d.httpAuth,
    allowedDomains: d.allowedDomains.map((h) => h.trim()).filter(Boolean),
    blockHttp: d.blockHttp,
  };
}

/** Variables the browser sign-in gets when it's turned on, unless the test already has them. */
const SIGN_IN_VARS = { username: "SITE_USERNAME", password: "SITE_PASSWORD" };

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function AutoGrow(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current;
    if (!el || CSS.supports("field-sizing", "content")) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  };
  useEffect(fit, [props.value]);
  // The width can change after the first render (layout, window size): measure again.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return <textarea ref={ref} rows={1} {...props} />;
}

/** One line of what the navigation restrictions are, for the collapsed tab. */
function navigationStatus(d: Draft): string {
  const hosts = d.allowedDomains.filter((h) => h.trim()).length;
  const where = hosts ? `Site + ${hosts} other host${hosts > 1 ? "s" : ""}` : "Site's host only";
  return `${where} · ${d.blockHttp ? "http blocked" : "http allowed"}`;
}

/**
 * The hosts the pages may go to: first the site URL's own, greyed out because it always is, then the
 * others, one per row. Enter adds a row, Backspace in an empty one removes it, and a pasted list is
 * split into rows.
 */
function HostList({ baseURL, hosts, onChange }: { baseURL: string; hosts: string[]; onChange(update: (hosts: string[]) => string[]): void }) {
  const own = siteHost(baseURL);
  const focusRow = useRef<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    listRef.current?.querySelectorAll<HTMLInputElement>("input:not(:disabled)")[focusRow.current]?.focus();
    focusRow.current = null;
  });
  const insert = (at: number, items: string[] = [""]) => {
    focusRow.current = at + items.length - 1;
    onChange((hs) => [...hs.slice(0, at), ...items, ...hs.slice(at)]);
  };
  const remove = (i: number, focus: number | null) => {
    focusRow.current = focus;
    onChange((hs) => hs.filter((_, j) => j !== i));
  };
  return (
    <div className="field">
      <span id="allowed-hosts-label">Allowed hosts (add a sign-in page on another address, or a second application)</span>
      <ul className="host-list" ref={listRef} aria-labelledby="allowed-hosts-label">
        <li className="host-row own" title="The site URL's host is always allowed">
          <input value={own ?? ""} placeholder="The site URL's host" disabled aria-label="The site URL's host, always allowed" />
          <span className="host-tag">Site URL</span>
        </li>
        {hosts.map((h, i) => (
          <li key={i} className="host-row">
            <input
              value={h}
              placeholder="login.example.com or *.example.org"
              aria-label={`Allowed host ${i + 1}`}
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => {
                const v = e.target.value;
                onChange((hs) => hs.map((x, j) => (j === i ? v : x)));
              }}
              onBlur={(e) => {
                const v = normalizeHost(e.target.value);
                if (v !== e.target.value) onChange((hs) => hs.map((x, j) => (j === i ? v : x)));
              }}
              onPaste={(e) => {
                const parts = splitDomains(e.clipboardData.getData("text"));
                if (parts.length < 2) return;
                e.preventDefault();
                // The row keeps what it had, unless it is empty or all of it is being pasted over.
                const el = e.currentTarget;
                const keep = h.trim() !== "" && !(el.selectionStart === 0 && el.selectionEnd === h.length);
                focusRow.current = i + parts.length - (keep ? 0 : 1);
                onChange((hs) => [...hs.slice(0, i), ...(keep ? [hs[i]!] : []), ...parts.map(normalizeHost), ...hs.slice(i + 1)]);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  insert(i + 1);
                } else if (e.key === "Backspace" && h === "") {
                  e.preventDefault();
                  remove(i, i > 0 ? i - 1 : hosts.length > 1 ? 0 : null);
                }
              }}
            />
            <button className="icon" title="Remove host" aria-label={`Remove ${h || `host ${i + 1}`}`} onClick={() => remove(i, null)}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <button className="btn ghost add-host" onClick={() => insert(hosts.length)}>
        + Add host
      </button>
    </div>
  );
}

/** A settings tab that folds away; whether it is open is remembered across tests and visits. */
function Collapsible({ id, title, status, children }: { id: string; title: string; status: string; children: React.ReactNode }) {
  const key = `editor.section.${id}`;
  const [open, setOpen] = useState(() => localStorage.getItem(key) === "open");
  return (
    <details
      className="collapsible"
      open={open}
      onToggle={(e) => {
        const now = e.currentTarget.open;
        setOpen(now);
        localStorage.setItem(key, now ? "open" : "closed");
      }}
    >
      <summary>
        <span className="collapsible-title">{title}</span>
        <span className="collapsible-status">{status}</span>
      </summary>
      <div className="collapsible-body">{children}</div>
    </details>
  );
}

interface Props {
  draft: Draft;
  /** Takes an updater, so fast successive edits never work on a stale draft. */
  onChange(update: (d: Draft) => Draft): void;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  advanced: string[];
  /** For "Write steps from text": which models there are. */
  settings: PublicSettings;
  models: ProviderModels[] | null;
  onSave(): void;
  onDelete(): void;
}

export function Editor({ draft, onChange, dirty, saving, error, advanced, settings, models, onSave, onDelete }: Props) {
  const [fromText, setFromText] = useState(false);
  const [tips, setTips] = useState(false);
  const set = (patch: Partial<Draft>) => onChange((d) => ({ ...d, ...patch }));
  const setSteps = (fn: (steps: string[]) => string[]) => onChange((d) => ({ ...d, steps: fn(d.steps) }));
  const setVars = (fn: (vars: DraftVariable[]) => DraftVariable[]) => onChange((d) => ({ ...d, variables: fn(d.variables) }));
  const setStep = (i: number, text: string) => setSteps((steps) => steps.map((s, j) => (j === i ? text : s)));
  const moveStep = (i: number, dir: -1 | 1) =>
    setSteps((steps) => {
      const j = i + dir;
      if (j < 0 || j >= steps.length) return steps;
      const out = [...steps];
      [out[i], out[j]] = [out[j]!, out[i]!];
      return out;
    });
  const setVar = (i: number, patch: Partial<DraftVariable>) => setVars((vars) => vars.map((v, j) => (j === i ? { ...v, ...patch } : v)));

  // Focus a newly inserted step in the same commit, before the next keystroke arrives.
  const focusStep = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusStep.current === null) return;
    document.querySelectorAll<HTMLTextAreaElement>(".steps textarea")[focusStep.current]?.focus();
    focusStep.current = null;
  });

  const used = [...new Set(draft.steps.flatMap((s) => [...s.matchAll(PLACEHOLDER)].map((m) => m[1]!)))];
  const declared = new Set(draft.variables.map((v) => v.name));
  const missing = used.filter((u) => !declared.has(u));

  const addVariable = (name = "") =>
    setVars((vars) => [...vars, { name, secret: /pass|secret|token|key/i.test(name), hasValue: false, edit: "" }]);

  const setSignIn = (on: boolean) =>
    onChange((d) => {
      if (!on) return { ...d, httpAuth: null };
      const vars = [...d.variables];
      for (const [role, name] of Object.entries(SIGN_IN_VARS)) {
        if (!vars.some((v) => v.name === name)) vars.push({ name, secret: role === "password", hasValue: false, edit: "" });
      }
      return { ...d, variables: vars, httpAuth: { ...SIGN_IN_VARS } };
    });
  const setSignInVar = (role: "username" | "password", name: string) =>
    onChange((d) => (d.httpAuth ? { ...d, httpAuth: { ...d.httpAuth, [role]: name } } : d));
  const varNames = draft.variables.map((v) => v.name).filter(Boolean);

  return (
    <section className="editor" aria-label="Test">
      <div className="editor-scroll">
        <input
          className="title-input"
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="Test name"
          aria-label="Test name"
        />
        <label className="field">
          <span>Site URL</span>
          <input value={draft.baseURL} onChange={(e) => set({ baseURL: e.target.value })} placeholder="http://localhost:3000" />
        </label>
        <label className="field">
          <span>Start page</span>
          <input
            value={draft.startURL}
            onChange={(e) => set({ startURL: e.target.value })}
            placeholder="Optional: a path on the site, like /app/"
            aria-describedby="start-page-hint"
          />
          <small id="start-page-hint" className="muted small">
            {draft.startURL.trim()
              ? startAddress(draft.baseURL, draft.startURL)
                ? `Opened before step 1: ${startAddress(draft.baseURL, draft.startURL)}`
                : "Not an address: a path like /app/, or a full https:// address"
              : "Opened before step 1, so the steps don't need a \"Go to\" first. Empty: the browser starts on a blank page."}
          </small>
        </label>

        <div className="section-head">
          <h3>Steps</h3>
          <div className="section-actions">
            <button className="btn ghost small" onClick={() => setTips(true)} title="How to write steps the AI follows well">
              💡 Tips
            </button>
            <button className="btn ghost small" onClick={() => setFromText(true)} title="Paste a test case, user story or notes and let the AI write the steps">
              Write steps from text…
            </button>
          </div>
        </div>
        <p className="muted small">
          Describe what a person would do, one step per line. Use <code>{"{{NAME}}"}</code> for values such as emails and passwords.
        </p>
        <ol className="steps">
          {draft.steps.map((s, i) => (
            <li key={i} className="step">
              <span className="step-num">{i + 1}</span>
              <AutoGrow
                value={s}
                placeholder={i === 0 ? "Go to /login" : "e.g. Log in with email {{EMAIL}} and password {{PASSWORD}}"}
                onChange={(e) => setStep(i, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    focusStep.current = i + 1;
                    setSteps((steps) => [...steps.slice(0, i + 1), "", ...steps.slice(i + 1)]);
                  }
                }}
                aria-label={`Step ${i + 1}`}
              />
              <div className="step-tools">
                <button className="icon" title="Move up" onClick={() => moveStep(i, -1)} disabled={i === 0}>
                  ↑
                </button>
                <button className="icon" title="Move down" onClick={() => moveStep(i, 1)} disabled={i === draft.steps.length - 1}>
                  ↓
                </button>
                <button
                  className="icon"
                  title="Remove step"
                  onClick={() => setSteps((steps) => (steps.length > 1 ? steps.filter((_, j) => j !== i) : [""]))}
                >
                  ×
                </button>
              </div>
            </li>
          ))}
        </ol>
        <button
          className="btn ghost"
          onClick={() => {
            focusStep.current = draft.steps.length;
            setSteps((steps) => [...steps, ""]);
          }}
        >
          + Add step
        </button>

        <h3>Variables</h3>
        <p className="muted small">Values are stored in the workspace's <code>.env</code> file. The AI only ever sees the names.</p>
        {missing.length > 0 && (
          <div className="notice warn">
            The steps use {missing.map((m) => `{{${m}}}`).join(", ")}.{" "}
            {missing.map((m) => (
              <button key={m} className="link" onClick={() => addVariable(m)}>
                Add {m}
              </button>
            ))}
          </div>
        )}
        {draft.variables.length > 0 && (
          <table className="vars">
            <thead>
              <tr>
                <th>Name</th>
                <th>Value</th>
                <th title="Secret values are masked everywhere">Secret</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {draft.variables.map((v, i) => (
                <tr key={i}>
                  <td>
                    <input
                      value={v.name}
                      onChange={(e) => setVar(i, { name: e.target.value.toUpperCase() })}
                      placeholder="EMAIL"
                      aria-label={`Variable ${i + 1} name`}
                    />
                  </td>
                  <td>
                    <input
                      type={v.secret ? "password" : "text"}
                      value={v.edit ?? (v.secret ? "" : (v.stored ?? ""))}
                      placeholder={v.secret && v.hasValue ? "•••••• (saved — type to replace)" : "value"}
                      onChange={(e) => setVar(i, { edit: e.target.value })}
                      autoComplete="off"
                      aria-label={`Value of ${v.name || `variable ${i + 1}`}`}
                    />
                  </td>
                  <td className="center">
                    <input
                      type="checkbox"
                      checked={v.secret}
                      onChange={(e) => setVar(i, { secret: e.target.checked })}
                      aria-label={`${v.name || "Variable"} is secret`}
                    />
                  </td>
                  <td>
                    <button className="icon" title="Remove variable" onClick={() => setVars((vars) => vars.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <button className="btn ghost" onClick={() => addVariable()}>
          + Add variable
        </button>

        <h3>Settings</h3>
        <div className="settings-list">
          <Collapsible
            id="sign-in"
            title="Browser sign-in"
            status={draft.httpAuth ? `On · ${draft.httpAuth.username} / ${draft.httpAuth.password}` : "Off"}
          >
            <label className="check">
              <input type="checkbox" checked={!!draft.httpAuth} onChange={(e) => setSignIn(e.target.checked)} />
              <span>The site asks for a user name and password in a box of the browser, not in the page</span>
            </label>
            {draft.httpAuth && (
              <>
                <p className="muted small">
                  Company sites often do this (Windows sign-in). The browser fills that box with these variables, and sends them only to the site
                  URL's host. The user name may need the domain: <code>{"DOMAIN\\user"}</code>.
                </p>
                <div className="row">
                  {(["username", "password"] as const).map((role) => {
                    const value = draft.httpAuth![role];
                    return (
                      <label key={role} className="field">
                        <span>{role === "username" ? "User name" : "Password (a secret variable)"}</span>
                        <select value={value} onChange={(e) => setSignInVar(role, e.target.value)}>
                          {!varNames.includes(value) && <option value={value}>{value} (not under Variables)</option>}
                          {varNames.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
          </Collapsible>

          <Collapsible id="navigation" title="Navigation restrictions" status={navigationStatus(draft)}>
            <p className="muted small">
              The pages stay on the site URL's host: a link, a redirect or the AI itself can't take the browser anywhere else, so what is typed into
              a page (passwords included) only goes to the sites named here.
            </p>
            <HostList
              baseURL={draft.baseURL}
              hosts={draft.allowedDomains}
              onChange={(fn) => onChange((d) => ({ ...d, allowedDomains: fn(d.allowedDomains) }))}
            />
            <label className="check">
              <input type="checkbox" checked={draft.blockHttp} onChange={(e) => set({ blockHttp: e.target.checked })} />
              <span>Block unencrypted http: only https requests leave the browser (a site on this computer, like localhost, is never blocked)</span>
            </label>
          </Collapsible>

          <Collapsible id="language" title="Language" status={draft.translate ? "Translate when needed" : "Same as the site"}>
            <label className="check">
              <input type="checkbox" checked={draft.translate} onChange={(e) => set({ translate: e.target.checked })} />
              <span>
                Translate when needed: the steps may name things in another language than the site, the AI matches them to the words on the page
              </span>
            </label>
          </Collapsible>

          <Collapsible id="on-failure" title="When a step fails" status={draft.onStepFailure === "stop" ? "Stop the run" : "Continue"}>
            <div className="segmented" role="radiogroup" aria-label="When a step fails">
              {(["stop", "continue"] as const).map((v) => (
                <button
                  key={v}
                  role="radio"
                  aria-checked={draft.onStepFailure === v}
                  className={draft.onStepFailure === v ? "on" : ""}
                  onClick={() => set({ onStepFailure: v })}
                >
                  {v === "stop" ? "Stop the run" : "Continue with the next step"}
                </button>
              ))}
            </div>
          </Collapsible>
        </div>
        {advanced.length > 0 && (
          <p className="muted small">This test also uses {advanced.join(", ")} (edit the YAML file to change it).</p>
        )}
      </div>

      <footer className="editor-foot">
        {error ? <span className="error-text">{error}</span> : <span className="muted small">{dirty ? "Unsaved changes" : "Saved"}</span>}
        <div className="spacer" />
        <button className="btn danger ghost" onClick={onDelete}>
          Delete
        </button>
        <button className="btn primary" disabled={!dirty || saving} onClick={onSave}>
          {saving ? "Saving…" : "Save"}
        </button>
      </footer>
      {fromText && (
        <DraftFromText draft={draft} settings={settings} models={models} onApply={(next) => onChange(() => next)} onClose={() => setFromText(false)} />
      )}
      {tips && <StepTips onClose={() => setTips(false)} />}
    </section>
  );
}
