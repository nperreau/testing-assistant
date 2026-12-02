import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type DecisionLogEntry, type ModelChoice, type ProviderModels, type PublicSettings, type RunMeta, type Trace, type UiEvent } from "../api.ts";
import { describeAction, locatorCode, timeAgo } from "../describe.ts";
import { Modal } from "./Modal.tsx";
import { ConnectDialog } from "./Connect.tsx";

type TraceAction = Trace["steps"][number]["actions"][number];
type ActionEvent = Extract<UiEvent, { type: "action" }>;

interface Props {
  testId: string;
  testName: string;
  settings: PublicSettings;
  models: ProviderModels[] | null;
  activeRun: RunMeta | null;
  onRefreshModels(): void;
  onOpenSettings(): void;
  onSettingsChanged(s: PublicSettings): void;
  onRun(choice: ModelChoice, headed: boolean): Promise<RunMeta | null>;
  onRunClosed(): void;
  onError(e: unknown): void;
}

const keyOf = (c: ModelChoice) => `${c.providerId}::${c.model}`;
const ADD_LINK = "__add_link__";
const CHOICE_KEY = "testing-assistant.model";
const fromKey = (k: string): ModelChoice => {
  const i = k.indexOf("::");
  return { providerId: k.slice(0, i), model: k.slice(i + 2) };
};

export function Chat(props: Props) {
  const { testId, settings, models, activeRun } = props;
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [events, setEvents] = useState<UiEvent[]>([]);
  const [live, setLive] = useState(false);
  // The picked model stays picked across tests and reloads (falls back to the last model run).
  const [choice, setChoiceState] = useState<string>(
    () => localStorage.getItem(CHOICE_KEY) ?? (settings.lastModel ? keyOf(settings.lastModel) : ""),
  );
  const setChoice = (k: string) => {
    setChoiceState(k);
    if (k) localStorage.setItem(CHOICE_KEY, k);
  };
  const [headed, setHeaded] = useState(settings.headed);
  const [starting, setStarting] = useState(false);
  const [image, setImage] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<{ n: number; entry?: DecisionLogEntry; error?: string } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const running = !!activeRun && activeRun.status === "running";
  const runningHere = running && activeRun!.testId === testId;

  // Past runs for this test; open the newest (or the live one).
  useEffect(() => {
    api.runs(testId).then((rs) => {
      setRuns(rs);
      setRunId(runningHere ? activeRun!.runId : (rs[0]?.runId ?? null));
    }, props.onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testId]);

  // Stream the selected run's events.
  useEffect(() => {
    setEvents([]);
    if (!runId) return;
    setLive(true);
    stick.current = true;
    const stop = api.events(
      testId,
      runId,
      (e) => setEvents((xs) => [...xs, e]),
      () => setLive(false),
    );
    return () => {
      stop();
      setLive(false);
    };
  }, [testId, runId]);

  // When the run closes, refresh the list (status, steps passed).
  const closed = events.some((e) => e.type === "run-closed");
  useEffect(() => {
    if (!closed) return;
    api.runs(testId).then(setRuns, () => {});
    props.onRunClosed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closed, testId]);

  // Keep the newest message in view unless the user scrolled up.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  // Pick a default model once the list arrives.
  const options = useMemo(() => {
    const out: { group: string; items: { key: string; label: string }[]; error?: string }[] = [];
    for (const pm of models ?? []) {
      const p = settings.providers.find((x) => x.id === pm.providerId);
      if (!p) continue;
      out.push({
        group: p.name,
        error: pm.ok ? undefined : pm.error,
        items: pm.models.map((m) => ({ key: keyOf({ providerId: p.id, model: m.id }), label: m.detail ? `${m.id}  (${m.detail})` : m.id })),
      });
    }
    return out;
  }, [models, settings.providers]);
  // A model chosen through "Add an API link" waits until the refreshed list contains it.
  const pinned = useRef<string | null>(null);
  useEffect(() => {
    const all = options.flatMap((g) => g.items.map((i) => i.key));
    if (pinned.current) {
      if (all.includes(pinned.current)) {
        setChoice(pinned.current);
        pinned.current = null;
      }
      return;
    }
    if (all.length && !all.includes(choice)) setChoice(all[0]!);
  }, [options, choice]);

  const start = async () => {
    if (!choice) return;
    setStarting(true);
    const meta = await props.onRun(fromKey(choice), headed);
    setStarting(false);
    if (meta) {
      setRuns((rs) => [meta, ...rs]);
      setRunId(meta.runId);
    }
  };

  const stop = () => activeRun && api.stopRun(activeRun.testId, activeRun.runId).catch(props.onError);

  const openPrompt = (n: number) => {
    if (!runId) return;
    setPrompt({ n });
    api.decision(testId, runId, n).then(
      (entry) => setPrompt({ n, entry }),
      (e) => setPrompt({ n, error: String(e) }),
    );
  };

  const meta = runs.find((r) => r.runId === runId);

  return (
    <section className="chat" aria-label="Assistant">
      <header className="chat-head">
        <div>
          <h2>Assistant</h2>
          <span className="muted small">{meta ? `${meta.model} · ${timeAgo(meta.startedAt)}` : "Explores the site and reports each action it finds"}</span>
        </div>
        <div className="spacer" />
        {runs.length > 0 && (
          <select className="run-select" value={runId ?? ""} onChange={(e) => setRunId(e.target.value || null)} aria-label="Run history">
            {runs.map((r) => (
              <option key={r.runId} value={r.runId}>
                {runLabel(r)}
              </option>
            ))}
          </select>
        )}
      </header>

      <div
        className="messages"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {!runId && (
          <div className="chat-empty">
            <div className="bubble assistant">
              Write the steps on the left, pick a model below and press <b>Run</b>. I'll open the site, work out each action step by
              step, and post them here with the locator I'd use in a test.
            </div>
          </div>
        )}
        <Messages
          events={events}
          live={live}
          testId={testId}
          runId={runId}
          onImage={setImage}
          onPrompt={openPrompt}
        />
      </div>

      <footer className="composer">
        <div className="composer-row">
          <select
            className="model-select"
            value={choice}
            onChange={(e) => (e.target.value === ADD_LINK ? setConnecting(true) : setChoice(e.target.value))}
            disabled={models === null}
            aria-label="Model"
          >
            {models === null && <option>Looking for models…</option>}
            {models !== null && options.every((g) => g.items.length === 0) && <option value="">No models found: open settings</option>}
            {options.map((g) =>
              g.items.length ? (
                <optgroup key={g.group} label={g.group}>
                  {g.items.map((i) => (
                    <option key={i.key} value={i.key}>
                      {i.label}
                    </option>
                  ))}
                </optgroup>
              ) : null,
            )}
            {models !== null && <option value={ADD_LINK}>+ Add an API link (LM Studio…)</option>}
          </select>
          <button className="icon" title="Look for models again" onClick={props.onRefreshModels}>
            ⟳
          </button>
          <label className="check" title="Open a visible browser window while exploring">
            <input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} aria-label="Show browser" /> Show browser
          </label>
          <div className="spacer" />
          {runningHere ? (
            <button className="btn danger" onClick={stop}>
              ■ Stop
            </button>
          ) : (
            <button
              className="btn primary"
              onClick={() => void start()}
              disabled={!choice || starting || running}
              title={running ? `Another test is running (${activeRun!.testName})` : undefined}
            >
              {starting ? "Starting…" : "▶ Run"}
            </button>
          )}
        </div>
        {options.filter((g) => g.error).length > 0 && (
          <div className="muted small provider-errors">
            {options
              .filter((g) => g.error)
              .map((g) => `${g.group}: ${g.error}`)
              .join(" · ")}{" "}
            ·{" "}
            <button className="link" onClick={props.onOpenSettings}>
              settings
            </button>
          </div>
        )}
      </footer>

      {connecting && (
        <ConnectDialog
          onClose={() => setConnecting(false)}
          onConnected={(r) => {
            setConnecting(false);
            props.onSettingsChanged(r.settings);
            pinned.current = keyOf({ providerId: r.providerId, model: r.model });
            setChoice(pinned.current);
            props.onRefreshModels();
          }}
        />
      )}
      {image && (
        <Modal title="Screenshot" onClose={() => setImage(null)} wide>
          <img className="shot-full" src={image} alt="The page after this action" />
        </Modal>
      )}
      {prompt && (
        <Modal title={`What the model saw (decision ${prompt.n + 1})`} onClose={() => setPrompt(null)} wide>
          {prompt.error && <p className="error-text">{prompt.error}</p>}
          {!prompt.entry && !prompt.error && <p className="muted">Loading…</p>}
          {prompt.entry && <PromptView entry={prompt.entry} />}
        </Modal>
      )}
    </section>
  );
}

function runLabel(r: RunMeta): string {
  const res =
    r.status === "running" ? "running…"
    : r.status === "complete" ? "✓ passed"
    : r.status === "error" ? "✗ error"
    : r.status === "stopped" ? "■ stopped"
    : `✗ ${r.stepsPassed ?? 0}/${r.stepsTotal ?? "?"} steps`;
  return `${r.model} · ${timeAgo(r.startedAt)} · ${res}`;
}

function PromptView({ entry }: { entry: DecisionLogEntry }) {
  const user = entry.messages.find((m) => m.role === "user")?.content ?? "";
  const system = entry.messages.find((m) => m.role === "system")?.content ?? "";
  return (
    <div className="prompt-view">
      <details>
        <summary>System prompt</summary>
        <pre>{system}</pre>
      </details>
      <h4>Prompt</h4>
      <pre>{user}</pre>
      <h4>Answer{entry.attempts.length > 1 ? `s (${entry.attempts.length} attempts)` : ""}</h4>
      {entry.attempts.map((a, i) => (
        <div key={i}>
          <pre className={a.error ? "bad" : ""}>{a.raw || "(empty)"}</pre>
          {a.error && <p className="error-text small">Rejected: {a.error}</p>}
        </div>
      ))}
      {entry.error && <p className="error-text">{entry.error}</p>}
      <p className="muted small">
        {entry.model} · {(entry.latencyMs / 1000).toFixed(1)} s
        {(entry.usage as { promptTokens?: number } | undefined)?.promptTokens ? ` · ${(entry.usage as { promptTokens: number }).promptTokens} prompt tokens` : ""}
      </p>
    </div>
  );
}

// ---------- rendering the event stream as a conversation ----------

interface MessagesProps {
  events: UiEvent[];
  live: boolean;
  testId: string;
  runId: string | null;
  onImage(url: string): void;
  onPrompt(n: number): void;
}

function Messages({ events, live, testId, runId, onImage, onPrompt }: MessagesProps) {
  const out: React.ReactNode[] = [];
  const steps = new Map<string, string>();
  const actions: ActionEvent[] = [];
  const shot = (file?: string) => (file && runId ? api.shotUrl(testId, runId, file) : undefined);
  const last = events.at(-1);

  events.forEach((e, i) => {
    switch (e.type) {
      case "run-started":
        out.push(
          <div key={i} className="bubble assistant">
            Exploring <b>{e.name}</b> with <code>{e.model}</code> in {e.browser}.
          </div>,
        );
        break;
      case "warning":
        out.push(
          <div key={i} className="note warn">
            ⚠ {e.message}
          </div>,
        );
        break;
      case "step-started": {
        steps.set(e.stepId, e.text);
        out.push(
          <div key={i} className="step-divider">
            <span>Step {e.stepId.slice(1)}</span>
            <p>{e.text}</p>
          </div>,
        );
        break;
      }
      case "action": {
        actions.push(e);
        const url = shot(e.screenshot);
        const a = e.trace;
        const target = "target" in a ? a.target : undefined;
        out.push(
          <div key={i} className="bubble assistant action">
            <div className="action-main">
              <div className="action-text">
                <span className={`verb ${a.type}`}>{a.type}</span> {describeAction(a)}
              </div>
              {target && (
                <code className="locator">
                  page.{locatorCode(target.locator)}
                  {target.fragile && <span className="chip warn">fragile</span>}
                </code>
              )}
              {e.reason && <p className="reason">“{e.reason}”</p>}
              <div className="meta-row">
                {e.observed?.urlChanged && <span className="chip">→ {new URL(e.observed.urlChanged).pathname}</span>}
                {e.observed?.appeared?.slice(0, 2).map((x) => (
                  <span key={x} className="chip">+ {x}</span>
                ))}
                <button className="link small" onClick={() => onPrompt(e.decision)}>
                  what the model saw
                </button>
              </div>
            </div>
            {url && (
              <button className="thumb" onClick={() => onImage(url)} title="Show screenshot">
                <img src={url} alt="" loading="lazy" />
              </button>
            )}
          </div>,
        );
        break;
      }
      case "rejected":
        out.push(
          <div key={i} className="note retry">
            <span>↺</span>
            <div>
              {e.attempted ? (
                <>
                  Tried <code>{e.attempted}</code>, which didn't work:{" "}
                </>
              ) : null}
              {e.message.split("\n")[0]}
              {e.reason && <span className="reason"> — “{e.reason}”</span>}{" "}
              <button className="link small" onClick={() => onPrompt(e.decision)}>
                prompt
              </button>
            </div>
          </div>,
        );
        break;
      case "step-finished": {
        const url = shot(e.screenshot);
        out.push(
          e.status === "passed" ? (
            <div key={i} className="note ok">
              ✓ Step {e.stepId.slice(1)} done
            </div>
          ) : (
            <div key={i} className="bubble assistant failed">
              <div className="action-main">
                <b>✗ Step {e.stepId.slice(1)} failed</b>
                <p>{e.failure}</p>
              </div>
              {url && (
                <button className="thumb" onClick={() => onImage(url)} title="Show screenshot">
                  <img src={url} alt="" loading="lazy" />
                </button>
              )}
            </div>
          ),
        );
        break;
      }
      case "replay-started":
        out.push(
          <div key={i} className="note">
            Replaying the actions in a fresh browser, without the AI…
          </div>,
        );
        break;
      case "replay-finished":
        out.push(
          <div key={i} className={`note ${e.passed ? "ok" : "bad"}`}>
            {e.passed ? "✓ The replay passed: these actions work on their own." : `✗ The replay failed at ${e.failedAction}: ${e.error}`}
          </div>,
        );
        break;
      case "run-error":
        out.push(
          <div key={i} className="bubble assistant failed">
            <b>The run stopped with an error</b>
            <pre className="error-pre">{e.message}</pre>
          </div>,
        );
        break;
      case "run-finished": {
        const s = e.stats;
        out.push(
          <Summary key={i} status={e.status} actions={actions} steps={steps}>
            {s.actions} actions · {s.modelCalls} model calls · {s.rejections} retried · {(s.durationMs / 1000).toFixed(1)} s
          </Summary>,
        );
        break;
      }
    }
  });

  if (live && last && (last.type === "deciding" || last.type === "step-started" || last.type === "run-started")) {
    out.push(
      <div key="typing" className="bubble assistant typing" aria-label="The model is thinking">
        <span />
        <span />
        <span />
      </div>,
    );
  } else if (live && last && last.type !== "run-closed" && last.type !== "run-finished") {
    out.push(
      <div key="working" className="note muted">
        working…
      </div>,
    );
  }
  return <>{out}</>;
}

function Summary({
  status,
  actions,
  steps,
  children,
}: {
  status: string;
  actions: ActionEvent[];
  steps: Map<string, string>;
  children: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const byStep = new Map<string, TraceAction[]>();
  for (const a of actions) byStep.set(a.stepId, [...(byStep.get(a.stepId) ?? []), a.trace]);

  const asText = [...steps.entries()]
    .map(([id, text]) => {
      const lines = (byStep.get(id) ?? []).map((a) => `   - ${describeAction(a)}`);
      return `${id.slice(1)}. ${text}\n${lines.join("\n") || "   (no actions)"}`;
    })
    .join("\n");

  return (
    <div className={`summary ${status === "complete" ? "ok" : "bad"}`}>
      <div className="summary-head">
        <b>{status === "complete" ? "✓ All steps work" : "✗ Not all steps worked"}</b>
        <span className="muted small">{children}</span>
      </div>
      <h4>Actions found</h4>
      <ol className="action-list">
        {[...steps.entries()].map(([id, text]) => (
          <li key={id}>
            <span className="muted">{text}</span>
            <ul>
              {(byStep.get(id) ?? []).map((a) => (
                <li key={a.id}>
                  {describeAction(a)}
                  {"target" in a && a.target && <code className="locator small">page.{locatorCode(a.target.locator)}</code>}
                </li>
              ))}
              {!byStep.get(id)?.length && <li className="muted">no actions</li>}
            </ul>
          </li>
        ))}
      </ol>
      <div className="summary-actions">
        <button
          className="btn ghost small"
          onClick={() => {
            void navigator.clipboard.writeText(asText);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy as text"}
        </button>
      </div>
    </div>
  );
}
