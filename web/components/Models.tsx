/**
 * Settings → Model profiles: the model profiles the run pickers offer. A profile is a provider's model plus
 * its own settings; Duplicate makes another profile of the same model with different settings.
 * Edits go into the dialog's draft and are saved with the dialog's Save.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ModelInfo, type Profile, type ProviderModels, type PublicSettings, type Settings, type TestResult } from "../api.ts";
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  capabilityOf,
  isMissing,
  newProfileId,
  OLLAMA_DEFAULT_CONTEXT,
  prefill,
  profileName,
  shortTokens,
  type CapabilityName,
  type CapabilityValue,
} from "../../src/server/profiles.ts";
import { profileProblem } from "../models.ts";

interface Props {
  settings: PublicSettings;
  /** The profiles being edited (the dialog's draft). */
  profiles: Profile[];
  /** Changes the profiles from their latest state (answers from the server arrive later). */
  onChange(update: (profiles: Profile[]) => Profile[]): void;
  /** The providers' model lists (null while looking). */
  models: ProviderModels[] | null;
  startAdding?: boolean;
  onError(e: unknown): void;
}

type View = { kind: "list" } | { kind: "pick" } | { kind: "edit"; id: string; isNew: boolean };
type Patch = Partial<Profile> | ((p: Profile) => Partial<Profile>);
/** A live test of a profile's model: running, or what it found. */
type TestState = { running: true; abort: AbortController } | { running: false; result: TestResult } | { running: false; error: string };

/** New knowledge about the model: kept except where the user set a capability by hand; settings follow it. */
function learn(p: Profile, found: ModelInfo): Partial<Profile> {
  const capabilities = { ...p.info.capabilities };
  for (const k of CAPABILITIES) {
    const c = found.capabilities[k];
    if (c && c.value !== "unknown" && capabilities[k]?.source !== "you") capabilities[k] = c;
  }
  const info: ModelInfo = { ...p.info, ...found, capabilities };
  return { ...prefill(p, p.info, info), info };
}

const JSON_LABELS: Record<Settings["json"], string> = {
  auto: "Automatic (best the server supports)",
  "native-schema": "Server enforces the schema",
  "json-mode": "Server JSON mode",
  "prompt-only": "Prompt only (parse the text)",
};

const SOURCE_TEXT = { server: "reported by the server", test: "seen in a test", you: "set by you" } as const;

export function ModelsPanel({ settings, profiles, onChange, models, startAdding, onError }: Props) {
  const [view, setView] = useState<View>(startAdding ? { kind: "pick" } : { kind: "list" });
  const editing = view.kind === "edit" ? profiles.find((p) => p.id === view.id) : undefined;

  const update = (id: string, patch: Patch) =>
    onChange((ps) => ps.map((p) => (p.id === id ? { ...p, ...(typeof patch === "function" ? patch(p) : patch) } : p)));

  // Live tests, by profile id. They go on while the editor is closed; closing Settings stops them.
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const running = useRef(new Map<string, AbortController>());
  useEffect(() => () => running.current.forEach((a) => a.abort()), []);

  const runTest = async (p: Profile) => {
    running.current.get(p.id)?.abort();
    const abort = new AbortController();
    running.current.set(p.id, abort);
    setTests((t) => ({ ...t, [p.id]: { running: true, abort } }));
    let state: TestState;
    try {
      const result = await api.testModel(p.providerId, p.model, abort.signal);
      update(p.id, (cur) => learn(cur, { capabilities: result.capabilities }));
      state = { running: false, result };
    } catch (e) {
      if (abort.signal.aborted) {
        setTests(({ [p.id]: _, ...rest }) => rest);
        return;
      }
      state = { running: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (running.current.get(p.id) === abort) running.current.delete(p.id);
    }
    setTests((t) => ({ ...t, [p.id]: state }));
  };

  // A new profile is tested straight away.
  const add = (p: Profile) => {
    onChange((ps) => [...ps, p]);
    setView({ kind: "edit", id: p.id, isNew: true });
    void runTest(p);
  };

  const duplicate = (p: Profile) => {
    let name = `${p.name} (copy)`;
    for (let i = 2; profiles.some((x) => x.name === name); i++) name = `${p.name} (copy ${i})`;
    const copy: Profile = { ...structuredClone(p), id: newProfileId(name, profiles.map((x) => x.id)), name };
    const at = profiles.indexOf(p) + 1;
    onChange((ps) => [...ps.slice(0, at), copy, ...ps.slice(at)]);
    setView({ kind: "edit", id: copy.id, isNew: false });
  };

  const move = (i: number, by: -1 | 1) =>
    onChange((ps) => {
      const next = [...ps];
      [next[i], next[i + by]] = [next[i + by]!, next[i]!];
      return next;
    });

  const remove = (id: string) => {
    running.current.get(id)?.abort();
    onChange((ps) => ps.filter((p) => p.id !== id));
  };

  if (view.kind === "pick") {
    return <PickModel settings={settings} profiles={profiles} models={models} onCancel={() => setView({ kind: "list" })} onPicked={add} onError={onError} />;
  }
  if (view.kind === "edit" && editing) {
    return (
      <EditProfile
        settings={settings}
        profile={editing}
        isNew={view.isNew}
        test={tests[editing.id]}
        onTest={() => void runTest(editing)}
        onChange={(patch) => update(editing.id, patch)}
        onDone={() => setView({ kind: "list" })}
        onCancelNew={() => {
          remove(editing.id);
          setView({ kind: "list" });
        }}
      />
    );
  }

  return (
    <div>
      <div className="models-head">
        <h4>Model profiles</h4>
        <div className="spacer" />
        <button className="btn primary small" onClick={() => setView({ kind: "pick" })}>
          + Add model profile
        </button>
      </div>
      <p className="muted small">
        A model profile is a model from your providers with its own settings; the run picker offers these. Settings left blank use the
        defaults from Model behavior. To try a model two ways (say, with and without reasoning), duplicate its profile.
      </p>
      {profiles.length === 0 ? (
        <div className="models-empty">
          <p>No model profiles yet.</p>
          <button className="btn primary" onClick={() => setView({ kind: "pick" })}>
            + Add a model profile
          </button>
        </div>
      ) : (
        <div className="profiles">
          {profiles.map((p, i) => {
            const provider = settings.providers.find((x) => x.id === p.providerId);
            const problem = profileProblem(p, models, settings);
            return (
              <div key={p.id} className="profile-card">
                <div className="profile-main">
                  <div className="profile-title">
                    <b>{p.name}</b>
                    <span className="muted small">
                      {provider?.name ?? p.providerId} · {p.model}
                    </span>
                  </div>
                  <CapabilityChips info={p.info} />
                  <div className="profile-summary muted small">{summary(p, settings)}</div>
                  {tests[p.id]?.running && <div className="muted small">Testing the model…</div>}
                  {problem && <div className="profile-problem small">⚠ {problem}</div>}
                </div>
                <div className="profile-actions">
                  <button className="icon" title="Move up" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move ${p.name} up`}>
                    ↑
                  </button>
                  <button className="icon" title="Move down" disabled={i === profiles.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${p.name} down`}>
                    ↓
                  </button>
                  <button className="btn ghost small" onClick={() => setView({ kind: "edit", id: p.id, isNew: false })}>
                    Edit
                  </button>
                  <button className="btn ghost small" onClick={() => duplicate(p)} title="Another profile of the same model, to try other settings">
                    Duplicate
                  </button>
                  <button className="icon" title="Remove" onClick={() => remove(p.id)} aria-label={`Remove ${p.name}`}>
                    ×
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** What a profile changes from the defaults, in a line. */
function summary(p: Profile, s: PublicSettings): string {
  const parts: string[] = [];
  const reasons = capabilityOf(p.info, "reasoning") !== "no";
  if (reasons && p.reasoning !== "default") parts.push(`reasoning ${p.reasoning}`);
  if (p.maxTokens !== undefined) parts.push(`${p.maxTokens} answer tokens`);
  if (reasons && p.reasoningMaxTokens !== undefined) parts.push(`${p.reasoningMaxTokens} with reasoning`);
  if (p.contextLength !== undefined) parts.push(`context ${shortTokens(p.contextLength)}`);
  if (p.temperature !== undefined) parts.push(`temperature ${p.temperature}`);
  if (p.json !== undefined) parts.push(`JSON: ${p.json}`);
  if (p.requireReason !== undefined) parts.push(p.requireReason ? "asks for a reason" : "no reason asked");
  if (capabilityOf(p.info, "vision") === "yes" && p.screenshots !== "off") parts.push(`screenshots ${p.screenshots === "always" ? "always" : "on request"} (later)`);
  return parts.length ? parts.join(" · ") : `Default settings (${s.maxTokens} answer tokens, temperature ${s.temperature})`;
}

/** Icons for what the model can do. Unknown ones are left out here (the editor shows them). */
function CapabilityChips({ info }: { info: ModelInfo }) {
  const shown = CAPABILITIES.filter((k) => capabilityOf(info, k) === "yes" || isMissing(info, k));
  if (!shown.length && !info.contextMax && !info.detail) return null;
  return (
    <div className="caps">
      {shown.map((k) =>
        isMissing(info, k) ? (
          <span key={k} className="cap missing" title={`Missing. ${CAPABILITY_LABELS[k].missing}`}>
            <span aria-hidden="true">{CAPABILITY_LABELS[k].icon}</span> {CAPABILITY_LABELS[k].label} <span className="cap-state">!</span>
          </span>
        ) : (
          <span key={k} className="cap yes" title={`${CAPABILITY_LABELS[k].help} (${SOURCE_TEXT[info.capabilities[k]?.source ?? "server"]})`}>
            <span aria-hidden="true">{CAPABILITY_LABELS[k].icon}</span> {CAPABILITY_LABELS[k].label}
          </span>
        ),
      )}
      {info.contextMax && <span className="cap info">{shortTokens(info.contextMax)} context</span>}
      {info.detail && <span className="cap info">{info.detail}</span>}
    </div>
  );
}

// ---------- adding: pick a provider's model ----------

function PickModel({
  settings,
  profiles,
  models,
  onCancel,
  onPicked,
  onError,
}: {
  settings: PublicSettings;
  profiles: Profile[];
  models: ProviderModels[] | null;
  onCancel(): void;
  onPicked(p: Profile): void;
  onError(e: unknown): void;
}) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (models ?? []).map((pm) => ({
      provider: settings.providers.find((p) => p.id === pm.providerId),
      pm,
      items: pm.models.filter((m) => !q || m.id.toLowerCase().includes(q)),
    }));
  }, [models, query, settings.providers]);

  const pick = async (providerId: string, model: string) => {
    setBusy(`${providerId}::${model}`);
    let info: ModelInfo = { capabilities: {} };
    try {
      info = await api.describeModel(providerId, model);
    } catch (e) {
      // Still add it: what it can do stays unknown.
      onError(e);
    }
    let name = profileName(model);
    for (let i = 2; profiles.some((p) => p.name === name); i++) name = `${profileName(model)} (${i})`;
    const base: Profile = { id: newProfileId(name, profiles.map((p) => p.id)), name, providerId, model, info, reasoning: "default", screenshots: "off" };
    onPicked(prefill(base, undefined, info));
  };

  return (
    <div>
      <div className="models-head">
        <button className="link" onClick={onCancel}>
          ← Model profiles
        </button>
        <h4>Add a model profile</h4>
      </div>
      <p className="muted small">Pick the model the profile runs. What it can do is looked up when you pick it.</p>
      <input autoFocus placeholder="Search models" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search models" />
      {models === null && <p className="muted">Looking for models…</p>}
      {models !== null && models.length === 0 && <p className="muted">No provider is turned on: turn one on in AI providers (and save).</p>}
      <div className="pick-list">
        {groups.map(({ provider, pm, items }) => (
          <div key={pm.providerId} className="pick-group">
            <div className="pick-group-name">{provider?.name ?? pm.providerId}</div>
            {!pm.ok && <div className="provider-check bad">✗ {pm.error}</div>}
            {pm.ok && items.length === 0 && <div className="muted small">{query ? "No match" : "No models"}</div>}
            {items.map((m) => {
              const key = `${pm.providerId}::${m.id}`;
              const added = profiles.filter((p) => p.providerId === pm.providerId && p.model === m.id).length;
              return (
                <button key={m.id} className="pick-row" onClick={() => void pick(pm.providerId, m.id)} disabled={busy !== null}>
                  <span>{m.id}</span>
                  {m.detail && <span className="chip">{m.detail}</span>}
                  {added > 0 && <span className="muted small">added{added > 1 ? ` ×${added}` : ""}</span>}
                  <span className="spacer" />
                  {busy === key && <span className="muted small">Looking it up…</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- editing a profile ----------

/** A circular arrow drawn around the middle of its box, so it spins in place. */
function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89" />
      <path d="M13.5 2.5v3.2h-3.2" />
    </svg>
  );
}

/** Clicking a known capability flips it (unknown ones aren't shown). */
const NEXT: Record<CapabilityValue, CapabilityValue> = { unknown: "yes", yes: "no", no: "yes" };

function EditProfile({
  settings,
  profile: p,
  isNew,
  test: testState,
  onTest,
  onChange,
  onDone,
  onCancelNew,
}: {
  settings: PublicSettings;
  profile: Profile;
  isNew: boolean;
  test?: TestState;
  onTest(): void;
  onChange(patch: Patch): void;
  onDone(): void;
  onCancelNew(): void;
}) {
  const provider = settings.providers.find((x) => x.id === p.providerId);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);
  const testing = !!testState?.running;

  const setCapability = (k: CapabilityName) =>
    onChange((cur) => {
      const value = NEXT[capabilityOf(cur.info, k)];
      const info: ModelInfo = { ...cur.info, capabilities: { ...cur.info.capabilities, [k]: { value, source: "you" } } };
      return { ...prefill(cur, cur.info, info), info };
    });

  const detect = async () => {
    setDetecting(true);
    setDetectError(null);
    try {
      const found = await api.describeModel(p.providerId, p.model);
      onChange((cur) => learn(cur, found));
    } catch (e) {
      setDetectError(e instanceof Error ? e.message : String(e));
    } finally {
      setDetecting(false);
    }
  };

  // Refresh: ask the server and test the model, together.
  const busy = detecting || testing;
  const refresh = () => {
    void detect();
    onTest();
  };
  const stop = () => {
    if (testState?.running) testState.abort.abort();
  };

  const known = CAPABILITIES.filter((k) => capabilityOf(p.info, k) !== "unknown");
  const reasoning = capabilityOf(p.info, "reasoning");
  const vision = capabilityOf(p.info, "vision");
  const ollama = provider?.kind === "ollama";
  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));

  return (
    <div className="profile-edit">
      <div className="models-head">
        <button className="link" onClick={onDone}>
          ← Model profiles
        </button>
        <h4>{isNew ? "New model profile" : p.name}</h4>
      </div>

      <label className="field">
        <span>Name in the model list</span>
        <input value={p.name} onChange={(e) => onChange({ name: e.target.value })} aria-label="Name" />
      </label>
      <div className="muted small">
        {provider?.name ?? `${p.providerId} (removed)`} · <code>{p.model}</code>
        {p.info.detail ? ` · ${p.info.detail}` : ""}
      </div>

      <div className="caps-head">
        <h4>Capabilities</h4>
        {busy ? (
          <button className="icon refresh spinning" onClick={stop} title="Checking: asking the server and testing the model. Click to stop." aria-label="Stop checking">
            <RefreshIcon />
          </button>
        ) : (
          <button
            className="icon refresh"
            onClick={refresh}
            title="Check again: asks the server, and sends one real request (a login page) to see whether it reasons and whether the server accepts a JSON schema. Uses tokens; may load the model first."
            aria-label="Check the capabilities again"
          >
            <RefreshIcon />
          </button>
        )}
      </div>
      <div className="caps edit">
        {known.length === 0 && !busy && <span className="muted small">None known yet.</span>}
        {known.map((k) => {
          const v = capabilityOf(p.info, k);
          const src = p.info.capabilities[k]?.source;
          const missing = isMissing(p.info, k);
          return (
            <button
              key={k}
              type="button"
              className={`cap ${missing ? "missing" : v}`}
              onClick={() => setCapability(k)}
              title={`${missing ? `Missing. ${CAPABILITY_LABELS[k].missing}` : CAPABILITY_LABELS[k].help}\n${v === "yes" ? "Yes" : "No"}, ${SOURCE_TEXT[src ?? "server"]}. Click to change.`}
              aria-label={`${CAPABILITY_LABELS[k].label}: ${missing ? "missing" : v}`}
            >
              <span aria-hidden="true">{CAPABILITY_LABELS[k].icon}</span> {CAPABILITY_LABELS[k].label}
              <span className="cap-state">{missing ? "!" : v === "yes" ? "✓" : "✗"}</span>
            </button>
          );
        })}
      </div>
      {busy && <p className="muted small">Checking: asking the server and testing the model with one real request (it may have to load first)…</p>}
      {testState && "error" in testState && <p className="provider-check bad">✗ The test didn't work: {testState.error}</p>}
      {detectError && <p className="provider-check bad">✗ {detectError}</p>}
      {(p.info.contextMax || p.info.contextLoaded) && (
        <p className="muted small">
          Context: {p.info.contextMax ? `up to ${shortTokens(p.info.contextMax)}` : ""}
          {p.info.contextLoaded ? `${p.info.contextMax ? ", " : ""}loaded with ${shortTokens(p.info.contextLoaded)}` : ""}
        </p>
      )}

      <h4>Settings</h4>
      {reasoning !== "no" && (
        <div className="field">
          <span>Reasoning{reasoning === "unknown" ? " (if the model can reason)" : ""}</span>
          <div className="segmented" role="radiogroup" aria-label="Reasoning">
            {(["default", "on", "off"] as const).map((r) => (
              <button key={r} type="button" role="radio" aria-checked={p.reasoning === r} className={p.reasoning === r ? "on" : ""} onClick={() => onChange({ reasoning: r })}>
                {r === "default" ? "Model default" : r === "on" ? "On" : "Off"}
              </button>
            ))}
          </div>
        </div>
      )}
      {vision === "yes" && (
        <div className="field">
          <span>Send screenshots (coming later: not sent yet)</span>
          <div className="segmented" role="radiogroup" aria-label="Send screenshots">
            {(["off", "on-request", "always"] as const).map((v) => (
              <button key={v} type="button" role="radio" aria-checked={p.screenshots === v} className={p.screenshots === v ? "on" : ""} onClick={() => onChange({ screenshots: v })}>
                {v === "off" ? "Off" : v === "on-request" ? "When it asks" : "Always"}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="row">
        {ollama && (
          <label className="field narrow" title="Sent to Ollama with every request (num_ctx). Page snapshots need room: 8192 or more.">
            <span>Context (tokens)</span>
            <input
              type="number"
              min={2048}
              step={1024}
              placeholder={String(provider?.contextLength ?? OLLAMA_DEFAULT_CONTEXT)}
              value={p.contextLength ?? ""}
              onChange={(e) => onChange({ contextLength: num(e.target.value) })}
            />
          </label>
        )}
        <label className="field narrow">
          <span>Max answer tokens</span>
          <input type="number" min={64} step={64} placeholder={String(settings.maxTokens)} value={p.maxTokens ?? ""} onChange={(e) => onChange({ maxTokens: num(e.target.value) })} />
        </label>
        {reasoning !== "no" && (
          <label className="field narrow" title="Used when reasoning is on: the reasoning and the answer share this limit">
            <span>… with reasoning on</span>
            <input
              type="number"
              min={64}
              step={256}
              placeholder={String(settings.reasoningMaxTokens)}
              value={p.reasoningMaxTokens ?? ""}
              onChange={(e) => onChange({ reasoningMaxTokens: num(e.target.value) })}
            />
          </label>
        )}
        <label className="field narrow">
          <span>Temperature</span>
          <input type="number" min={0} max={2} step={0.1} placeholder={String(settings.temperature)} value={p.temperature ?? ""} onChange={(e) => onChange({ temperature: num(e.target.value) })} />
        </label>
      </div>
      <div className="row">
        <label className="field">
          <span>JSON output</span>
          <select value={p.json ?? ""} onChange={(e) => onChange({ json: (e.target.value || undefined) as Profile["json"] })}>
            <option value="">Default ({JSON_LABELS[settings.json]})</option>
            {Object.entries(JSON_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Ask for a reason before every action</span>
          <select
            value={p.requireReason === undefined ? "" : p.requireReason ? "yes" : "no"}
            onChange={(e) => onChange({ requireReason: e.target.value === "" ? undefined : e.target.value === "yes" })}
          >
            <option value="">Default ({settings.requireReason ? "yes" : "no"})</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        </label>
      </div>
      <p className="muted small">Blank fields use the defaults from Model behavior.</p>

      <div className="modal-actions">
        {isNew && (
          <button className="btn ghost" onClick={onCancelNew}>
            Don't add this profile
          </button>
        )}
        <button className="btn" onClick={onDone} disabled={!p.name.trim()}>
          Done
        </button>
      </div>
    </div>
  );
}
