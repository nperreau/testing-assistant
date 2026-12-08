import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type ProviderModels, type PublicSettings, type StepDraft } from "../api.ts";
import { splitIntoSteps } from "../../src/agent/step-text.ts";
import { applyDraft, isStarter } from "../apply-draft.ts";
import { firstRunnable, HELPER_CHOICE_KEY, helperChoice, profileGroups } from "../models.ts";
import type { Draft } from "./Editor.tsx";
import { Modal } from "./Modal.tsx";

const DEFAULT_SITE = "http://127.0.0.1:3000";
const PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const SECRET_NAME = /pass|secret|token|key|pin|otp|cvv|cvc|card|iban/i;

function isLocal(endpoint: string): boolean {
  try {
    const h = new URL(endpoint).hostname;
    return (
      h === "localhost" || h === "::1" || h === "[::1]" || h.endsWith(".local") || h === "host.docker.internal" ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)
    );
  } catch {
    return false;
  }
}

interface Props {
  draft: Draft;
  settings: PublicSettings;
  models: ProviderModels[] | null;
  onApply(next: Draft): void;
  onClose(): void;
}

type Result = StepDraft & { warnings: string[]; byAi: boolean };

export function DraftFromText({ draft, settings, models, onApply, onClose }: Props) {
  const [text, setText] = useState("");
  // Starts on the default for helpers from Settings → Model profiles, else on the last one picked here.
  const [choice, setChoiceState] = useState(() => helperChoice(settings));
  const setChoice = (id: string) => {
    setChoiceState(id);
    if (id) localStorage.setItem(HELPER_CHOICE_KEY, id);
  };
  const [working, setWorking] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [useName, setUseName] = useState(false);
  const [useBaseURL, setUseBaseURL] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const groups = useMemo(() => profileGroups(models, settings), [models, settings]);
  const all = groups.flatMap((g) => g.items.map((i) => i.id));
  useEffect(() => {
    if (!all.includes(choice)) setChoiceState(firstRunnable(groups));
  }, [all.join("|"), choice]); // eslint-disable-line react-hooks/exhaustive-deps

  const profile = settings.profiles.find((p) => p.id === choice);
  const provider = profile ? settings.providers.find((p) => p.id === profile.providerId) : undefined;
  const hosted = provider && !isLocal(provider.endpoint);
  const starter = isStarter(draft.steps);

  useEffect(() => {
    if (!working) return;
    const started = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(t);
  }, [working]);

  // Closing the dialog stops waiting for the model.
  useEffect(() => () => abort.current?.abort(), []);

  const review = (r: Result) => {
    setResult(r);
    setSteps(r.steps);
    setUseName(false);
    setUseBaseURL(!!r.baseURL && r.baseURL !== draft.baseURL && (!draft.baseURL.trim() || draft.baseURL === DEFAULT_SITE));
  };

  const write = async () => {
    if (!choice || !text.trim()) return;
    setError(null);
    setWorking(true);
    abort.current = new AbortController();
    try {
      const r = await api.draftSteps(text, choice, draft.baseURL.trim() || undefined, abort.current.signal);
      review({ ...r, byAi: true });
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setError(e instanceof ApiError ? e.message : `Couldn't reach the app's server: ${(e as Error).message}`);
    } finally {
      setWorking(false);
      abort.current = null;
    }
  };

  const split = () => {
    const s = splitIntoSteps(text);
    if (!s.length) return setError("There are no lines to turn into steps.");
    setError(null);
    const names = [...new Set(s.flatMap((x) => [...x.matchAll(PLACEHOLDER)].map((m) => m[1]!)))];
    review({ steps: s, variables: names.map((name) => ({ name, secret: SECRET_NAME.test(name) })), skipped: [], warnings: [], byAi: false });
  };

  const cancel = () => {
    if (working) abort.current?.abort();
    else onClose();
  };

  const apply = (mode: "replace" | "append") => {
    if (!result) return;
    onApply(applyDraft(draft, result, { mode, steps, useName, useBaseURL }));
    onClose();
  };

  const kept = steps.filter((s) => s.trim());

  return (
    <Modal title="Write steps from text" onClose={cancel} wide>
      {!result ? (
        <>
          <p className="muted small" style={{ marginTop: 0 }}>
            Paste a test case, a user story with acceptance criteria, a bug report or your notes. The AI turns it into steps; you
            review them before they're added.
          </p>
          <textarea
            className="paste-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"e.g.\nAs a customer I can reset my password.\n1. Open the login page and click \"Forgot password\"\n2. Enter alice@example.com\nExpected: the message \"Check your inbox\" is shown"}
            disabled={working}
            autoFocus
            aria-label="Text to turn into steps"
          />
          <div className="draft-row">
            <label className="field">
              <span>Model</span>
              <select value={choice} onChange={(e) => setChoice(e.target.value)} disabled={working} aria-label="Model">
                {all.length === 0 && <option value="">No model profiles yet: add one in Settings → Model profiles</option>}
                {groups.map((g) => (
                  <optgroup key={g.group} label={g.group}>
                    {g.items.map((i) => (
                      <option key={i.id} value={i.id} disabled={!!i.problem && i.id !== choice}>
                        {i.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <span className="muted small">{text.length ? `${text.length.toLocaleString()} characters` : ""}</span>
          </div>
          {hosted && (
            <div className="notice warn">
              This text is sent to {provider!.name}. Take real passwords and personal data out first: write {"{{PASSWORD}}"} instead.
            </div>
          )}
          {error && <div className="notice bad">{error}</div>}
          <div className="modal-actions">
            <button className="btn ghost" onClick={split} disabled={working || !text.trim()} title="One step per line or list item, no AI">
              Just split the lines
            </button>
            <div className="spacer" />
            <button className="btn" onClick={cancel}>
              {working ? "Stop" : "Cancel"}
            </button>
            <button className="btn primary" onClick={() => void write()} disabled={working || !text.trim() || !choice}>
              {working ? `Writing steps… ${elapsed}s` : "Write steps"}
            </button>
          </div>
        </>
      ) : (
        <>
          {result.warnings.map((w, i) => (
            <div key={i} className="notice warn">
              {w}
            </div>
          ))}
          {result.name && result.name !== draft.name && (
            <label className="check draft-option">
              <input type="checkbox" checked={useName} onChange={(e) => setUseName(e.target.checked)} /> Rename the test to “{result.name}”
            </label>
          )}
          {result.baseURL && result.baseURL !== draft.baseURL && (
            <label className="check draft-option">
              <input type="checkbox" checked={useBaseURL} onChange={(e) => setUseBaseURL(e.target.checked)} /> Set the site URL to{" "}
              <code>{result.baseURL}</code>
            </label>
          )}

          <h3>Steps</h3>
          <ol className="draft-steps">
            {steps.map((s, i) => (
              <li key={i}>
                <span className="step-num">{i + 1}</span>
                <textarea value={s} rows={1} onChange={(e) => setSteps((xs) => xs.map((x, j) => (j === i ? e.target.value : x)))} aria-label={`Step ${i + 1}`} />
                <button className="icon" title="Leave this step out" onClick={() => setSteps((xs) => xs.filter((_, j) => j !== i))}>
                  ×
                </button>
              </li>
            ))}
          </ol>

          {result.variables.length > 0 && (
            <>
              <h3>Variables</h3>
              <ul className="draft-vars">
                {result.variables.map((v) => (
                  <li key={v.name}>
                    <code>{`{{${v.name}}}`}</code>
                    <span className="muted small">
                      {v.secret ? "secret" : "variable"}
                      {v.value ? " · value found in the text (kept in .env when you save)" : draft.variables.some((x) => x.name === v.name) ? " · already in this test" : " · set its value in the editor"}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}

          {result.skipped.length > 0 && (
            <div className="notice skipped">
              <b>Not added: a browser can't do these.</b>
              <ul>
                {result.skipped.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="modal-actions">
            <button className="btn ghost" onClick={() => setResult(null)}>
              ← Back to the text
            </button>
            <div className="spacer" />
            {starter ? (
              <button className="btn primary" onClick={() => apply("replace")} disabled={!kept.length}>
                Use these {kept.length} steps
              </button>
            ) : (
              <>
                <button className="btn" onClick={() => apply("append")} disabled={!kept.length}>
                  Add after the current steps
                </button>
                <button className="btn primary" onClick={() => apply("replace")} disabled={!kept.length}>
                  Replace the steps
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
