import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type DecisionLogEntry,
  type ProviderModels,
  type PublicSettings,
  type RunChoice,
  type RunMeta,
  type RunOptions,
  type Trace,
  type UiEvent,
} from "../api.ts";
import { describeAction, locatorCode, narrateAction, timeAgo } from "../describe.ts";
import { formatDuration } from "../../src/duration.ts";
import { Modal } from "./Modal.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { CHOICE_KEY, deciderDefault, firstRunnable, HUMAN, profileGroups, savedChoice } from "../models.ts";

type TraceAction = Trace["steps"][number]["actions"][number];
type ActionEvent = Extract<UiEvent, { type: "action" }>;
type DecidedEvent = Extract<UiEvent, { type: "decided" }>;
type ThinkingEvent = Extract<UiEvent, { type: "thinking" }>;
type ActivityEvent = Extract<UiEvent, { type: "activity" }>;
type PausedEvent = Extract<UiEvent, { type: "paused" }>;
type Usage = NonNullable<DecidedEvent["usage"]>;
type Highlight = NonNullable<ActionEvent["highlight"]>;
/** A screenshot to show full size: with the action's box, and the after-shot when the box is on a shot from before. */
interface ShotView {
  url: string;
  highlight?: Highlight;
  /** The page after the action, when `url` is the shot from just before it. */
  afterUrl?: string;
  /** What the assistant did, e.g. `Clicks the "Save" button`. */
  caption: string;
  /** More about it: the step's failure. */
  detail?: string;
  /** "Step 2". */
  step?: string;
}

/** The run's screenshots in order, keyed by the index of the event that has them. */
function collectShots(events: UiEvent[], shotUrl: (file?: string) => string | undefined): Map<number, ShotView> {
  const out = new Map<number, ShotView>();
  events.forEach((e, i) => {
    if (e.type === "action") {
      const url = shotUrl(e.screenshot);
      const hl = e.highlight;
      const hlUrl = shotUrl(hl?.screenshot);
      const base = { caption: narrateAction(e.trace), step: `Step ${e.stepId.slice(1)}` };
      if (hl && hlUrl) out.set(i, { ...base, url: hlUrl, highlight: hl, afterUrl: hl.moment === "before" ? url : undefined });
      else if (url) out.set(i, { ...base, url });
    } else if (e.type === "step-finished" && e.status !== "passed") {
      const url = shotUrl(e.screenshot);
      if (url) out.set(i, { url, caption: `Step ${e.stepId.slice(1)} failed`, detail: e.failure });
    }
  });
  return out;
}

interface Props {
  testId: string;
  testName: string;
  /** The test's steps as saved (resuming matches a run's steps against these). */
  savedSteps: string[];
  settings: PublicSettings;
  models: ProviderModels[] | null;
  activeRun: RunMeta | null;
  onRefreshModels(): void;
  onOpenSettings(): void;
  /** Opens Settings → Model profiles on "Add model profile". */
  onAddModel(): void;
  /** Opens Settings → Model profiles on this profile's settings. */
  onConfigureModel(profileId: string): void;
  onRun(choice: RunChoice, opts: RunOptions): Promise<RunMeta | null>;
  onRunClosed(): void;
  onError(e: unknown): void;
}

/** Remembers whether the person last picked themselves (the profile choice is kept apart). */
const DECIDER_KEY = "testing-assistant.decider";
/** Remembers "Ask me when stuck". */
const ASK_HUMAN_KEY = "testing-assistant.askHuman";

/** Why the AI handed a turn over, as the chat says it. */
const HELP_TITLE = { asked: "The AI asks for your help", "gave-up": "The AI gave up", stuck: "The AI is stuck" } as const;

/**
 * The decider default last put in the picker. The picker starts on the default once per page load
 * (and again when it changes in Settings); after that the pick stays across tests.
 */
let appliedDeciderDefault: string | undefined;
const newDeciderDefault = (settings: PublicSettings) => {
  const d = deciderDefault(settings);
  return d !== appliedDeciderDefault ? d : undefined;
};

export function Chat(props: Props) {
  const { testId, settings, models, activeRun } = props;
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [events, setEvents] = useState<UiEvent[]>([]);
  /** The model's reply while it is being written (live only, never saved). */
  const [thinking, setThinking] = useState<ThinkingEvent | null>(null);
  /** What the run is busy with right now (live only, never saved). */
  const [activity, setActivity] = useState<ActivityEvent | null>(null);
  const [live, setLive] = useState(false);
  // The picked model profile stays picked across tests and reloads (falls back to the last one run),
  // unless Settings → Model profiles names a default for runs.
  const [choice, setChoiceState] = useState<string>(() => {
    const d = newDeciderDefault(settings);
    return d && d !== HUMAN ? d : savedChoice(settings);
  });
  const setChoice = (k: string) => {
    setChoiceState(k);
    if (k) localStorage.setItem(CHOICE_KEY, k);
  };
  // "Me, in the browser": the person picks each action instead of a model.
  const [human, setHumanState] = useState(() => {
    const d = newDeciderDefault(settings);
    return d ? d === HUMAN : localStorage.getItem(DECIDER_KEY) === "human";
  });
  const setHuman = (on: boolean) => {
    setHumanState(on);
    localStorage.setItem(DECIDER_KEY, on ? "human" : "ai");
  };
  // Put a new default in the picker: on the first load, or when it is changed in Settings.
  useEffect(() => {
    const d = deciderDefault(settings);
    if (d === appliedDeciderDefault) return;
    appliedDeciderDefault = d;
    if (!d) return;
    setHuman(d === HUMAN);
    if (d !== HUMAN) setChoice(d);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);
  const [headed, setHeaded] = useState(settings.headed);
  // A model run hands the person a turn in the browser when the AI is stuck.
  const [askHuman, setAskHumanState] = useState(() => localStorage.getItem(ASK_HUMAN_KEY) === "1");
  const setAskHuman = (on: boolean) => {
    setAskHumanState(on);
    localStorage.setItem(ASK_HUMAN_KEY, on ? "1" : "0");
  };
  const [starting, setStarting] = useState(false);
  /** The event whose screenshot is open. */
  const [imageAt, setImageAt] = useState<number | null>(null);
  /** A decision's log, open in a dialog: all the model saw, or (`shot`) only the screenshot it asked for. */
  const [prompt, setPrompt] = useState<{ n: number; view?: "shot"; entry?: DecisionLogEntry; error?: string } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const running = !!activeRun && activeRun.status === "running";
  const runningHere = running && activeRun!.testId === testId;
  // Waiting for Continue: only for the live run being shown (old runs' history has "paused" too).
  const paused = runningHere && runId === activeRun!.runId && live ? pausedAt(events) : undefined;
  const [continuing, setContinuing] = useState(false);
  useEffect(() => setContinuing(false), [paused]);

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
    setThinking(null);
    setActivity(null);
    setImageAt(null);
    if (!runId) return;
    setLive(true);
    stick.current = true;
    const stop = api.events(
      testId,
      runId,
      (e) => {
        // The reply being written and the activity line replace themselves. A warning comes in the
        // middle of either; any other event means they are over.
        if (e.type === "thinking") return setThinking(e);
        if (e.type === "activity") return setActivity(e);
        if (e.type !== "warning") {
          setThinking(null);
          setActivity(null);
        }
        setEvents((xs) => [...xs, e]);
      },
      () => {
        setLive(false);
        setThinking(null);
        setActivity(null);
      },
    );
    return () => {
      stop();
      setLive(false);
    };
  }, [testId, runId]);

  // When the run closes, refresh the list (status, steps passed).
  const closed = events.some((e) => e.type === "run-closed");
  // The run shown didn't complete: how many of its steps a new run can replay before taking over.
  const shownMeta = runs.find((r) => r.runId === runId);
  const [resumable, setResumable] = useState<{ runId: string; steps: number } | null>(null);
  useEffect(() => {
    setResumable(null);
    if (!runId || !shownMeta || shownMeta.status === "running" || shownMeta.status === "complete") return;
    let gone = false;
    api.resumable(testId, runId).then(
      (r) => !gone && r.steps > 0 && r.steps < r.total && setResumable({ runId, steps: r.steps }),
      () => {},
    );
    return () => {
      gone = true;
    };
    // Saved changes to the steps change what still matches the run.
  }, [testId, runId, shownMeta?.status, props.savedSteps.join("\n")]);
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
  }, [events, thinking, activity]);

  // The model profiles from Settings → Model profiles; fall back to the first one when the saved one is gone.
  const options = useMemo(() => profileGroups(models, settings), [models, settings]);
  useEffect(() => {
    if (!settings.profiles.some((p) => p.id === choice)) setChoice(firstRunnable(options));
  }, [options, choice, settings.profiles]);
  const picked = options.flatMap((g) => g.items).find((i) => i.id === choice);
  // Providers that the profiles use and that don't answer.
  const providerErrors = (models ?? []).filter((m) => !m.ok && settings.profiles.some((p) => p.providerId === m.providerId));

  /** `resume`: start at `fromStep`, replaying the steps the run recorded before it (from step 1: a plain run). */
  const start = async (stepByStep = false, resume?: { runId: string; fromStep: number }) => {
    if (!human && !choice) return;
    setStarting(true);
    const resumeFrom = resume && resume.fromStep > 1 ? resume.runId : undefined;
    // A human run always shows the browser: that's where the person picks (or helps the AI).
    const meta = await props.onRun(human ? { decider: "human" } : { profileId: choice, ...(askHuman ? { askHuman: true } : {}) }, {
      headed: human || askHuman || headed,
      stepByStep,
      ...(resumeFrom ? { resumeFrom, fromStep: resume!.fromStep } : {}),
    });
    setStarting(false);
    // A server started before step by step existed ignores the option (the page can be newer than
    // the server with --dev): say so instead of running straight through.
    if (meta && stepByStep && !meta.stepByStep) {
      props.onError(new Error("This server doesn't know step by step yet and runs straight through: restart the UI server (npm run ui)."));
    }
    if (meta && !human && askHuman && !meta.askHuman) {
      props.onError(new Error("This server doesn't know \u201cAsk me when stuck\u201d yet, so the AI won't ask: restart the UI server (npm run ui)."));
    }
    if (meta && resumeFrom && !meta.resumedFrom) {
      props.onError(new Error("This server doesn't know how to resume yet and runs the whole test: restart the UI server (npm run ui)."));
    }
    if (meta) {
      setRuns((rs) => [meta, ...rs]);
      setRunId(meta.runId);
    }
  };

  const stop = () => activeRun && api.stopRun(activeRun.testId, activeRun.runId).catch(props.onError);
  const goOn = (toEnd: boolean) => {
    if (!activeRun) return;
    setContinuing(true);
    api.continueRun(activeRun.testId, activeRun.runId, toEnd).catch((e) => {
      setContinuing(false);
      props.onError(e);
    });
  };

  const openPrompt = (n: number, view?: "shot") => {
    if (!runId) return;
    setPrompt({ n, view });
    api.decision(testId, runId, n).then(
      (entry) => setPrompt((p) => (p?.n === n ? { ...p, entry } : p)),
      (e) => setPrompt((p) => (p?.n === n ? { ...p, error: String(e) } : p)),
    );
  };

  const meta = shownMeta;
  const tokens = useMemo(() => tokenStatus(events), [events]);
  const shots = useMemo(
    () => collectShots(events, (file) => (file && runId ? api.shotUrl(testId, runId, file) : undefined)),
    [events, testId, runId],
  );

  return (
    <section className="chat" aria-label="Assistant">
      <header className="chat-head">
        <div>
          <h2>Assistant</h2>
          <span className="muted small" title={meta?.profile ? profileSummary(meta.profile) : undefined}>
            {meta
              ? `${meta.model} · ${timeAgo(meta.startedAt)}${meta.reasoning ? ` · reasoning ${meta.reasoning}` : ""}${meta.stepByStep ? " · step by step" : ""}${meta.askHuman ? " · asks you when stuck" : ""}${meta.resumedFrom ? ` · resumed at step ${meta.resumedFrom.steps + 1}` : ""}`
              : "Explores the site and reports each action it finds"}
            {meta && tokens && (
              <span className={`token-total${tokens.known ? "" : " unknown"}`} title={tokens.detail}>
                {" · "}
                {tokens.short}
              </span>
            )}
            {meta && thinking && (
              <span className="token-live" title="Tokens of the reply being written, counted as they arrive">
                {tokens ? " + " : " · "}~{thinking.tokens.toLocaleString("en-US")} now
              </span>
            )}
          </span>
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
              step, and post them here with the locator I'd use in a test. Or pick <b>Me, in the browser</b> to record it yourself: you
              point at each element in the browser window and I build the locators the same way.
            </div>
          </div>
        )}
        <Messages
          events={events}
          thinking={thinking}
          activity={activity}
          reasoning={meta?.reasoning}
          closed={closed}
          live={live}
          testId={testId}
          runId={runId}
          shots={shots}
          onImage={setImageAt}
          onPrompt={openPrompt}
          onSentShot={(n) => openPrompt(n, "shot")}
        />
      </div>

      <footer className="composer">
        <div className="composer-row">
          <ModelPicker
            groups={options}
            choice={choice}
            human={human}
            onPick={(id) => {
              setHuman(false);
              setChoice(id);
            }}
            onPickHuman={() => setHuman(true)}
            onAdd={props.onAddModel}
            onConfigure={props.onConfigureModel}
          />
          <button className="icon" title="Look for models again" onClick={props.onRefreshModels}>
            ⟳
          </button>
          <label
            className="check"
            title={
              human
                ? "Recording yourself always shows the browser: you pick in it"
                : askHuman
                  ? "The AI asks you in the browser window when it is stuck, so it is always shown"
                  : "Open a visible browser window while exploring"
            }
          >
            <input type="checkbox" checked={human || askHuman || headed} disabled={human || askHuman} onChange={(e) => setHeaded(e.target.checked)} aria-label="Show browser" /> Show
            browser
          </label>
          {!human && (
            <label
              className="check"
              title="When the AI gives up, fails several times in a row or asks for help, you do the next action in the browser window, then the AI goes on"
            >
              <input type="checkbox" checked={askHuman} onChange={(e) => setAskHuman(e.target.checked)} aria-label="Ask me when stuck" /> Ask me when stuck
            </label>
          )}
          <div className="spacer" />
          {runningHere ? (
            <div className="run-controls">
              {paused && (
                <>
                  <button
                    className="btn ghost"
                    onClick={() => goOn(true)}
                    disabled={continuing}
                    title="Stop pausing and run the remaining steps"
                  >
                    Run to the end
                  </button>
                  <button
                    className="btn primary"
                    onClick={() => goOn(false)}
                    disabled={continuing}
                    title={`Go on with step ${paused.next.stepId.slice(1)}`}
                    autoFocus
                  >
                    ⏵ Continue
                  </button>
                </>
              )}
              <button className="btn danger" onClick={stop}>
                ■ Stop
              </button>
            </div>
          ) : (
            <RunButton
              disabled={(!human && (!choice || !!picked?.problem)) || starting || running}
              title={
                running
                  ? `Another test is running (${activeRun!.testName})`
                  : !human && picked?.problem
                    ? `Can't run this model: ${picked.problem}`
                    : human
                      ? "Opens the site in a browser window, where you pick each action"
                      : undefined
              }
              label={starting ? "Starting…" : "▶ Run"}
              stepByStep={!human}
              runFrom={resumable ? runFromSteps(resumable.steps, props.savedSteps) : undefined}
              onRun={(stepByStep) => void start(stepByStep)}
              onRunFrom={(fromStep) => resumable && void start(false, { runId: resumable.runId, fromStep })}
            />
          )}
        </div>
        {providerErrors.length > 0 && (
          <div className="muted small provider-errors">
            {providerErrors
              .map((m) => `${settings.providers.find((p) => p.id === m.providerId)?.name ?? m.providerId}: ${m.error}`)
              .join(" · ")}{" "}
            ·{" "}
            <button className="link" onClick={props.onOpenSettings}>
              settings
            </button>
          </div>
        )}
      </footer>

      {imageAt !== null && shots.has(imageAt) && (
        <ShotViewer shots={shots} at={imageAt} onGo={setImageAt} onClose={() => setImageAt(null)} />
      )}
      {prompt && (
        <Modal
          title={prompt.view === "shot" ? `Screenshot sent to the model (decision ${prompt.n + 1})` : `What the model saw (decision ${prompt.n + 1})`}
          onClose={() => setPrompt(null)}
          wide
        >
          {prompt.error && <p className="error-text">{prompt.error}</p>}
          {!prompt.entry && !prompt.error && <p className="muted">Loading…</p>}
          {prompt.entry &&
            (prompt.view === "shot" ? (
              <SentShotView
                entry={prompt.entry}
                shotUrl={(f) => (runId ? api.shotUrl(testId, runId, f) : undefined)}
                onShowAll={() => setPrompt({ ...prompt, view: undefined })}
              />
            ) : (
              <PromptView entry={prompt.entry} shotUrl={(f) => (runId ? api.shotUrl(testId, runId, f) : undefined)} />
            ))}
        </Modal>
      )}
    </section>
  );
}

/** The pause the run is waiting at, if the last thing it did was pause. */
function pausedAt(events: UiEvent[]): PausedEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "paused") return e;
    if (e.type === "resumed" || e.type === "step-started" || e.type === "run-finished" || e.type === "run-closed") return undefined;
  }
  return undefined;
}

/**
 * The steps a run can start at, last first: any step up to the first one the shown run didn't pass
 * (the ones before it are replayed). Absent when that is only step 1.
 */
function runFromSteps(passed: number, steps: string[]): { step: number; text: string }[] | undefined {
  const last = Math.min(passed + 1, steps.length);
  if (last < 2) return undefined;
  return Array.from({ length: last }, (_, i) => ({ step: last - i, text: steps[last - i - 1]! }));
}

/** Up/Down move between the items of the menu that has the focus. */
function arrowKeys(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(":scope > [role=menuitem], :scope > * > [role=menuitem]")];
  if (!items.length) return;
  e.preventDefault();
  e.stopPropagation();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
  items[next]!.focus();
}

/**
 * "▶ Run" with a ▾ menu: "Run from step…", when the run shown didn't complete: a sub-menu of the
 * steps it can start at, replaying the ones before it as that run recorded them. "Step by step"
 * pauses after each step until Continue is pressed (not for a person recording: they finish each
 * step in the browser already). With neither, just "▶ Run".
 */
function RunButton({
  disabled,
  title,
  label,
  stepByStep = true,
  runFrom,
  onRun,
  onRunFrom,
}: {
  disabled: boolean;
  title?: string;
  label: string;
  stepByStep?: boolean;
  /** The steps a run can start at, last first; absent: nothing to resume. */
  runFrom?: { step: number; text: string }[];
  onRun(stepByStep: boolean): void;
  onRunFrom(step: number): void;
}) {
  const menu = stepByStep || runFrom !== undefined;
  const [open, setOpen] = useState(false);
  /** The "Run from step…" sub-menu; `focus`: opened from the keyboard, so its first item takes the focus. */
  const [sub, setSub] = useState<false | { focus: boolean }>(false);
  const wrap = useRef<HTMLDivElement>(null);
  const caret = useRef<HTMLButtonElement>(null);
  const subItem = useRef<HTMLButtonElement>(null);
  const subMenu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setSub(false);
  }, [open]);
  useEffect(() => {
    if (sub && sub.focus) subMenu.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [sub]);
  const closeSub = () => {
    setSub(false);
    subItem.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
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
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const menuKeys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      caret.current?.focus();
    }
  };

  return (
    <div className="split-btn" ref={wrap}>
      <button className="btn primary" onClick={() => onRun(false)} disabled={disabled} title={title}>
        {label}
      </button>
      {menu && (
        <button
          ref={caret}
          className="btn primary caret"
          onClick={() => setOpen((o) => !o)}
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="More ways to run"
          title={title ?? "More ways to run"}
        >
          ▾
        </button>
      )}
      {menu && open && (
        <div
          className="menu up"
          role="menu"
          aria-label="Run"
          onKeyDown={(e) => {
            menuKeys(e);
            arrowKeys(e);
          }}
        >
          {runFrom && (
            <div className={`has-sub${sub ? " open" : ""}`} onMouseEnter={() => setSub({ focus: false })} onMouseLeave={() => setSub(false)}>
              <button
                ref={subItem}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={!!sub}
                onClick={() => setSub((s) => (s ? false : { focus: true }))}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    setSub({ focus: true });
                  }
                }}
              >
                <span>
                  <b>Run from step…</b>
                  <span className="muted small">Replay the steps before it as this run recorded them, then go on</span>
                </span>
                <span className="sub-arrow" aria-hidden="true">
                  ‹
                </span>
              </button>
              {sub && (
                <div
                  className="menu sub"
                  role="menu"
                  aria-label="Run from step"
                  ref={subMenu}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      e.stopPropagation();
                      closeSub();
                    } else arrowKeys(e);
                  }}
                >
                  {runFrom.map((s) => (
                    <button
                      key={s.step}
                      role="menuitem"
                      title={s.step === 1 ? `${s.text}\n(a plain run: nothing to replay)` : s.text}
                      onClick={() => {
                        setOpen(false);
                        onRunFrom(s.step);
                      }}
                    >
                      <b>{s.step}:</b> {s.text}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {stepByStep && (
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onRun(true);
              }}
            >
              <b>Step by step</b>
              <span className="muted small">Pause after each step until you press Continue</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The settings a run used, for the header's tooltip. */
function profileSummary(p: NonNullable<RunMeta["profile"]>): string {
  return [
    `${p.provider} · ${p.model}`,
    `reasoning ${p.reasoning ?? "model default"}`,
    `max answer tokens ${p.maxTokens}`,
    `temperature ${p.temperature}`,
    `JSON output ${p.json}`,
    ...(p.contextLength ? [`context ${p.contextLength}`] : []),
    ...(p.requireReason ? ["asks for a reason"] : []),
    ...(p.screenshots ? [`screenshots ${p.screenshots === "always" ? "always" : "when it asks"}`] : []),
  ].join("\n");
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

type LoggedMessage = DecisionLogEntry["messages"][number];

/** The screenshots that went with a message, as the model got them (secrets masked). */
function MessageImages({ m, shotUrl }: { m: LoggedMessage; shotUrl: (file: string) => string | undefined }) {
  if (!m.images?.length) return null;
  return (
    <div className="prompt-images">
      {m.images.map((img, i) => {
        const url = img.file ? shotUrl(img.file) : undefined;
        return url ? (
          <a key={i} href={url} target="_blank" rel="noreferrer" title="The screenshot sent with this message (open full size)">
            <img src={url} alt="Screenshot sent to the model" />
          </a>
        ) : (
          <p key={i} className="muted small">
            (a screenshot was sent; it wasn't saved)
          </p>
        );
      })}
    </div>
  );
}

/** The screenshot the model asked for (the one on the message after its request), full width. */
function SentShotView({ entry, shotUrl, onShowAll }: { entry: DecisionLogEntry; shotUrl: (file: string) => string | undefined; onShowAll(): void }) {
  const asked = entry.messages.findIndex((m) => m.role === "assistant");
  const images = asked >= 0 ? entry.messages.slice(asked + 1).flatMap((m) => m.images ?? []) : [];
  const urls = images.map((img) => (img.file ? shotUrl(img.file) : undefined));
  return (
    <div className="sent-shot">
      {images.length === 0 ? (
        <p className="muted">No screenshot could be taken for this decision: the model answered from the page text.</p>
      ) : (
        urls.map((url, i) =>
          url ? (
            <a key={i} href={url} target="_blank" rel="noreferrer" title="Open full size in a new tab">
              <img src={url} alt="The screenshot sent to the model (secrets masked)" />
            </a>
          ) : (
            <p key={i} className="muted">
              A screenshot was sent, but it wasn't saved.
            </p>
          ),
        )
      )}
      <p className="muted small">
        As the model got it, with secrets masked.{" "}
        <button className="link small" onClick={onShowAll}>
          Show everything the model saw
        </button>
      </p>
    </div>
  );
}

function PromptView({ entry, shotUrl }: { entry: DecisionLogEntry; shotUrl: (file: string) => string | undefined }) {
  const firstUser = entry.messages.findIndex((m) => m.role === "user");
  const user = entry.messages[firstUser];
  const system = entry.messages.find((m) => m.role === "system")?.content ?? "";
  // After the prompt: the model asked to see the page, and got a screenshot.
  const followUps = firstUser >= 0 ? entry.messages.slice(firstUser + 1) : [];
  return (
    <div className="prompt-view">
      <details>
        <summary>System prompt</summary>
        <pre>{system}</pre>
      </details>
      <h4>Prompt</h4>
      <pre>{user?.content ?? ""}</pre>
      {user && <MessageImages m={user} shotUrl={shotUrl} />}
      {followUps.map((m, i) => (
        <div key={i}>
          <h4>{m.role === "assistant" ? "The model asked to see the page" : "Then"}</h4>
          <pre>{m.content}</pre>
          <MessageImages m={m} shotUrl={shotUrl} />
        </div>
      ))}
      <h4>Answer{entry.attempts.length > 1 ? `s (${entry.attempts.length} attempts)` : ""}</h4>
      {entry.attempts.map((a, i) => (
        <div key={i}>
          <pre className={a.error ? "bad" : ""}>{a.raw || "(empty)"}</pre>
          {a.error && <p className="error-text small">Rejected: {a.error}</p>}
        </div>
      ))}
      {entry.error && <p className="error-text">{entry.error}</p>}
      {entry.attempts.some((a) => a.reasoning) && (
        <Thought text={entry.attempts.map((a) => a.reasoning).filter(Boolean).join("\n\n— retry —\n\n")} />
      )}
      <p className="muted small">
        {entry.model} · {(entry.latencyMs / 1000).toFixed(1)} s · {usageText(entry.usage as Usage | undefined)}
      </p>
    </div>
  );
}

// ---------- rendering the event stream as a conversation ----------

interface MessagesProps {
  events: UiEvent[];
  /** The reply being written, if the model is answering right now. */
  thinking: ThinkingEvent | null;
  /** What the run is busy with right now, if it said. */
  activity: ActivityEvent | null;
  /** The run's reasoning switch, if it had one. */
  reasoning?: "on" | "off";
  /** The run is over and its trace saved (the run-closed event came). */
  closed: boolean;
  live: boolean;
  testId: string;
  runId: string | null;
  /** The run's screenshots, by event index. */
  shots: Map<number, ShotView>;
  /** Open the screenshot of the event at this index. */
  onImage(eventIndex: number): void;
  onPrompt(n: number): void;
  /** Show the screenshot the model asked for in this decision. */
  onSentShot(n: number): void;
}

function Messages({ events, thinking, activity, reasoning, closed, live, testId, runId, shots, onImage, onPrompt, onSentShot }: MessagesProps) {
  const out: React.ReactNode[] = [];
  // Model calls by decision index; each is shown once, with the action, retry or step result it led to.
  const decided = new Map<number, DecidedEvent>();
  const shown = new Set<number>();
  let model = "";
  /** A person picks the actions (from the run's start): no prompts, tokens or model calls to show. */
  let human = false;
  /**
   * The model was called for this decision, so its log has a prompt to show. Not for a person's own
   * turns in a run where the AI asked for help (only "decided" comes from a model call).
   */
  const hasPrompt = (n: number) => !human && decided.has(n);
  let warnedUnreported = false;
  const callInfo = (n: number | undefined) => {
    const d = n === undefined ? undefined : decided.get(n);
    if (!d) return null;
    shown.add(d.decision);
    return (
      <>
        {d.askedForScreenshot && <ScreenshotAsked got={d.askedForScreenshot} onOpen={() => onSentShot(d.decision)} />}
        <TokenChip usage={d.usage} />
        {d.reasoning && <Thought text={d.reasoning} tokens={d.usage?.reasoningTokens} />}
      </>
    );
  };
  const steps = new Map<string, string>();
  const actions: ActionEvent[] = [];
  /** Actions the person took out of the test while recording: shown struck through, left out of the summary. */
  const removed = new Set(events.flatMap((e) => (e.type === "action-removed" ? [e.actionId] : [])));
  const last = events.at(-1);

  events.forEach((e, i) => {
    switch (e.type) {
      case "run-started":
        model = e.model;
        human = e.decider === "human";
        if (e.resumedFrom) {
          const n = e.resumedFrom.steps;
          out.push(
            <div key={`${i}-resume`} className="note">
              ↻ Resuming an earlier run: replaying the {n === 1 ? "step" : `${n} steps`} it passed, as recorded, then going on from step {n + 1}.
            </div>,
          );
        }
        out.push(
          human ? (
            <div key={i} className="bubble assistant">
              Recording <b>{e.name}</b> with you in {e.browser}. For each step, point at an element in the browser window and click it,
              check the action, and press Enter; then <b>Step done</b>.
            </div>
          ) : (
            <div key={i} className="bubble assistant">
              Exploring <b>{e.name}</b> with <code>{e.model}</code> in {e.browser}
              {reasoning ? <>, reasoning {reasoning}</> : null}.
              {e.assisted ? <> If it gets stuck, it asks you to do the next action in the browser window.</> : null}
            </div>
          ),
        );
        break;
      case "help-requested": {
        // Waiting for the person: nothing came after it yet.
        const waiting = live && last === e;
        out.push(
          <div key={i} className={`note help-asked${waiting ? " waiting" : ""}`}>
            <span aria-hidden="true">🙋</span>
            <div>
              <b>{HELP_TITLE[e.trigger]}:</b> {e.message.split("\n")[0]}
              <div className="muted small">
                {waiting ? "Your turn: do the next action in the browser window, then the AI goes on." : "Handed to you in the browser window."}
              </div>
            </div>
          </div>,
        );
        break;
      }
      case "decided":
        decided.set(e.decision, e);
        if (!e.usage && !warnedUnreported) {
          warnedUnreported = true;
          out.push(
            <div key={i} className="note muted">
              ⓘ Token count not available: {model ? <code>{model}</code> : "the model"} didn't report how many tokens it used.
            </div>,
          );
        }
        break;
      case "warning":
        out.push(
          <div key={i} className="note warn">
            ⚠ {e.message}
          </div>,
        );
        break;
      case "browser-install":
        // One line that updates as the download goes: only the latest of a row of these.
        if (events[i + 1]?.type === "browser-install") break;
        out.push(
          <div key={i} className={`note ${e.status === "failed" ? "warn" : "muted"}`}>
            {e.status === "done" ? (
              <>✓ Installed Playwright's {e.browser}.</>
            ) : e.status === "failed" ? (
              <>⚠ Installing Playwright's {e.browser} failed.</>
            ) : (
              <div className="install">
                <span>
                  {e.percent >= 100 ? "Unpacking" : "Downloading"} {e.title?.replace(/\s*\(playwright [^)]*\)$/, "") ?? `Playwright's ${e.browser}`} for this run…{" "}
                  {e.percent < 100 && <>{e.percent}%{e.total ? ` of ${e.total}` : ""}</>}
                </span>
                <div className="progress" aria-hidden>
                  <div style={{ width: `${Math.max(2, e.percent)}%` }} />
                </div>
              </div>
            )}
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
        const gone = removed.has(e.actionId);
        if (!gone) actions.push(e);
        const view = shots.get(i);
        const a = e.trace;
        const target = "target" in a ? a.target : undefined;
        out.push(
          <div key={i} className={`bubble assistant action${gone ? " removed" : ""}`}>
            <div className="action-main">
              <div className="action-text">
                <span className={`verb ${a.type}`}>{a.type}</span> {describeAction(a)}
                {gone && <span className="chip" title="Removed from the test while recording">removed</span>}
                {e.by === "human" && (
                  <span className="chip" title="The AI asked for help: you picked this action in the browser">
                    by you
                  </span>
                )}
                {e.replayed && (
                  <span className="chip" title="Recorded in the earlier run and replayed as it was, not decided again">
                    replayed
                  </span>
                )}
              </div>
              {target && (
                <code className="locator">
                  page.{locatorCode(target.locator)}
                  {target.fragile && (
                    <span
                      className="chip warn help"
                      title="No role, label, text or test id points to this element alone, so it is found by its position among similar elements. The test may click the wrong one if the page adds, removes or reorders them."
                    >
                      fragile
                    </span>
                  )}
                </code>
              )}
              {e.reason && <p className="reason">“{e.reason}”</p>}
              <div className="meta-row">
                {e.observed?.urlChanged && <span className="chip">→ {new URL(e.observed.urlChanged).pathname}</span>}
                {e.observed?.appeared?.slice(0, 2).map((x) => (
                  <span key={x} className="chip">+ {x}</span>
                ))}
                {e.decision !== undefined && hasPrompt(e.decision) && (
                  <button className="link small" onClick={() => onPrompt(e.decision!)}>
                    what the model saw
                  </button>
                )}
                {callInfo(e.decision)}
              </div>
            </div>
            {view && (
              <button className={`thumb${view.highlight ? " fit" : ""}`} onClick={() => onImage(i)} title="Show screenshot">
                <Shot url={view.url} highlight={view.highlight} alt="" lazy />
              </button>
            )}
          </div>,
        );
        break;
      }
      case "action-removed":
        out.push(
          <div key={i} className="note muted">
            <span>✕</span>
            <div>
              Removed from the test: <code>{e.summary}</code>
            </div>
          </div>,
        );
        break;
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
              {hasPrompt(e.decision) && (
                <button className="link small" onClick={() => onPrompt(e.decision)}>
                  prompt
                </button>
              )}{" "}
              {callInfo(e.decision)}
            </div>
          </div>,
        );
        break;
      case "step-finished": {
        const url = shots.get(i)?.url;
        const rest = [...decided.values()].filter((d) => d.stepId === e.stepId && !shown.has(d.decision));
        const restInfo = rest.map((d) => <span key={d.decision}>{callInfo(d.decision)}</span>);
        out.push(
          e.status === "passed" ? (
            <div key={i} className="note ok step-done">
              <span>✓ Step {e.stepId.slice(1)} done</span> {restInfo}
            </div>
          ) : (
            <div key={i} className="bubble assistant failed">
              <div className="action-main">
                <b>✗ Step {e.stepId.slice(1)} failed</b>
                <p>{e.failure}</p>
                {restInfo.length > 0 && <div className="meta-row">{restInfo}</div>}
              </div>
              {url && (
                <button className="thumb" onClick={() => onImage(i)} title="Show screenshot">
                  <img src={url} alt="" loading="lazy" />
                </button>
              )}
            </div>
          ),
        );
        break;
      }
      case "paused": {
        // Only the pause the run is waiting at gets the "press Continue" line.
        const waiting = live && last === e;
        out.push(
          <div key={i} className={`note paused${waiting ? " waiting" : ""}`}>
            <span aria-hidden="true">⏸</span>
            <div>
              {waiting ? "Paused. " : ""}Next: <b>step {e.next.stepId.slice(1)}</b> — {e.next.text}
              {waiting && <div className="muted small">Press Continue to go on, or Stop to end the run here.</div>}
            </div>
          </div>,
        );
        break;
      }
      case "replay-started":
        out.push(
          <div key={i} className="note">
            {human ? "Replaying the recorded actions in a fresh browser…" : "Replaying the actions in a fresh browser, without the AI…"}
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
          <Summary
            key={i}
            status={e.status}
            actions={actions}
            steps={steps}
            closed={closed}
            testId={testId}
            runId={runId}
            durationMs={s.durationMs}
          >
            {human
              ? `${s.actions} actions · ${s.rejections} retried`
              : `${s.actions} actions · ${s.modelCalls} model calls${s.helpRequests ? ` · asked you ${s.helpRequests}×` : ""} · ${s.rejections} retried · ${statsTokens(s)}`}
          </Summary>,
        );
        break;
      }
      case "run-closed": {
        // A run that ended in an error, or was stopped mid-way, has no summary: its time goes here.
        if (events.some((x) => x.type === "run-finished") || !e.meta.finishedAt) break;
        const took = formatDuration(Date.parse(e.meta.finishedAt) - Date.parse(e.meta.startedAt));
        out.push(
          <div key={i} className={`note took${e.meta.status === "stopped" ? "" : " bad"}`}>
            <span aria-hidden="true">⏱</span>
            <span>{e.meta.status === "stopped" ? `Stopped after ${took}` : `Failed after ${took}`}</span>
          </div>,
        );
        break;
      }
    }
  });

  if (live && thinking && last?.type === "deciding") {
    out.push(<LiveReply key="live" t={thinking} />);
  } else if (live) {
    const label = activity?.label ?? idleLabel(last);
    if (label) out.push(<StatusLine key="status" label={label} />);
  }
  return <>{out}</>;
}

/** A screenshot full size, with what the assistant did and arrows to the run's other screenshots. */
function ShotViewer({ shots, at, onGo, onClose }: { shots: Map<number, ShotView>; at: number; onGo(eventIndex: number): void; onClose(): void }) {
  const order = [...shots.keys()];
  const pos = order.indexOf(at);
  const view = shots.get(at)!;
  const prev = pos > 0 ? order[pos - 1] : undefined;
  const next = pos < order.length - 1 ? order[pos + 1] : undefined;
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, select, textarea")) return;
      e.preventDefault();
      const to = e.key === "ArrowLeft" ? prev : next;
      if (to !== undefined) onGo(to);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, onGo]);
  // Each screenshot starts at its top.
  useLayoutEffect(() => {
    top.current?.closest(".modal-body")?.scrollTo({ top: 0 });
  }, [at]);

  return (
    <Modal title={`Screenshot ${pos + 1} of ${order.length}`} onClose={onClose} wide>
      <div className="shot-nav" ref={top}>
        <button
          className="shot-arrow"
          onClick={() => prev !== undefined && onGo(prev)}
          disabled={prev === undefined}
          aria-label="Previous screenshot"
          title="Previous screenshot (←)"
        >
          ‹
        </button>
        <div className="shot-what">
          {view.step && <span className="muted small">{view.step}</span>}
          <b>{view.caption}</b>
          {view.detail && <span className="muted small">{view.detail}</span>}
        </div>
        <button
          className="shot-arrow"
          onClick={() => next !== undefined && onGo(next)}
          disabled={next === undefined}
          aria-label="Next screenshot"
          title="Next screenshot (→)"
        >
          ›
        </button>
      </div>
      {view.afterUrl ? (
        <>
          <p className="shot-caption muted small">Before the action: the box is the element it used.</p>
          <Shot className="shot-full" url={view.url} highlight={view.highlight} alt="The page just before this action" />
          <p className="shot-caption muted small">After the action:</p>
          <img className="shot-full" src={view.afterUrl} alt="The page after this action" />
        </>
      ) : (
        <Shot className="shot-full" url={view.url} highlight={view.highlight} alt={view.caption} />
      )}
    </Modal>
  );
}

/**
 * The status line when the run hasn't said what it's doing (it starts, or an older server):
 * a label from the last event. Null when nothing is going on, or the event shows its own progress.
 */
function idleLabel(last: UiEvent | undefined): string | null {
  switch (last?.type) {
    case undefined:
      return "Starting…";
    case "deciding":
      return "Thinking…";
    case "browser-install":
      return last.status === "running" ? null : "Starting the browser…";
    case "replay-started":
      return "Replaying…";
    case "paused":
    case "run-finished":
    case "run-closed":
      return null;
    default:
      return "Working…";
  }
}

/** What the run is doing right now, as a short line under the conversation. */
function StatusLine({ label }: { label: string }) {
  return (
    <div className="bubble assistant status-line" role="status" aria-live="polite">
      <span className="typing" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span>{label}</span>
    </div>
  );
}

function Summary({
  status,
  actions,
  steps,
  closed,
  testId,
  runId,
  durationMs,
  children,
}: {
  status: string;
  actions: ActionEvent[];
  steps: Map<string, string>;
  /**
   * The run is over and its trace saved: the actions it did can be downloaded (the summary comes
   * just before the trace is written, so not while the run is still closing).
   */
  closed: boolean;
  testId: string;
  runId: string | null;
  /** From the start of the run to its end, passed or not. */
  durationMs: number;
  children: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState<"idle" | "busy" | "error">("idle");
  const exportJson = async () => {
    if (!runId) return;
    setExporting("busy");
    try {
      downloadJson(`${slug(testId)}.replay.json`, await api.trace(testId, runId));
      setExporting("idle");
    } catch {
      setExporting("error");
    }
  };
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
        <span className="took" title="How long the run took, from start to end">⏱ {formatDuration(durationMs)}</span>
      </div>
      <div className="muted small summary-stats">{children}</div>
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
        {closed && runId && (
          <button
            className="btn ghost small"
            onClick={() => void exportJson()}
            disabled={exporting === "busy"}
            title={
              (status === "complete"
                ? "Download the steps and the actions that did them (with their locators) as a JSON file."
                : "Download what was done before the run stopped as a JSON file: the steps that passed, and the actions that worked in the step that didn't.") +
              " Replay it without a model: npm run explorer -- replay <file> --env tests/.env"
            }
          >
            {exporting === "busy" ? "Downloading…" : "Download replay JSON"}
          </button>
        )}
        {exporting === "error" && <span className="error-text small">Couldn't load this run's actions. Try again.</span>}
      </div>
    </div>
  );
}

function downloadJson(fileName: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

const slug = (s: string) => s.replace(/\.ya?ml$/i, "").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "test";

// ---------- tokens and reasoning ----------

const num = (n: number) => n.toLocaleString("en-US");
const short = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : num(n));

/** One call's usage for the "what the model saw" view. */
function usageText(u: Usage | undefined): string {
  if (!u || (u.promptTokens === undefined && u.completionTokens === undefined)) return "token count not reported by the server";
  const p = u.promptTokens === undefined ? "? (not reported)" : num(u.promptTokens);
  const c = u.completionTokens === undefined ? "? (not reported)" : num(u.completionTokens);
  return `${p} prompt tokens · ${c} answer tokens${u.reasoningTokens ? ` (${num(u.reasoningTokens)} reasoning)` : ""}`;
}

/** A small camera: the model asked to see the page before deciding. */
function ScreenshotAsked({ got, onOpen }: { got: "sent" | "unavailable"; onOpen(): void }) {
  const icon = (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M5.5 3 4.6 4.5H3A1.5 1.5 0 0 0 1.5 6v6A1.5 1.5 0 0 0 3 13.5h10a1.5 1.5 0 0 0 1.5-1.5V6A1.5 1.5 0 0 0 13 4.5h-1.6L10.5 3z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8.8" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
  if (got === "unavailable") {
    const title = "The model asked for a screenshot of the page, but none could be taken: it answered from the page text";
    return (
      <span className="chip shot-asked warn" title={title} aria-label={title} role="img">
        {icon}
      </span>
    );
  }
  const title = "The model asked for a screenshot of the page, and got one before answering.\nClick to see the screenshot it was sent.";
  return (
    <button type="button" className="chip shot-asked" title={title} aria-label="Show the screenshot sent to the model" onClick={onOpen}>
      {icon}
    </button>
  );
}

/** Tokens one model call used, as a small chip. */
function TokenChip({ usage }: { usage?: Usage }) {
  if (!usage) {
    return (
      <span className="chip tokens unknown" title="The server didn't report how many tokens this call used">
        tokens n/a
      </span>
    );
  }
  const p = usage.promptTokens;
  const c = usage.completionTokens;
  const title =
    `${p === undefined ? "prompt tokens not reported" : `${num(p)} prompt tokens (the page and instructions sent)`}\n` +
    `${c === undefined ? "answer tokens not reported" : `${num(c)} answer tokens`}` +
    (usage.reasoningTokens ? `, of which ${num(usage.reasoningTokens)} reasoning` : "");
  return (
    <span className="chip tokens" title={title}>
      {p === undefined ? "?" : short(p)} → {c === undefined ? "?" : short(c)} tokens
    </span>
  );
}

/** The model's reply while it streams in: its reasoning, then the answer, with a running token count. */
function LiveReply({ t }: { t: ThinkingEvent }) {
  const thoughtRef = useRef<HTMLPreElement>(null);
  // Follow the newest reasoning, unless the user scrolled up inside it to read.
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = thoughtRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [t.reasoning]);
  const phase = t.answer ? "Writing the answer" : t.reasoning ? "Reasoning" : "Thinking";
  return (
    <div className="bubble assistant live-reply" aria-busy="true">
      <div className="live-head">
        <span className="live-dot" aria-hidden="true" />
        <span>
          {t.reasoning && !t.answer && <span aria-hidden="true">🧠 </span>}
          {phase}…
        </span>
        <span className="chip tokens" title="Pieces received so far: about one token each on local servers">
          ~{num(t.tokens)} tokens
        </span>
        {t.attempt > 0 && <span className="chip warn">retry {t.attempt}</span>}
      </div>
      {t.reasoning && (
        <pre
          ref={thoughtRef}
          className="live-thought"
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {t.reasoning}
        </pre>
      )}
      {t.answer && <code className="live-answer">{t.answer}</code>}
    </div>
  );
}

function Thought({ text, tokens }: { text: string; tokens?: number }) {
  return (
    <details className="thought">
      <summary>
        <span aria-hidden="true">🧠</span> Reasoning{tokens ? ` · ${num(tokens)} tokens` : ""}
      </summary>
      <pre>{text}</pre>
    </details>
  );
}

/** The run summary's token part. Runs from before token counting have no token stats. */
function statsTokens(s: Extract<UiEvent, { type: "run-finished" }>["stats"]): string {
  const st = s as Partial<typeof s>;
  if (st.uncountedCalls === undefined) return "token counts not recorded (older run)";
  if (s.modelCalls > 0 && s.uncountedCalls === s.modelCalls) return "tokens not reported by the model";
  const reasoning = s.reasoningTokens ? `, ${num(s.reasoningTokens)} reasoning` : "";
  const partial = s.uncountedCalls ? ` (at least: ${s.uncountedCalls} of ${s.modelCalls} calls not counted)` : "";
  return `${num(s.promptTokens)} in / ${num(s.completionTokens)} out tokens${reasoning}${partial}`;
}

interface TokenStatus {
  known: boolean;
  /** For the header. */
  short: string;
  /** Tooltip: what the number means, or why there is none. */
  detail: string;
}

/** Running token total for the header, from the run's events so far. */
function tokenStatus(events: UiEvent[]): TokenStatus | null {
  const calls = events.filter((e): e is DecidedEvent => e.type === "decided");
  const started = events.find((e) => e.type === "run-started");
  const model = started?.type === "run-started" ? started.model : "the model";
  if (calls.length === 0) {
    // A closed run that asked the model but has no "decided" events was recorded before token
    // counting (also when it ended in an error, without "run-finished"). A live run is just waiting.
    const asked = events.some((e) => e.type === "deciding");
    const closed = events.some((e) => e.type === "run-closed");
    if (asked && closed) {
      return {
        known: false,
        short: "tokens not recorded",
        detail: "Token counts weren't recorded for this run: it ran before token counting was added.",
      };
    }
    return null;
  }
  let prompt = 0;
  let answer = 0;
  let reasoning = 0;
  let uncounted = 0;
  for (const c of calls) {
    if (c.usage?.promptTokens === undefined || c.usage.completionTokens === undefined) uncounted++;
    prompt += c.usage?.promptTokens ?? 0;
    answer += c.usage?.completionTokens ?? 0;
    reasoning += c.usage?.reasoningTokens ?? 0;
  }
  if (uncounted === calls.length && prompt + answer === 0) {
    return {
      known: false,
      short: "tokens not reported",
      detail: `Token count not available: ${model} didn't report how many tokens it used.`,
    };
  }
  const total = prompt + answer;
  const parts =
    `${num(prompt)} prompt + ${num(answer)} answer tokens${reasoning ? ` (${num(reasoning)} reasoning)` : ""}` +
    ` over ${calls.length} model call${calls.length === 1 ? "" : "s"}`;
  return uncounted
    ? {
        known: true,
        short: `≥ ${short(total)} tokens`,
        detail: `At least ${num(total)} tokens: ${parts}. The server didn't (fully) report ${uncounted} of the calls.`,
      }
    : { known: true, short: `${short(total)} tokens`, detail: `${num(total)} tokens: ${parts}.` };
}

/** A screenshot, with a box over the action's element when there is one. */
function Shot({ url, highlight, alt, className, lazy }: { url: string; highlight?: Highlight; alt: string; className?: string; lazy?: boolean }) {
  const img = <img className={highlight ? undefined : className} src={url} alt={alt} loading={lazy ? "lazy" : undefined} />;
  if (!highlight) return img;
  const { box, viewport } = highlight;
  const pct = (n: number) => `${n * 100}%`;
  return (
    <span className={`shot-frame ${className ?? ""}`} style={{ aspectRatio: `${viewport.width} / ${viewport.height}` }}>
      {img}
      <span className="shot-box" style={{ left: pct(box.x), top: pct(box.y), width: pct(box.width), height: pct(box.height) }} aria-hidden />
    </span>
  );
}
