import { useState } from "react";
import { api, ApiError, type PublicSettings, type SquashImported, type SquashImportOptions, type SquashPreview } from "../api.ts";
import { Modal } from "./Modal.tsx";

interface Props {
  settings: PublicSettings;
  /** Site URL to offer when none was used for an import before (the open test's). */
  baseURL?: string;
  onSettings(s: PublicSettings): void;
  /** Called after an import with the tests written (the first one gets opened). */
  onImported(ids: string[]): void;
  onClose(): void;
}

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/** Import test cases from Squash TM: connect, give ids or links, check the steps, import. */
export function SquashImport({ settings, baseURL, onSettings, onImported, onClose }: Props) {
  const sq = settings.squash;
  const connected = !!sq && settings.squashHasSecret;

  // ---- connection ----
  const [editing, setEditing] = useState(!connected);
  const [url, setUrl] = useState(sq?.url ?? "");
  const [auth, setAuth] = useState<"token" | "basic">(sq?.auth ?? "token");
  const [username, setUsername] = useState(sq?.username ?? "");
  const [secret, setSecret] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const keepSecret = connected && sq?.auth === auth;

  const connect = async () => {
    setConnecting(true);
    setConnectError(null);
    try {
      const s = await api.squashConnect({ url, auth, username: auth === "basic" ? username : undefined, secret: secret || undefined });
      onSettings(s);
      setUrl(s.squash?.url ?? url);
      setSecret("");
      setEditing(false);
    } catch (e) {
      setConnectError(message(e));
    } finally {
      setConnecting(false);
    }
  };

  // ---- test cases ----
  const [refs, setRefs] = useState("");
  const [opts, setOpts] = useState<SquashImportOptions>({ checks: true, prerequisite: false });
  const [reading, setReading] = useState(false);
  const [preview, setPreview] = useState<SquashPreview | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Record<number, boolean>>({});
  const [datasets, setDatasets] = useState<Record<number, number | undefined>>({});
  const [site, setSite] = useState(sq?.baseURL ?? baseURL ?? "");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [done, setDone] = useState<SquashImported | null>(null);

  const read = async () => {
    setReading(true);
    setReadError(null);
    setPreview(null);
    try {
      const p = await api.squashPreview(refs, opts);
      setPreview(p);
      setChosen(Object.fromEntries(p.results.filter((r) => r.ok).map((r) => [r.test.testCaseId, true])));
      setDatasets({});
    } catch (e) {
      setReadError(message(e));
    } finally {
      setReading(false);
    }
  };

  const setOption = (patch: Partial<SquashImportOptions>) => {
    setOpts((o) => ({ ...o, ...patch }));
    setPreview(null); // the steps shown would no longer match
  };

  const ok = preview?.results.flatMap((r) => (r.ok ? [r] : [])) ?? [];
  const picked = ok.filter((r) => chosen[r.test.testCaseId]);

  const doImport = async () => {
    setImporting(true);
    setImportError(null);
    try {
      const items = picked.map((r) => ({ testCaseId: r.test.testCaseId, datasetId: datasets[r.test.testCaseId] }));
      const result = await api.squashImport(items, site.trim(), opts);
      onSettings(result.settings); // the site URL is remembered for next time
      setDone(result);
      const ids = result.results.flatMap((r) => (r.ok ? [r.id] : []));
      const clean = result.results.every((r) => r.ok && !r.valueConflicts.length && !r.warnings.length);
      if (ids.length && clean) onImported(ids);
    } catch (e) {
      setImportError(message(e));
    } finally {
      setImporting(false);
    }
  };

  if (done) {
    const ids = done.results.flatMap((r) => (r.ok ? [r.id] : []));
    return (
      <Modal title="Import from Squash TM" onClose={() => (ids.length ? onImported(ids) : onClose())} wide>
        <ul className="squash-results">
          {done.results.map((r) =>
            r.ok ? (
              <li key={r.id}>
                <b>{r.name}</b> <span className="chip ok">{r.created ? "created" : "updated"}</span>
                {r.valuesWritten.length > 0 && <div className="muted small">Values saved: {r.valuesWritten.map((v) => `{{${v}}}`).join(", ")}</div>}
                {r.valueConflicts.length > 0 && (
                  <div className="notice warn">
                    {r.valueConflicts.map((v) => `{{${v}}}`).join(", ")} already had another value (values are shared by all tests): kept the old one. Change it under
                    Variables if this test needs the dataset's.
                  </div>
                )}
                {r.warnings.map((w) => (
                  <div key={w} className="notice warn">
                    {w}
                  </div>
                ))}
              </li>
            ) : (
              <li key={r.testCaseId}>
                <div className="notice bad">
                  Test case {r.testCaseId}: {r.error}
                </div>
              </li>
            ),
          )}
        </ul>
        <div className="modal-actions">
          <button className="btn primary" onClick={() => (ids.length ? onImported(ids) : onClose())}>
            {ids.length ? "Open the imported test" : "Close"}
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Import from Squash TM" onClose={onClose} wide>
      <section className="squash-conn">
        <h4>Squash TM</h4>
        {!editing && sq ? (
          <div className="row squash-connected">
            <span className="chip ok">connected</span>
            <span>{sq.url}</span>
            <span className="muted small">{sq.auth === "token" ? "API token" : `user ${sq.username ?? ""}`}</span>
            <div className="spacer" />
            <button className="btn ghost small" onClick={() => setEditing(true)}>
              Change
            </button>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void connect();
            }}
          >
            <label className="field">
              <span>Address (any Squash TM page, e.g. https://squash.example.com/squash)</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://squash.example.com/squash" autoFocus />
            </label>
            <div className="row">
              <label className="field narrow">
                <span>Sign in with</span>
                <select value={auth} onChange={(e) => setAuth(e.target.value as "token" | "basic")}>
                  <option value="token">API token</option>
                  <option value="basic">User name and password</option>
                </select>
              </label>
              {auth === "basic" && (
                <label className="field">
                  <span>User name</span>
                  <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
                </label>
              )}
              <label className="field">
                <span>
                  {auth === "token" ? "API token (My account → API tokens in Squash TM)" : "Password"}
                  {keepSecret && !secret && <span className="chip ok">saved</span>}
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={keepSecret ? "•••••• (type to replace)" : ""}
                />
              </label>
            </div>
            {connectError && <div className="notice bad">{connectError}</div>}
            <div className="row squash-conn-actions">
              <span className="muted small">The token or password is kept in .explorer/secrets.env on this computer; read-only access is enough.</span>
              <div className="spacer" />
              {connected && (
                <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              )}
              <button className="btn primary" disabled={connecting || !url.trim()}>
                {connecting ? "Connecting…" : "Connect"}
              </button>
            </div>
          </form>
        )}
      </section>

      {connected && !editing && (
        <section>
          <h4>Test cases</h4>
          <label className="field">
            <span>Ids or links of test cases (one or more; links copied from Squash TM's address bar work)</span>
            <textarea
              className="squash-refs"
              value={refs}
              onChange={(e) => setRefs(e.target.value)}
              placeholder={`245\n${sq?.url ?? "https://squash.example.com/squash"}/test-case-workspace/test-case/detail/246/content`}
            />
          </label>
          <div className="row squash-options">
            <label className="check">
              <input type="checkbox" checked={opts.checks} onChange={(e) => setOption({ checks: e.target.checked })} />
              Add each expected result as a "Check: …" step
            </label>
            <label className="check">
              <input type="checkbox" checked={opts.prerequisite} onChange={(e) => setOption({ prerequisite: e.target.checked })} />
              Add the prerequisite as the first step
            </label>
            <div className="spacer" />
            <button className="btn" onClick={() => void read()} disabled={reading || !refs.trim()}>
              {reading ? "Reading…" : "Read from Squash TM"}
            </button>
          </div>
          {readError && <div className="notice bad">{readError}</div>}

          {preview && (
            <>
              {preview.unknown.length > 0 && <div className="notice warn">Not a test case id or link, ignored: {preview.unknown.join(" ")}</div>}
              <ul className="squash-cases">
                {preview.results.map((r) =>
                  r.ok ? (
                    <li key={r.test.testCaseId} className="squash-case">
                      <div className="squash-case-head">
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={!!chosen[r.test.testCaseId]}
                            onChange={(e) => setChosen((c) => ({ ...c, [r.test.testCaseId]: e.target.checked }))}
                          />
                          <b>{r.test.name}</b>
                        </label>
                        <span className="muted small">
                          #{r.test.testCaseId} · {r.test.steps.length} steps
                          {r.test.kind && r.test.kind !== "STANDARD" ? ` · ${r.test.kind.toLowerCase()}` : ""}
                        </span>
                        {r.existing.length > 0 && <span className="chip warn">updates “{r.existing.map((x) => x.name).join("”, “")}”</span>}
                        <div className="spacer" />
                        {r.test.datasets.length > 0 && (
                          <select
                            aria-label={`Dataset for ${r.test.name}`}
                            value={datasets[r.test.testCaseId] ?? ""}
                            onChange={(e) => setDatasets((d) => ({ ...d, [r.test.testCaseId]: e.target.value ? Number(e.target.value) : undefined }))}
                          >
                            <option value="">No dataset (fill the values later)</option>
                            {r.test.datasets.map((d) => (
                              <option key={d.id} value={d.id}>
                                Dataset: {d.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                      <details>
                        <summary className="small">Steps{r.test.variables.length ? ` and ${r.test.variables.length} variable${r.test.variables.length > 1 ? "s" : ""}` : ""}</summary>
                        <ol className="squash-steps">
                          {r.test.steps.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ol>
                        {r.test.variables.length > 0 && (
                          <p className="muted small">
                            Variables: {r.test.variables.map((v) => `{{${v.name}}}${v.secret ? " (secret)" : ""}${v.name !== v.squashName ? ` ← \${${v.squashName}}` : ""}`).join(", ")}
                          </p>
                        )}
                      </details>
                      {r.test.prerequisite && !opts.prerequisite && <div className="muted small">Prerequisite (not imported): {r.test.prerequisite}</div>}
                      {r.test.warnings.map((w) => (
                        <div key={w} className="notice warn">
                          {w}
                        </div>
                      ))}
                    </li>
                  ) : (
                    <li key={r.testCaseId} className="squash-case">
                      <div className="notice bad">
                        Test case {r.testCaseId}: {r.error}
                      </div>
                    </li>
                  ),
                )}
              </ul>
              {ok.length > 0 && (
                <label className="field">
                  <span>Site URL for new tests (Squash TM doesn't know it; updated tests keep theirs)</span>
                  <input value={site} onChange={(e) => setSite(e.target.value)} placeholder="https://app.example.com" />
                </label>
              )}
            </>
          )}
          {importError && <div className="notice bad">{importError}</div>}
        </section>
      )}

      <footer className="modal-actions">
        <button className="btn ghost" onClick={onClose}>
          Cancel
        </button>
        {connected && !editing && (
          <button className="btn primary" onClick={() => void doImport()} disabled={importing || picked.length === 0 || !site.trim()}>
            {importing ? "Importing…" : picked.length > 1 ? `Import ${picked.length} tests` : "Import"}
          </button>
        )}
      </footer>
    </Modal>
  );
}
