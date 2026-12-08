/**
 * Settings → Model profiles: the model profiles the run pickers offer. A profile is a provider's model plus
 * its own settings; Duplicate makes another profile of the same model with different settings.
 * Edits go into the dialog's draft and are saved with the dialog's Save.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type ModelInfo, type Profile, type ProviderModels, type PublicSettings, type Settings } from "../api.ts";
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
} from "../../src/server/profiles.ts";
import { profileProblem } from "../models.ts";

interface Props {
  settings: PublicSettings;
  /** The profiles being edited (the dialog's draft). */
  profiles: Profile[];
  /** Changes the profiles from their latest state (answers from the server arrive later). */
  onChange(update: (profiles: Profile[]) => Profile[]): void;
  /** Where the pickers start: for runs (the decider) and for the helpers (writing steps from text, …). */
  defaults: Settings["defaultProfiles"];
  onDefaults(next: Settings["defaultProfiles"]): void;
  /** The providers' model lists (null while looking). */
  models: ProviderModels[] | null;
  startAdding?: boolean;
  /** Open on this profile's settings. */
  editProfile?: string;
  onError(e: unknown): void;
}

type View = { kind: "list" } | { kind: "pick" } | { kind: "edit"; id: string; isNew: boolean };
type Patch = Partial<Profile> | ((p: Profile) => Partial<Profile>);
/** Checking what a profile's model can do: running (loading it first, maybe), or how it went. */
type CheckState = { running: true; abort: AbortController; loading: boolean } | { running: false; error?: string };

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

export function ModelsPanel({ settings, profiles, onChange, defaults, onDefaults, models, startAdding, editProfile, onError }: Props) {
  const [view, setView] = useState<View>(
    startAdding ? { kind: "pick" } : editProfile && profiles.some((p) => p.id === editProfile) ? { kind: "edit", id: editProfile, isNew: false } : { kind: "list" },
  );
  const editing = view.kind === "edit" ? profiles.find((p) => p.id === view.id) : undefined;

  const update = (id: string, patch: Patch) =>
    onChange((ps) => ps.map((p) => (p.id === id ? { ...p, ...(typeof patch === "function" ? patch(p) : patch) } : p)));

  // Checks, by profile id. They go on while the editor is closed; closing Settings stops them.
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  const running = useRef(new Map<string, AbortController>());
  useEffect(() => () => running.current.forEach((a) => a.abort()), []);
  // Models checked here, whose capabilities the server has cached since the list was fetched.
  const [checkedHere, setCheckedHere] = useState<Set<string>>(new Set());

  const listed = (providerId: string, model: string) => models?.find((m) => m.providerId === providerId)?.models.find((m) => m.id === model);
  /** Checking needs the model loaded first: it's known not to be in memory, and nothing is cached. */
  const needsLoad = (providerId: string, model: string, refresh: boolean) => {
    const m = listed(providerId, model);
    return m?.loaded === false && (refresh || (!m.tested && !checkedHere.has(`${providerId}::${model}`)));
  };

  const check = async (p: Profile, refresh: boolean) => {
    running.current.get(p.id)?.abort();
    const abort = new AbortController();
    running.current.set(p.id, abort);
    setChecks((c) => ({ ...c, [p.id]: { running: true, abort, loading: needsLoad(p.providerId, p.model, refresh) } }));
    let state: CheckState;
    try {
      const r = await api.checkModel(p.providerId, p.model, refresh, abort.signal);
      update(p.id, (cur) => learn(cur, r.info));
      if (!r.error) setCheckedHere((s) => new Set(s).add(`${p.providerId}::${p.model}`));
      state = { running: false, ...(r.error ? { error: r.error } : {}) };
    } catch (e) {
      if (abort.signal.aborted) {
        setChecks(({ [p.id]: _, ...rest }) => rest);
        return;
      }
      state = { running: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (running.current.get(p.id) === abort) running.current.delete(p.id);
    }
    setChecks((c) => ({ ...c, [p.id]: state }));
  };

  // A new profile is checked straight away (from the cache when its model was checked before).
  const add = (providerId: string, model: string) => {
    let name = profileName(model);
    for (let i = 2; profiles.some((p) => p.name === name); i++) name = `${profileName(model)} (${i})`;
    const p: Profile = { id: newProfileId(name, profiles.map((x) => x.id)), name, providerId, model, info: { capabilities: {} }, reasoning: "default", screenshots: "off" };
    onChange((ps) => [...ps, p]);
    setView({ kind: "edit", id: p.id, isNew: true });
    void check(p, false);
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
    return (
      <PickModel
        settings={settings}
        profiles={profiles}
        models={models}
        needsLoad={(providerId, model) => needsLoad(providerId, model, false)}
        onCancel={() => setView({ kind: "list" })}
        onPicked={add}
      />
    );
  }
  if (view.kind === "edit" && editing) {
    return (
      <EditProfile
        settings={settings}
        profile={editing}
        isNew={view.isNew}
        check={checks[editing.id]}
        needsLoad={needsLoad(editing.providerId, editing.model, true)}
        onRefresh={() => void check(editing, true)}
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
      {profiles.length > 0 && <DefaultProfiles settings={settings} profiles={profiles} defaults={defaults} onDefaults={onDefaults} />}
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
                    {defaults.decider === p.id && <span className="default-tag" title="Runs start on this profile">default for runs</span>}
                    {defaults.helpers === p.id && <span className="default-tag" title="Writing steps from text and the other AI helpers start on this profile">default for AI helpers</span>}
                    <span className="muted small">
                      {provider?.name ?? p.providerId} · {p.model}
                    </span>
                  </div>
                  <CapabilityChips info={p.info} />
                  <div className="profile-summary muted small">{summary(p, settings)}</div>
                  {checks[p.id]?.running && <div className="muted small">{(checks[p.id] as { loading: boolean }).loading ? "Model loading…" : "Checking…"}</div>}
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

const LAST_PICKED = "";

/** The two defaults: which profile the run picker starts on, and which the helpers start on. */
function DefaultProfiles({ settings, profiles, defaults, onDefaults }: { settings: PublicSettings; profiles: Profile[]; defaults: Settings["defaultProfiles"]; onDefaults(next: Settings["defaultProfiles"]): void }) {
  const has = (id: string | undefined) => !!id && profiles.some((p) => p.id === id);
  const set = (key: "decider" | "helpers", value: string) => {
    const { [key]: _, ...rest } = defaults;
    onDefaults(value === LAST_PICKED ? rest : { ...rest, [key]: value });
  };
  const options = profiles.map((p) => {
    const provider = settings.providers.find((x) => x.id === p.providerId);
    return (
      <option key={p.id} value={p.id}>
        {p.name} ({provider?.name ?? p.providerId})
      </option>
    );
  });
  return (
    <div className="default-profiles">
      <label className="field">
        <span>Default for runs</span>
        <select
          value={defaults.decider === "human" || has(defaults.decider) ? defaults.decider : LAST_PICKED}
          onChange={(e) => set("decider", e.target.value)}
          aria-label="Default model profile for runs"
        >
          <option value={LAST_PICKED}>The last one picked</option>
          <option value="human">Me, in the browser</option>
          {options}
        </select>
        <span className="muted small">The model that decides each action when a test runs.</span>
      </label>
      <label className="field">
        <span>Default for AI helpers</span>
        <select value={has(defaults.helpers) ? defaults.helpers : LAST_PICKED} onChange={(e) => set("helpers", e.target.value)} aria-label="Default model profile for AI helpers">
          <option value={LAST_PICKED}>The last one picked</option>
          {options}
        </select>
        <span className="muted small">For “Write steps from text” and the other places a model helps you outside runs.</span>
      </label>
    </div>
  );
}

/** What a profile changes from the defaults, in a line. */
function summary(p: Profile, s: PublicSettings): string {
  const parts: string[] = [];
  const reasons = capabilityOf(p.info, "reasoning") === "yes";
  if (reasons && p.reasoning !== "default") parts.push(`reasoning ${p.reasoning}`);
  if (p.maxTokens !== undefined) parts.push(`${p.maxTokens} answer tokens`);
  if (reasons && p.reasoningMaxTokens !== undefined) parts.push(`${p.reasoningMaxTokens} with reasoning`);
  if (p.contextLength !== undefined) parts.push(`context ${shortTokens(p.contextLength)}`);
  if (p.temperature !== undefined) parts.push(`temperature ${p.temperature}`);
  if (p.json !== undefined) parts.push(`JSON: ${p.json}`);
  if (p.requireReason !== undefined) parts.push(p.requireReason ? "asks for a reason" : "no reason asked");
  if (capabilityOf(p.info, "vision") === "yes" && p.screenshots !== "off") parts.push(`screenshots ${p.screenshots === "always" ? "always" : "on request"}`);
  return parts.length ? parts.join(" · ") : `Default settings (${s.maxTokens} answer tokens, temperature ${s.temperature})`;
}

/** What the model is known to have, and what it is known to lack and needs (red, "!"); nothing else. */
const shownCapabilities = (info: ModelInfo) => CAPABILITIES.filter((k) => capabilityOf(info, k) === "yes" || isMissing(info, k));

/** Icons for what the model can do. */
function CapabilityChips({ info, extra = true }: { info: ModelInfo; extra?: boolean }) {
  const shown = shownCapabilities(info);
  if (!shown.length && (!extra || (!info.contextMax && !info.detail))) return null;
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
      {extra && info.contextMax && <span className="cap info">{shortTokens(info.contextMax)} context</span>}
      {extra && info.detail && <span className="cap info">{info.detail}</span>}
    </div>
  );
}

// ---------- adding: pick a provider's model ----------

/** Asks before something loads a model into the server's memory. */
function ConfirmLoad({ text, onCancel, onConfirm }: { text: string; onCancel(): void; onConfirm(): void }) {
  // Escape closes this box only, not the Settings dialog under it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);
  // On the page itself: inside the Settings dialog, "fixed" would be relative to the dialog.
  return createPortal(
    <div className="confirm-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="confirm" role="alertdialog" aria-modal="true" aria-label="Load the model">
        <p>{text}</p>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn primary" onClick={onConfirm} autoFocus>
            Load the model
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function PickModel({
  settings,
  profiles,
  models,
  needsLoad,
  onCancel,
  onPicked,
}: {
  settings: PublicSettings;
  profiles: Profile[];
  models: ProviderModels[] | null;
  needsLoad(providerId: string, model: string): boolean;
  onCancel(): void;
  onPicked(providerId: string, model: string): void;
}) {
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<{ providerId: string; model: string } | null>(null);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (models ?? []).map((pm) => ({
      provider: settings.providers.find((p) => p.id === pm.providerId),
      pm,
      items: pm.models.filter((m) => !q || m.id.toLowerCase().includes(q)),
    }));
  }, [models, query, settings.providers]);

  const pick = (providerId: string, model: string) => (needsLoad(providerId, model) ? setConfirm({ providerId, model }) : onPicked(providerId, model));

  return (
    <div>
      <div className="models-head">
        <button className="link" onClick={onCancel}>
          ← Model profiles
        </button>
        <h4>Add a model profile</h4>
      </div>
      <p className="muted small">Pick the model the profile runs.</p>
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
              const added = profiles.filter((p) => p.providerId === pm.providerId && p.model === m.id).length;
              return (
                <button key={m.id} className="pick-row" onClick={() => pick(pm.providerId, m.id)}>
                  <span>{m.id}</span>
                  {m.detail && <span className="chip">{m.detail}</span>}
                  {added > 0 && <span className="muted small">added{added > 1 ? ` ×${added}` : ""}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {confirm && (
        <ConfirmLoad
          text="Creating a profile from this model requires loading this model."
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            setConfirm(null);
            onPicked(confirm.providerId, confirm.model);
          }}
        />
      )}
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

function EditProfile({
  settings,
  profile: p,
  isNew,
  check,
  needsLoad,
  onRefresh,
  onChange,
  onDone,
  onCancelNew,
}: {
  settings: PublicSettings;
  profile: Profile;
  isNew: boolean;
  check?: CheckState;
  /** Checking again would load the model first. */
  needsLoad: boolean;
  onRefresh(): void;
  onChange(patch: Patch): void;
  onDone(): void;
  onCancelNew(): void;
}) {
  const provider = settings.providers.find((x) => x.id === p.providerId);
  const [confirm, setConfirm] = useState(false);
  const busy = !!check?.running;
  const stop = () => {
    if (check?.running) check.abort.abort();
  };

  const reasoning = capabilityOf(p.info, "reasoning");
  const vision = capabilityOf(p.info, "vision");
  const ollama = provider?.kind === "ollama";
  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));

  const head = (
    <div className="models-head">
      <button className="link" onClick={onDone}>
        ← Model profiles
      </button>
      <h4>{isNew ? "New model profile" : p.name}</h4>
    </div>
  );

  // While the model loads for its check, that's all there is to show.
  if (check?.running && check.loading) {
    return (
      <div className="profile-edit">
        {head}
        <div className="model-loading">
          <p>Model loading…</p>
          <button className="btn ghost small" onClick={isNew ? onCancelNew : stop}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="profile-edit">
      {head}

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
          <button className="icon refresh spinning" onClick={stop} title="Checking. Click to stop." aria-label="Stop checking">
            <RefreshIcon />
          </button>
        ) : (
          <button
            className="icon refresh"
            onClick={() => (needsLoad ? setConfirm(true) : onRefresh())}
            title="Check again: asks the server, and sends one real request (a login page) to see whether it reasons and whether the server accepts a JSON schema."
            aria-label="Check the capabilities again"
          >
            <RefreshIcon />
          </button>
        )}
      </div>
      {shownCapabilities(p.info).length ? <CapabilityChips info={p.info} extra={false} /> : !busy && <p className="muted small">None known yet.</p>}
      {check && !check.running && check.error && <p className="provider-check bad">✗ The check didn't work: {check.error}</p>}
      {confirm && (
        <ConfirmLoad
          text="Checking this model again requires loading it."
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            onRefresh();
          }}
        />
      )}
      {(p.info.contextMax || p.info.contextLoaded) && (
        <p className="muted small">
          Context: {p.info.contextMax ? `up to ${shortTokens(p.info.contextMax)}` : ""}
          {p.info.contextLoaded ? `${p.info.contextMax ? ", " : ""}loaded with ${shortTokens(p.info.contextLoaded)}` : ""}
        </p>
      )}

      <h4>Settings</h4>
      {reasoning === "yes" && (
        <div className="field">
          <span>Reasoning</span>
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
        <div
          className="field"
          title={
            "A screenshot of the visible part of the page, with the page text. Always: with every decision (more tokens, better for pages that are mostly pictures or icons). " +
            "When it asks: the model may ask for one when the text isn't enough. Fields and text showing a variable's value or a password are greyed out on it."
          }
        >
          <span>Send screenshots</span>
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
        {reasoning === "yes" && (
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
