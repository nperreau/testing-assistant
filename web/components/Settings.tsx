import { useState } from "react";
import { api, type Provider, type ProviderModels, type PublicSettings, type Settings } from "../api.ts";
import { BrowserPicker } from "./BrowserPicker.tsx";
import { ModelsPanel } from "./Models.tsx";
import { Modal } from "./Modal.tsx";

interface Props {
  settings: PublicSettings;
  /** The providers' model lists, for adding models (null while looking). */
  models: ProviderModels[] | null;
  initialTab?: SettingsTab;
  /** Open Model profiles on "Add model profile". */
  startAdding?: boolean;
  /** Open Model profiles on this profile's settings. */
  editProfile?: string;
  onClose(): void;
  onSaved(s: PublicSettings): void;
  onError(e: unknown): void;
}

const KIND_LABELS: Record<Provider["kind"], string> = { ollama: "Ollama API", "openai-compatible": "OpenAI-compatible", anthropic: "Anthropic API" };

const TABS = [
  { id: "appearance", label: "Appearance" },
  { id: "models", label: "Model profiles" },
  { id: "providers", label: "AI providers" },
  { id: "behavior", label: "Model behavior" },
  { id: "browser", label: "Browser" },
] as const;
export type SettingsTab = (typeof TABS)[number]["id"];

const THEMES: { id: Settings["theme"]; label: string; hint: string }[] = [
  { id: "system", label: "System", hint: "Follow this computer" },
  { id: "light", label: "Light", hint: "Always light" },
  { id: "dark", label: "Dark", hint: "Always dark" },
];

export function SettingsDialog({ settings, models, initialTab, startAdding, editProfile, onClose, onSaved, onError }: Props) {
  const [s, setS] = useState<PublicSettings>(structuredClone(settings));
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [checks, setChecks] = useState<Record<string, ProviderModels | "checking">>({});
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? "appearance");

  const setProvider = (id: string, patch: Partial<Provider>) =>
    setS({ ...s, providers: s.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

  const check = async (p: Provider) => {
    setChecks((c) => ({ ...c, [p.id]: "checking" }));
    try {
      const r = await api.checkProvider(p, keys[p.id] || undefined);
      setChecks((c) => ({ ...c, [p.id]: r }));
    } catch (e) {
      setChecks((c) => ({ ...c, [p.id]: { providerId: p.id, ok: false, models: [], error: String(e) } }));
    }
  };

  const addCustom = () => {
    let n = 1;
    while (s.providers.some((p) => p.id === `custom-${n}`)) n++;
    setS({
      ...s,
      providers: [
        ...s.providers,
        { id: `custom-${n}`, name: `Custom ${n}`, kind: "openai-compatible", endpoint: "http://localhost:8000/v1", enabled: true, hasKey: false },
      ],
    });
  };

  const save = async () => {
    setSaving(true);
    try {
      const plain: Settings = { ...s, providers: s.providers.map(({ hasKey: _h, ...p }) => p) };
      onSaved(await api.saveSettings(plain, keys));
    } catch (e) {
      onError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Settings" onClose={onClose} wide>
      <div className="settings">
        <nav className="settings-tabs" role="tablist" aria-label="Settings">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              id={`settings-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`settings-panel-${t.id}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>

        {/* Panels stay mounted while hidden, so edits and the browser install survive switching tabs. */}
        <section className="settings-panel" role="tabpanel" id="settings-panel-appearance" aria-labelledby="settings-tab-appearance" hidden={tab !== "appearance"}>
          <h4>Theme</h4>
          <div className="theme-choice" role="radiogroup" aria-label="Theme">
            {THEMES.map((t) => (
              <label key={t.id}>
                <input type="radio" name="theme" checked={(s.theme ?? "system") === t.id} onChange={() => setS({ ...s, theme: t.id })} />
                <span>
                  {t.label}
                  <br />
                  <span className="muted small">{t.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </section>

        <section className="settings-panel" role="tabpanel" id="settings-panel-models" aria-labelledby="settings-tab-models" hidden={tab !== "models"}>
          <ModelsPanel
            settings={s}
            profiles={s.profiles}
            onChange={(update) => setS((cur) => ({ ...cur, profiles: update(cur.profiles) }))}
            defaults={s.defaultProfiles ?? {}}
            onDefaults={(defaultProfiles) => setS((cur) => ({ ...cur, defaultProfiles }))}
            models={models}
            startAdding={startAdding}
            editProfile={editProfile}
            onError={onError}
          />
        </section>

        <section className="settings-panel" role="tabpanel" id="settings-panel-providers" aria-labelledby="settings-tab-providers" hidden={tab !== "providers"}>
          <h4>AI providers</h4>
          <p className="muted small">
            Turn on the servers you use, then make a model profile for each model you want to run, in Model profiles. Ollama is called through its native API (its OpenAI-style endpoint cuts long prompts to 2048 tokens). Anthropic (Claude) takes an API key from console.anthropic.com, or none if you signed in with <code>ant auth login</code>.
          </p>
          <div className="providers">
            {s.providers.map((p) => {
              const c = checks[p.id];
              return (
                <div key={p.id} className={`provider ${p.enabled ? "" : "off"}`}>
                  <div className="provider-head">
                    <label className="switch">
                      <input type="checkbox" checked={p.enabled} onChange={(e) => setProvider(p.id, { enabled: e.target.checked })} />
                      <span />
                    </label>
                    <input className="provider-name" value={p.name} onChange={(e) => setProvider(p.id, { name: e.target.value })} aria-label="Provider name" />
                    <span className="chip">{KIND_LABELS[p.kind]}</span>
                    <div className="spacer" />
                    <button className="btn ghost small" onClick={() => void check(p)} disabled={c === "checking"}>
                      {c === "checking" ? "Checking…" : "Test"}
                    </button>
                    {p.id.startsWith("custom-") && (
                      <button className="icon" title="Remove" onClick={() => setS({ ...s, providers: s.providers.filter((x) => x.id !== p.id) })}>
                        ×
                      </button>
                    )}
                  </div>
                  {p.enabled && (
                    <div className="provider-body">
                      <label className="field">
                        <span>{p.kind === "openai-compatible" ? "API link (any form: localhost:1234, …/v1, …/v1/chat/completions)" : "Endpoint"}</span>
                        <input value={p.endpoint} onChange={(e) => setProvider(p.id, { endpoint: e.target.value })} />
                      </label>
                      {p.kind === "ollama" ? null : (
                        <label className="field">
                          <span>API key {p.hasKey && !keys[p.id] && <span className="chip ok">saved</span>}</span>
                          <input
                            type="password"
                            autoComplete="off"
                            placeholder={
                              p.hasKey ? "•••••• (type to replace)" : p.kind === "anthropic" ? "sk-ant-… (or sign in with: ant auth login)" : "not needed for local servers"
                            }
                            value={keys[p.id] ?? ""}
                            onChange={(e) => setKeys({ ...keys, [p.id]: e.target.value })}
                          />
                        </label>
                      )}
                      {p.kind === "anthropic" && (
                        <label className="check">
                          <input type="checkbox" checked={p.promptCaching !== false} onChange={(e) => setProvider(p.id, { promptCaching: e.target.checked })} />
                          <span>
                            Prompt caching
                            <br />
                            <span className="muted small">
                              Keeps the system prompt cached between requests: from the second request on, that part costs a tenth or less and answers start sooner. Writing it to the cache costs 25% more, once every 5 minutes.
                            </span>
                          </span>
                        </label>
                      )}
                    </div>
                  )}
                  {c && c !== "checking" && (
                    <div className={`provider-check ${c.ok ? "ok" : "bad"}`}>
                      {c.ok
                        ? c.models.length
                          ? `✓ ${c.models.length} model${c.models.length === 1 ? "" : "s"}: ${c.models.slice(0, 8).map((m) => m.id).join(", ")}${c.models.length > 8 ? ", …" : ""}`
                          : "✓ Reachable, but it offers no models"
                        : `✗ ${c.error}`}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <button className="btn ghost" onClick={addCustom}>
            + Add an OpenAI-compatible server
          </button>
        </section>

        <section className="settings-panel" role="tabpanel" id="settings-panel-behavior" aria-labelledby="settings-tab-behavior" hidden={tab !== "behavior"}>
          <div>
            <h4>Model behavior</h4>
            <p className="muted small">Defaults for every model profile. A model profile can set its own token limits, temperature, JSON output and reason asking.</p>
            <label className="field">
              <span>JSON output</span>
              <select value={s.json} onChange={(e) => setS({ ...s, json: e.target.value as Settings["json"] })}>
                <option value="auto">Automatic (best the server supports)</option>
                <option value="native-schema">Server enforces the schema</option>
                <option value="json-mode">Server JSON mode</option>
                <option value="prompt-only">Prompt only (parse the text)</option>
              </select>
            </label>
            <div className="row">
              <label className="field narrow">
                <span>Temperature</span>
                <input type="number" min={0} max={2} step={0.1} value={s.temperature} onChange={(e) => setS({ ...s, temperature: Number(e.target.value) })} />
              </label>
              <label className="field narrow">
                <span>Max answer tokens</span>
                <input type="number" min={64} step={64} value={s.maxTokens} onChange={(e) => setS({ ...s, maxTokens: Number(e.target.value) || 1024 })} />
              </label>
              <label className="field narrow" title="Used when a model's reasoning is on: the reasoning and the answer share this limit">
                <span>… with reasoning on</span>
                <input
                  type="number"
                  min={64}
                  step={256}
                  value={s.reasoningMaxTokens}
                  onChange={(e) => setS({ ...s, reasoningMaxTokens: Number(e.target.value) || 4096 })}
                />
              </label>
              <label className="field narrow">
                <span>Max actions per step</span>
                <input type="number" min={1} max={30} value={s.maxActionsPerStep} onChange={(e) => setS({ ...s, maxActionsPerStep: Number(e.target.value) || 8 })} />
              </label>
              <label className="field narrow" title="Give up on a step after this many attempts in a row that didn't work">
                <span>Max failures in a row</span>
                <input type="number" min={1} max={30} value={s.maxFailuresInARow} onChange={(e) => setS({ ...s, maxFailuresInARow: Number(e.target.value) || 4 })} />
              </label>
              <label className="field narrow" title="How long a page may take to load before the attempt counts as failed">
                <span>Page load timeout (s)</span>
                <input type="number" min={1} max={600} value={s.pageLoadTimeout} onChange={(e) => setS({ ...s, pageLoadTimeout: Number(e.target.value) || 30 })} />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={s.requireReason} onChange={(e) => setS({ ...s, requireReason: e.target.checked })} />
              Ask the model for a reason before every action
            </label>
          </div>
        </section>

        <section className="settings-panel" role="tabpanel" id="settings-panel-browser" aria-labelledby="settings-tab-browser" hidden={tab !== "browser"}>
          <div>
            <h4>Browser</h4>
            <BrowserPicker value={s.channel} onChange={(channel) => setS({ ...s, channel })} onError={onError} />
            <label className="check">
              <input type="checkbox" checked={s.headed} onChange={(e) => setS({ ...s, headed: e.target.checked })} />
              Show the browser window by default
            </label>
          </div>
        </section>
      </div>
      <footer className="modal-foot">
        <span className="muted small">API keys are stored in .explorer/secrets.env on this computer and never shown again.</span>
        <div className="spacer" />
        <button className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" onClick={() => void save()} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
      </footer>
    </Modal>
  );
}
