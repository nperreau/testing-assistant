import { useEffect, useRef, useState } from "react";
import type { RunMeta, TestSummary } from "../api.ts";
import { timeAgo } from "../describe.ts";

interface Props {
  tests: TestSummary[];
  selected: string | null;
  activeRun: RunMeta | null;
  workspace: string;
  onSelect(id: string): void;
  onCreate(name: string): void;
  /** Resolves false when the rename failed (the input stays open). */
  onRename(id: string, name: string): Promise<boolean>;
  onDuplicate(id: string): void;
  onDelete(id: string): void;
  onSettings(): void;
  onImportSquash(): void;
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

interface RowProps {
  test: TestSummary;
  selected: boolean;
  running: boolean;
  onSelect(): void;
  onRename(name: string): Promise<boolean>;
  onDuplicate(): void;
  onDelete(): void;
}

/** One test in the list: click to open, ⋮ for Rename / Duplicate / Delete. */
function TestRow({ test, selected, running, onSelect, onRename, onDuplicate, onDelete }: RowProps) {
  const [menuAt, setMenuAt] = useState<{ top: number; left: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const done = useRef(false);

  const closeMenu = (refocus = false) => {
    setMenuAt(null);
    if (refocus) moreRef.current?.focus();
  };

  const openMenu = () => {
    const r = moreRef.current!.getBoundingClientRect();
    // Fixed position so the list's scrolling can't clip it; flip up near the bottom of the window.
    const height = 124;
    const top = r.bottom + 4 + height > window.innerHeight ? r.top - 4 - height : r.bottom + 4;
    setMenuAt({ top, left: Math.max(8, r.right - 168) });
  };

  useEffect(() => {
    if (!menuAt) return;
    menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    const away = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !moreRef.current?.contains(e.target as Node)) closeMenu();
    };
    const close = () => closeMenu();
    document.addEventListener("mousedown", away);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", away);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [menuAt]);

  const menuKeys = (e: React.KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    }
  };

  const pick = (action: () => void) => () => {
    closeMenu();
    action();
  };

  const startRename = () => {
    done.current = false;
    setRenaming(test.name);
  };

  const finishRename = async (save: boolean) => {
    if (done.current || renaming === null) return;
    done.current = true;
    const n = renaming.trim();
    if (save && n && n !== test.name && !(await onRename(n))) {
      done.current = false; // keep editing after an error
      return;
    }
    setRenaming(null);
  };

  if (renaming !== null) {
    return (
      <div className={`test-item renaming ${selected ? "selected" : ""}`}>
        {statusDot(test.lastRun, running)}
        <input
          className="rename-input"
          autoFocus
          aria-label={`New name for ${test.name}`}
          value={renaming}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setRenaming(e.target.value)}
          onBlur={() => void finishRename(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void finishRename(true);
            if (e.key === "Escape") void finishRename(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className={`test-row ${selected ? "selected" : ""} ${menuAt ? "menu-open" : ""}`}>
      <button
        className={`test-item ${selected ? "selected" : ""}`}
        onClick={onSelect}
        onDoubleClick={startRename}
        aria-label={test.name}
        aria-current={selected ? "page" : undefined}
      >
        {statusDot(test.lastRun, running)}
        <span className="test-name">{test.name}</span>
        <span className="muted small steps">
          {test.steps} {test.steps === 1 ? "step" : "steps"}
        </span>
      </button>
      <button
        ref={moreRef}
        className="icon more"
        aria-label={`More actions for ${test.name}`}
        aria-haspopup="menu"
        aria-expanded={!!menuAt}
        title="More actions"
        onClick={() => (menuAt ? closeMenu() : openMenu())}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="5" r="1.8" fill="currentColor" />
          <circle cx="12" cy="12" r="1.8" fill="currentColor" />
          <circle cx="12" cy="19" r="1.8" fill="currentColor" />
        </svg>
      </button>
      {menuAt && (
        <div ref={menuRef} className="menu" role="menu" aria-label={`Actions for ${test.name}`} style={menuAt} onKeyDown={menuKeys}>
          <button role="menuitem" onClick={pick(startRename)}>
            Rename
          </button>
          <button role="menuitem" onClick={pick(onDuplicate)}>
            Duplicate
          </button>
          <div className="menu-sep" role="separator" />
          <button role="menuitem" className="danger" onClick={pick(onDelete)}>
            Delete…
          </button>
        </div>
      )}
    </div>
  );
}

export function Sidebar({ tests, selected, activeRun, workspace, onSelect, onCreate, onRename, onDuplicate, onDelete, onSettings, onImportSquash }: Props) {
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
      <button className="btn ghost block import-squash" onClick={onImportSquash}>
        ⇩ Import from Squash TM…
      </button>

      <nav className="test-list" aria-label="Tests">
        {tests.length === 0 && <p className="muted small pad">No tests in this workspace yet.</p>}
        {tests.map((t) => (
          <TestRow
            key={t.id}
            test={t}
            selected={t.id === selected}
            running={activeRun?.testId === t.id}
            onSelect={() => onSelect(t.id)}
            onRename={(n) => onRename(t.id, n)}
            onDuplicate={() => onDuplicate(t.id)}
            onDelete={() => onDelete(t.id)}
          />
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
