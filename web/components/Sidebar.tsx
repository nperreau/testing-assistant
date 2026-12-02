import { useState } from "react";
import type { RunMeta, TestSummary } from "../api.ts";
import { timeAgo } from "../describe.ts";

interface Props {
  tests: TestSummary[];
  selected: string | null;
  activeRun: RunMeta | null;
  workspace: string;
  onSelect(id: string): void;
  onCreate(name: string): void;
  onSettings(): void;
}

export function statusDot(meta?: RunMeta | null, running?: boolean) {
  if (running) return <span className="dot running" title="Running" />;
  if (!meta) return <span className="dot none" title="Never run" />;
  const cls = meta.status === "complete" ? "ok" : meta.status === "running" ? "running" : "bad";
  const title =
    meta.status === "complete"
      ? `Passed · ${timeAgo(meta.startedAt)}`
      : `${meta.status} · ${meta.stepsPassed ?? 0}/${meta.stepsTotal ?? "?"} steps · ${timeAgo(meta.startedAt)}`;
  return <span className={`dot ${cls}`} title={title} />;
}

export function Sidebar({ tests, selected, activeRun, workspace, onSelect, onCreate, onSettings }: Props) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");

  const submit = () => {
    const n = name.trim();
    if (n) onCreate(n);
    setNaming(false);
    setName("");
  };

  return (
    <aside className="sidebar">
      <div className="brand">
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="6" fill="var(--accent)" />
          <path d="M7 12.5l3 3 7-7" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>Testing Assistant</span>
      </div>

      {naming ? (
        <form
          className="new-test"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            autoFocus
            placeholder="Test name, e.g. Login"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => (name.trim() ? submit() : setNaming(false))}
            onKeyDown={(e) => e.key === "Escape" && setNaming(false)}
          />
        </form>
      ) : (
        <button className="btn primary block" onClick={() => setNaming(true)}>
          + New test
        </button>
      )}

      <nav className="test-list" aria-label="Tests">
        {tests.length === 0 && <p className="muted small pad">No tests in this workspace yet.</p>}
        {tests.map((t) => (
          <button
            key={t.id}
            className={`test-item ${t.id === selected ? "selected" : ""}`}
            onClick={() => onSelect(t.id)}
            aria-label={t.name}
            aria-current={t.id === selected ? "page" : undefined}
          >
            {statusDot(t.lastRun, activeRun?.testId === t.id)}
            <span className="test-name">{t.name}</span>
            <span className="muted small">{t.steps} {t.steps === 1 ? "step" : "steps"}</span>
          </button>
        ))}
      </nav>

      <div className="sidebar-foot">
        <button className="btn ghost block" onClick={onSettings}>
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7zm7.43-2.53c.04-.32.07-.64.07-.97s-.03-.66-.07-1l2.11-1.63a.5.5 0 0 0 .12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.3 7.3 0 0 0-1.69-.98l-.38-2.65A.49.49 0 0 0 14 2h-4a.49.49 0 0 0-.49.42l-.38 2.65c-.61.25-1.17.59-1.69.98l-2.49-1a.5.5 0 0 0-.61.22l-2 3.46a.49.49 0 0 0 .12.64L4.57 11c-.04.34-.07.67-.07 1s.03.65.07.97l-2.11 1.66a.49.49 0 0 0-.12.64l2 3.46c.12.22.39.3.61.22l2.49-1.01c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65a7.3 7.3 0 0 0 1.69-.98l2.49 1.01c.22.08.49 0 .61-.22l2-3.46a.5.5 0 0 0-.12-.64z"
            />
          </svg>
          AI provider &amp; settings
        </button>
        <div className="workspace muted small" title={workspace}>
          {workspace}
        </div>
      </div>
    </aside>
  );
}
