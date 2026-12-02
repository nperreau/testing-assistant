import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./styles.css";
import { api, ApiError, type ModelChoice, type ProviderModels, type PublicSettings, type RunMeta, type TestDto, type TestSummary } from "./api.ts";
import { Sidebar } from "./components/Sidebar.tsx";
import { Editor, draftFromTest, draftToSave, type Draft } from "./components/Editor.tsx";
import { Chat } from "./components/Chat.tsx";
import { SettingsDialog } from "./components/Settings.tsx";

interface AppState {
  workspace: string;
  tests: TestSummary[];
  settings: PublicSettings;
  activeRun: RunMeta | null;
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [test, setTest] = useState<TestDto | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [models, setModels] = useState<ProviderModels[] | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const toastTimer = useRef<number>(undefined);

  const notify = useCallback((kind: "error" | "info", text: string) => {
    setToast({ kind, text });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), kind === "error" ? 8000 : 3000);
  }, []);
  const fail = useCallback((e: unknown) => notify("error", e instanceof Error ? e.message : String(e)), [notify]);

  const refresh = useCallback(async () => {
    const s = await api.state();
    setState(s);
    return s;
  }, []);

  const refreshModels = useCallback(() => {
    setModels(null);
    api.models().then(setModels, fail);
  }, [fail]);

  useEffect(() => {
    refresh()
      .then((s) => setSelected((cur) => cur ?? s.tests[0]?.id ?? null))
      .catch(fail);
    refreshModels();
  }, [refresh, refreshModels, fail]);

  // Load the selected test into an editable draft.
  useEffect(() => {
    setSaveError(null);
    if (!selected) {
      setTest(null);
      setDraft(null);
      return;
    }
    api.test(selected).then(
      (t) => {
        setTest(t);
        setDraft(draftFromTest(t));
      },
      fail,
    );
  }, [selected, fail]);

  const dirty = useMemo(() => !!(test && draft && JSON.stringify(draftToSave(draft)) !== JSON.stringify(draftToSave(draftFromTest(test)))), [test, draft]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!selected || !draft) return false;
    setSaving(true);
    setSaveError(null);
    try {
      const t = await api.saveTest(selected, draftToSave(draft));
      setTest(t);
      setDraft(draftFromTest(t));
      await refresh();
      return true;
    } catch (e) {
      setSaveError(e instanceof ApiError ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [selected, draft, refresh]);

  const confirmLeave = () => !dirty || window.confirm("You have unsaved changes to this test. Discard them?");

  const select = (id: string) => {
    if (id === selected || !confirmLeave()) return;
    setSelected(id);
  };

  const create = async (name: string) => {
    if (!confirmLeave()) return;
    try {
      const { id } = await api.createTest(name);
      await refresh();
      setSelected(id);
    } catch (e) {
      fail(e);
    }
  };

  const remove = async () => {
    if (!selected || !test) return;
    if (!window.confirm(`Delete the test "${test.name}"? Its file is removed; past runs stay on disk.`)) return;
    try {
      await api.deleteTest(selected);
      const s = await refresh();
      setSelected(s.tests[0]?.id ?? null);
    } catch (e) {
      fail(e);
    }
  };

  const run = async (choice: ModelChoice, headed: boolean): Promise<RunMeta | null> => {
    if (!selected) return null;
    if (dirty && !(await save())) {
      notify("error", "Fix the test before running it (see the message under the editor).");
      return null;
    }
    try {
      const meta = await api.startRun(selected, choice, headed);
      setState((s) => (s ? { ...s, activeRun: meta } : s));
      return meta;
    } catch (e) {
      fail(e);
      return null;
    }
  };

  const onRunClosed = useCallback(() => {
    refresh().catch(() => {});
  }, [refresh]);

  if (!state) {
    return <div className="boot">Loading…</div>;
  }

  return (
    <div className="app">
      <Sidebar
        tests={state.tests}
        selected={selected}
        activeRun={state.activeRun}
        workspace={state.workspace}
        onSelect={select}
        onCreate={create}
        onSettings={() => setSettingsOpen(true)}
      />
      {test && draft ? (
        <>
          <Editor
            draft={draft}
            onChange={(update) => setDraft((d) => (d ? update(d) : d))}
            dirty={dirty}
            saving={saving}
            error={saveError}
            advanced={test.advanced}
            settings={state.settings}
            models={models}
            onSave={() => void save()}
            onDelete={() => void remove()}
          />
          <Chat
            key={test.id}
            testId={test.id}
            testName={draft.name}
            settings={state.settings}
            models={models}
            activeRun={state.activeRun}
            onRefreshModels={refreshModels}
            onOpenSettings={() => setSettingsOpen(true)}
            onSettingsChanged={(s) => setState((st) => (st ? { ...st, settings: s } : st))}
            onRun={run}
            onRunClosed={onRunClosed}
            onError={fail}
          />
        </>
      ) : (
        <div className="empty-main">
          <h2>No test yet</h2>
          <p>Create one with <b>New test</b> in the sidebar, describe its steps in plain words, then let the AI find the actions.</p>
        </div>
      )}
      {settingsOpen && (
        <SettingsDialog
          settings={state.settings}
          onClose={() => setSettingsOpen(false)}
          onSaved={(s) => {
            setState((st) => (st ? { ...st, settings: s } : st));
            setSettingsOpen(false);
            refreshModels();
            notify("info", "Settings saved");
          }}
          onError={fail}
        />
      )}
      {toast && (
        <div className={`toast ${toast.kind}`} role="status" onClick={() => setToast(null)}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
