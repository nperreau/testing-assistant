import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./styles.css";
import { api, ApiError, type ProviderModels, type PublicSettings, type RunChoice, type RunMeta, type RunOptions, type TestDto, type TestSummary } from "./api.ts";
import { Sidebar } from "./components/Sidebar.tsx";
import { Editor, draftFromTest, draftToSave, type Draft } from "./components/Editor.tsx";
import { Chat } from "./components/Chat.tsx";
import { SettingsDialog, type SettingsTab } from "./components/Settings.tsx";
import { SquashImport } from "./components/SquashImport.tsx";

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
  /** Open settings: on which tab, and whether to start adding a model. */
  const [settingsOpen, setSettingsOpen] = useState<{ tab?: SettingsTab; addModel?: boolean; profileId?: string } | null>(null);
  const [squashOpen, setSquashOpen] = useState(false);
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

  // Light/dark theme from Settings → Appearance; "system" leaves it to the OS.
  const theme = state?.settings.theme ?? "system";
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);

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

  const remove = async (id: string) => {
    const name = state?.tests.find((t) => t.id === id)?.name ?? id;
    if (!window.confirm(`Delete the test "${name}"? Its file is removed; past runs stay on disk.`)) return;
    try {
      await api.deleteTest(id);
      const s = await refresh();
      if (id === selected) setSelected(s.tests[0]?.id ?? null);
    } catch (e) {
      fail(e);
    }
  };

  const rename = async (id: string, name: string): Promise<boolean> => {
    try {
      await api.renameTest(id, name);
      // Keep any other unsaved edits to the open test; only its name changes.
      if (id === selected) {
        setTest((t) => (t ? { ...t, name } : t));
        setDraft((d) => (d ? { ...d, name } : d));
      }
      await refresh();
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  };

  const duplicate = async (id: string) => {
    try {
      const { id: copy } = await api.duplicateTest(id);
      await refresh();
      if (confirmLeave()) setSelected(copy);
    } catch (e) {
      fail(e);
    }
  };

  const imported = async (ids: string[]) => {
    setSquashOpen(false);
    notify("info", ids.length > 1 ? `${ids.length} tests imported from Squash TM` : "Test imported from Squash TM");
    try {
      await refresh();
      // Re-read the open test too: an import may have updated it.
      if (confirmLeave()) {
        if (selected === ids[0]) setSelected(null);
        setTimeout(() => setSelected(ids[0]!), 0);
      }
    } catch (e) {
      fail(e);
    }
  };

  const run = async (choice: RunChoice, opts: RunOptions): Promise<RunMeta | null> => {
    if (!selected) return null;
    if (dirty && !(await save())) {
      notify("error", "Fix the test before running it (see the message under the editor).");
      return null;
    }
    try {
      const meta = await api.startRun(selected, choice, opts);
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
        onRename={rename}
        onDuplicate={(id) => void duplicate(id)}
        onDelete={(id) => void remove(id)}
        onSettings={() => setSettingsOpen({})}
        onImportSquash={() => setSquashOpen(true)}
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
            onDelete={() => void remove(test.id)}
          />
          <Chat
            key={test.id}
            testId={test.id}
            testName={draft.name}
            savedSteps={test.steps}
            settings={state.settings}
            models={models}
            activeRun={state.activeRun}
            onRefreshModels={refreshModels}
            onOpenSettings={() => setSettingsOpen({})}
            onAddModel={() => setSettingsOpen({ tab: "models", addModel: true })}
            onConfigureModel={(profileId) => setSettingsOpen({ tab: "models", profileId })}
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
          models={models}
          initialTab={settingsOpen.tab}
          startAdding={settingsOpen.addModel}
          editProfile={settingsOpen.profileId}
          onClose={() => setSettingsOpen(null)}
          onSaved={(s) => {
            setState((st) => (st ? { ...st, settings: s } : st));
            setSettingsOpen(null);
            refreshModels();
            notify("info", "Settings saved");
          }}
          onError={fail}
        />
      )}
      {squashOpen && (
        <SquashImport
          settings={state.settings}
          baseURL={draft?.baseURL}
          onSettings={(s) => setState((st) => (st ? { ...st, settings: s } : st))}
          onImported={(ids) => void imported(ids)}
          onClose={() => setSquashOpen(false)}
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
