import { useState } from "react";
import { api, type PublicSettings } from "../api.ts";
import { Modal } from "./Modal.tsx";

export interface ConnectResult {
  settings: PublicSettings;
  /** The model profile made for the chosen model. */
  profileId: string;
}

/** Paste an API link (LM Studio or any OpenAI-compatible server), check it, then pick one of its models. */
export function ConnectDialog({ onClose, onConnected }: { onClose(): void; onConnected(r: ConnectResult): void }) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ settings: PublicSettings; providerId: string; models: { id: string; detail?: string }[] } | null>(null);
  const [model, setModel] = useState("");
  const [adding, setAdding] = useState(false);

  const use = async () => {
    if (!found) return;
    setAdding(true);
    setError(null);
    try {
      const r = await api.addProfile(found.providerId, model);
      onConnected(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setAdding(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.connectProvider(url, name || undefined, apiKey || undefined);
      setFound(r);
      setModel(r.suggestedModel ?? r.models[0]?.id ?? "");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Use a model from an API link" onClose={onClose}>
      {!found ? (
        <form
          className="connect"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <p className="muted small">
            Paste the address of an LM Studio server (or any OpenAI-compatible API), on this computer or another one. Any form works:{" "}
            <code>localhost:1234</code>, <code>http://192.168.1.20:1234/v1</code>, or a full <code>…/v1/chat/completions</code> link.
            In LM Studio, start the server from the Developer tab (or <code>lms server start</code>).
          </p>
          <label className="field">
            <span>API link</span>
            <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:1234/v1" aria-label="API link" />
          </label>
          <label className="field">
            <span>Name (optional)</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="LM Studio" />
          </label>
          {showKey ? (
            <label className="field">
              <span>API key</span>
              <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="only if the server asks for one" />
            </label>
          ) : (
            <button type="button" className="link small" onClick={() => setShowKey(true)}>
              The server needs an API key
            </button>
          )}
          {error && <p className="error-text">✗ {error}</p>}
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={!url.trim() || busy}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          </div>
        </form>
      ) : (
        <div className="connect">
          <p className="provider-check ok">
            ✓ Connected to <b>{found.settings.providers.find((p) => p.id === found.providerId)?.name}</b> (
            {found.settings.providers.find((p) => p.id === found.providerId)?.endpoint}). It's saved in your providers.
          </p>
          <label className="field">
            <span>Model</span>
            <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
              {found.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                  {m.detail ? `  (${m.detail})` : ""}
                </option>
              ))}
            </select>
          </label>
          <p className="muted small">
            Models that aren't loaded yet are loaded by LM Studio on first use, which can take a while. A model profile is made for it in Settings → Model profiles,
            where you can change its settings.
          </p>
          {error && <p className="error-text">✗ {error}</p>}
          <div className="modal-actions">
            <button className="btn primary" disabled={!model || adding} onClick={() => void use()}>
              {adding ? "Testing the model…" : "Use this model"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
