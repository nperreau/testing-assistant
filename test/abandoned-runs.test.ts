import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Workspace, type RunMeta } from "../src/server/workspace.ts";

function workspaceWith(metas: Partial<RunMeta>[]) {
  const ws = new Workspace(mkdtempSync(join(tmpdir(), "explorer-runs-")));
  for (const [i, m] of metas.entries()) {
    const runId = m.runId ?? `run-${i}`;
    const dir = join(ws.dir, ".runs", "t", runId);
    mkdirSync(dir, { recursive: true });
    const meta = { runId, testId: "t", testName: "T", model: "m", startedAt: new Date().toISOString(), status: "running", ...m };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  }
  return ws;
}

const status = (ws: Workspace, runId: string) => ws.runs("t").find((r) => r.runId === runId);

describe("a run still saved as running after its process ended (app closed, crash)", () => {
  test("is listed as stopped when its process is gone", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const ws = workspaceWith([{ runId: "dead", owner: { host: hostname(), pid: dead } }]);
    expect(status(ws, "dead")).toMatchObject({ status: "stopped", abandoned: true });
  });

  test("this process's own run is running only while it is the active one", () => {
    const ws = workspaceWith([{ runId: "mine", owner: { host: hostname(), pid: process.pid } }]);
    ws.isActive = (id) => id === "mine";
    expect(status(ws, "mine")?.status).toBe("running");
    ws.isActive = () => false;
    expect(status(ws, "mine")).toMatchObject({ status: "stopped", abandoned: true });
  });

  test("another live process's run, or one from another computer or container, stays running", () => {
    const ws = workspaceWith([
      { runId: "parent", owner: { host: hostname(), pid: process.ppid } },
      { runId: "elsewhere", owner: { host: `${hostname()}-container`, pid: 1 } },
    ]);
    expect(status(ws, "parent")?.status).toBe("running");
    expect(status(ws, "elsewhere")?.status).toBe("running");
  });

  test("runs from before runs recorded their process: stopped after 12 hours", () => {
    const ws = workspaceWith([
      { runId: "old", startedAt: new Date(Date.now() - 13 * 3600_000).toISOString() },
      { runId: "recent", startedAt: new Date(Date.now() - 60_000).toISOString() },
    ]);
    expect(status(ws, "old")).toMatchObject({ status: "stopped", abandoned: true });
    expect(status(ws, "recent")?.status).toBe("running");
  });

  test("finished runs are left as they are", () => {
    const ws = workspaceWith([{ runId: "done", status: "complete", owner: { host: hostname(), pid: 999_999 } }]);
    expect(status(ws, "done")).toMatchObject({ status: "complete" });
    expect(status(ws, "done")?.abandoned).toBeUndefined();
  });
});
