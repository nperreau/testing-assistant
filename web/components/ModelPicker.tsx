import { useEffect, useRef, useState } from "react";
import type { ProfileGroup } from "../models.ts";

interface Props {
  groups: ProfileGroup[];
  /** The picked profile's id. */
  choice: string;
  /** "Me, in the browser" is picked. */
  human: boolean;
  onPick(profileId: string): void;
  onPickHuman(): void;
  onAdd(): void;
  /** The gear on a profile's row: open its settings. */
  onConfigure(profileId: string): void;
}

const ITEMS = "[role=menuitemradio]:not(:disabled), [role=menuitem]:not(:disabled)";

/**
 * The composer's model picker: a list of the model profiles by provider, each row with a gear that
 * opens its settings, then "Me, in the browser" and "+ Add model profile…". A native <select>
 * can't hold a button in its rows, hence a menu of our own.
 *
 * Keys: Up/Down move between rows, Right goes to the row's gear and Left back, Escape closes.
 */
export function ModelPicker({ groups, choice, human, onPick, onPickHuman, onAdd, onConfigure }: Props) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const picked = groups.flatMap((g) => g.items).find((i) => i.id === choice);

  const label = human ? "Me, in the browser" : picked ? picked.name : groups.length === 0 ? "No model profiles yet" : "Pick a model";
  const title = human ? "You pick each action yourself, in the browser window" : picked?.problem;

  useEffect(() => {
    if (!open) return;
    // Start on the picked row, else the first one.
    const rows = [...(menu.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
    (rows.find((r) => r.getAttribute("aria-checked") === "true") ?? rows[0])?.focus();
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener("mousedown", away);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", away);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  const done = (act: () => void) => {
    setOpen(false);
    trigger.current?.focus();
    act();
  };

  const keys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const at = document.activeElement as HTMLElement | null;
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ITEMS)];
      if (!rows.length) return;
      // From a gear, move from its row.
      const from = rows.indexOf((at?.closest(".model-row")?.querySelector<HTMLElement>(ITEMS) ?? at) as HTMLElement);
      const next =
        e.key === "Home" ? 0
        : e.key === "End" ? rows.length - 1
        : e.key === "ArrowDown" ? (from + 1) % rows.length
        : (from - 1 + rows.length) % rows.length;
      rows[next]!.focus();
    } else if (e.key === "ArrowRight") {
      const gear = at?.closest(".model-row")?.querySelector<HTMLElement>(".gear");
      if (gear && gear !== at) {
        e.preventDefault();
        gear.focus();
      }
    } else if (e.key === "ArrowLeft") {
      const row = at?.closest(".model-row")?.querySelector<HTMLElement>(ITEMS);
      if (row && row !== at) {
        e.preventDefault();
        row.focus();
      }
    }
  };

  return (
    <div className="model-picker" ref={wrap}>
      <button
        ref={trigger}
        className={`model-picker-btn${picked?.problem && !human ? " problem" : ""}`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Model: ${label}`}
        title={title}
      >
        <span className="model-picker-label">{label}</span>
        <span className="model-picker-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="menu up model-menu" role="menu" aria-label="Model" ref={menu} onKeyDown={keys}>
          {groups.length === 0 && <div className="menu-note muted small">No model profiles yet</div>}
          {groups.map((g) => (
            <div key={g.group} role="group" aria-label={g.group}>
              <div className="menu-group" aria-hidden="true">
                {g.group}
              </div>
              {g.items.map((i) => {
                const checked = !human && i.id === choice;
                return (
                  <div key={i.id} className={`model-row${checked ? " checked" : ""}`}>
                    <button
                      role="menuitemradio"
                      aria-checked={checked}
                      disabled={!!i.problem && !checked}
                      title={i.problem ? `Can't run: ${i.problem}` : undefined}
                      onClick={() => done(() => onPick(i.id))}
                    >
                      <span className="model-row-name">{i.name}</span>
                      {i.problem && <span className="model-row-problem">{i.problem}</span>}
                    </button>
                    <button
                      className="icon gear"
                      tabIndex={-1}
                      onClick={() => done(() => onConfigure(i.id))}
                      aria-label={`Configure ${i.name}`}
                      title={`Configure ${i.name}`}
                    >
                      <GearIcon />
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
          <div role="group" aria-label="Without a model">
            <div className="menu-group" aria-hidden="true">
              Without a model
            </div>
            <div className={`model-row${human ? " checked" : ""}`}>
              <button role="menuitemradio" aria-checked={human} onClick={() => done(onPickHuman)}>
                <span className="model-row-name">Me, in the browser</span>
              </button>
            </div>
          </div>
          <div className="menu-sep" />
          <button role="menuitem" onClick={() => done(onAdd)}>
            + Add model profile…
          </button>
        </div>
      )}
    </div>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M6.9 1.5h2.2l.35 1.75a5 5 0 0 1 1.2.7l1.7-.57 1.1 1.9-1.35 1.18a5 5 0 0 1 0 1.38l1.35 1.18-1.1 1.9-1.7-.57a5 5 0 0 1-1.2.7L9.1 14.5H6.9l-.35-1.75a5 5 0 0 1-1.2-.7l-1.7.57-1.1-1.9 1.35-1.18a5 5 0 0 1 0-1.38L2.55 4.98l1.1-1.9 1.7.57a5 5 0 0 1 1.2-.7z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
