/**
 * Importing from Squash TM: URL and link parsing, rich text, and the whole import through the UI
 * server against a fake Squash TM (HAL JSON, token or basic auth, login redirects).
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { parse as parseYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { normalizeSquashUrl, parseTestCaseRefs } from "../src/squash/client.ts";
import { datasetValues, gherkinSteps, htmlToLine } from "../src/squash/convert.ts";
import { startUiServer, type UiServer } from "../src/server/http.ts";
import { RunManager } from "../src/server/runs.ts";
import { SettingsStore } from "../src/server/settings.ts";
import { Workspace } from "../src/server/workspace.ts";

describe("addresses and links", () => {
  test("any Squash page address becomes the base address", () => {
    expect(normalizeSquashUrl("https://sq.example.com/squash/test-case-workspace/test-case/detail/12/content")).toBe("https://sq.example.com/squash");
    expect(normalizeSquashUrl("https://sq.example.com/squash/api/rest/latest/docs/api-documentation.html")).toBe("https://sq.example.com/squash");
    expect(normalizeSquashUrl("https://sq.example.com/squash/home-workspace")).toBe("https://sq.example.com/squash");
    expect(normalizeSquashUrl("sq.example.com:8080/squash/")).toBe("https://sq.example.com:8080/squash");
    expect(normalizeSquashUrl("localhost:8080")).toBe("http://localhost:8080");
    expect(() => normalizeSquashUrl("")).toThrow(/address/);
  });

  test("test case ids from numbers and links", () => {
    const r = parseTestCaseRefs("245, #246\nhttps://sq/squash/test-case-workspace/test-case/detail/247/content 245 nope");
    expect(r.ids).toEqual([245, 246, 247]);
    expect(r.unknown).toEqual(["nope"]);
  });
});

describe("rich text", () => {
  test("HTML becomes one line of text, entities decoded", () => {
    expect(htmlToLine("<p>Saisir l&#39;identifiant&nbsp;<strong>${login}</strong></p><p>puis valider</p>")).toBe("Saisir l'identifiant ${login} puis valider");
    expect(htmlToLine("<ul><li>Cr&eacute;er</li><li>&Agrave; faire &amp; voir</li></ul>")).toBe("Créer À faire & voir");
    expect(htmlToLine("a<br/>b")).toBe("a b");
    expect(htmlToLine(undefined)).toBe("");
    // Placeholders in angle brackets aren't tags.
    expect(htmlToLine("<p>Je saisis <login> puis &lt;mdp&gt;</p>")).toBe("Je saisis <login> puis <mdp>");
  });

  test("Gherkin scripts keep their step lines", () => {
    const script = "# language: fr\nFonctionnalité: Connexion\n  Scénario: ok\n    Soit je suis sur la page de connexion\n    Quand je saisis \"<login>\"\n    | a | b |\n    Alors je vois l'accueil\n";
    expect(gherkinSteps(script)).toEqual(["Soit je suis sur la page de connexion", 'Quand je saisis "<login>"', "Alors je vois l'accueil"]);
  });

  test("dataset values in the known shapes", () => {
    expect(datasetValues({ parameters: [{ parameter_name: "login", parameter_value: "alice" }] })).toEqual({ login: "alice" });
    expect(datasetValues({ parameters: [{ parameter: { name: "login" }, value: "bob" }] })).toEqual({ login: "bob" });
    expect(datasetValues({ name: "x" })).toBeUndefined();
    // Names in one list, values in another.
    expect(datasetValues({ parameters: [{ id: 1, name: "login" }], parameter_values: [{ parameter_name: "login", parameter_value: "carol" }] })).toEqual({ login: "carol" });
  });
});

// ---------- a fake Squash TM ----------

const TOKEN = "tok-123";
const CASES: Record<number, unknown> = {
  10: {
    _type: "test-case",
    id: 10,
    name: "Connexion",
    reference: "TC-10",
    kind: "STANDARD",
    prerequisite: "<p>Un compte existe</p>",
    parameters: [
      { _type: "parameter", id: 1, name: "login" },
      { _type: "parameter", id: 2, name: "mot-de-passe" },
    ],
    datasets: [{ _type: "dataset", id: 100, name: "Alice" }],
    steps: [
      { _type: "action-step", id: 3, index: 2, action: "<p>Cliquer sur <b>Se connecter</b></p>", expected_result: "<p>L'accueil s'affiche</p>" },
      { _type: "action-step", id: 1, index: 0, action: "<p>Aller sur /login</p>", expected_result: "" },
      { _type: "call-step", id: 2, index: 1, called_test_case: { _type: "test-case", id: 11, name: "Saisir" } },
    ],
  },
  11: {
    _type: "test-case",
    id: 11,
    name: "Saisir",
    kind: "STANDARD",
    steps: [{ _type: "action-step", id: 5, index: 0, action: "<p>Saisir ${login} et ${mot-de-passe}</p>", expected_result: "" }],
  },
  12: { _type: "test-case", id: 12, name: "A", kind: "STANDARD", steps: [{ _type: "call-step", id: 6, index: 0, called_test_case: { id: 13 } }] },
  13: {
    _type: "test-case",
    id: 13,
    name: "B",
    kind: "STANDARD",
    steps: [
      { _type: "action-step", id: 7, index: 0, action: "Étape B", expected_result: "" },
      { _type: "call-step", id: 8, index: 1, called_test_case: { id: 12 } },
    ],
  },
  14: { _type: "scripted-test-case", id: 14, name: "Gherkin", kind: "SCRIPTED", script: "Feature: F\n Scenario: S\n  Given I open ${page}\n  Then I see it" },
  15: { _type: "exploratory-test-case", id: 15, name: "Explo", kind: "EXPLORATORY", charter: "look around" },
  // Kinds given only by _type.
  16: { _type: "exploratory-test-case", id: 16, name: "Explo 2", charter: "look around" },
  17: { _type: "scripted-test-case", id: 17, name: "Gherkin 2", steps: [], script: "Scenario: S\n  Given I log in" },
  // "path" is an environment variable on every computer.
  18: {
    _type: "keyword-test-case",
    id: 18,
    name: "Keywords",
    parameters: [{ name: "login" }, { name: "path" }],
    steps: [
      { _type: "keyword-step", index: 0, keyword: "GIVEN", action: "I open ${path}" },
      { _type: "keyword-step", index: 1, keyword: "WHEN", action: "I type <login> and <other>" },
    ],
  },
};

let squash: Server;
let squashUrl: string;
let ui: UiServer;
let wsDir: string;

beforeAll(async () => {
  squash = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const auth = req.headers.authorization ?? "";
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/hal+json;charset=UTF-8" });
      res.end(JSON.stringify(body));
    };
    if (!url.pathname.startsWith("/squash/")) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("<html>not here</html>");
    }
    if (auth !== `Bearer ${TOKEN}` && auth !== `Basic ${Buffer.from("alice:pw").toString("base64")}`) {
      if (auth.startsWith("Basic")) {
        res.writeHead(302, { location: "/squash/login" });
        return res.end();
      }
      return send(401, { error: "unauthorized" });
    }
    const p = url.pathname.replace("/squash/api/rest/latest", "");
    if (p === "/projects") return send(200, { _embedded: { projects: [] }, page: { size: 1, totalElements: 0, totalPages: 0, number: 0 } });
    let m = /^\/test-cases\/(\d+)$/.exec(p);
    if (m && CASES[Number(m[1])]) return send(200, CASES[Number(m[1])]);
    m = /^\/datasets\/(\d+)$/.exec(p);
    if (m?.[1] === "100") {
      return send(200, {
        _type: "dataset",
        id: 100,
        name: "Alice",
        parameters: [
          { _type: "dataset-param-value", parameter_name: "login", parameter_value: "alice" },
          { _type: "dataset-param-value", parameter_name: "mot-de-passe", parameter_value: "s3cret" },
        ],
      });
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((r) => squash.listen(0, "127.0.0.1", () => r()));
  squashUrl = `http://127.0.0.1:${(squash.address() as AddressInfo).port}`;

  const root = mkdtempSync(join(tmpdir(), "explorer-squash-"));
  wsDir = join(root, "tests");
  const ws = new Workspace(wsDir);
  writeFileSync(join(wsDir, ".env"), "login=someone-else\n");
  ws.loadEnv();
  const settings = new SettingsStore(join(root, ".explorer"));
  const runs = new RunManager(ws, settings, { config: { promptVariant: "v1", maxSnapshotTokens: 6000 } });
  ui = await startUiServer({ ws, settings, runs, port: 0 });
});

afterAll(async () => {
  await ui?.close();
  await new Promise((r) => squash?.close(r));
  delete process.env.EXPLORER_SQUASH_SECRET;
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${ui.url}api/${path}`, {
    method,
    headers: { "x-ui-token": ui.token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : undefined };
};

describe("import through the UI server", () => {
  test("nothing works before connecting", async () => {
    const r = await api("POST", "squash/preview", { refs: "10" });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/connect to Squash TM first/);
  });

  test("refused credentials are named", async () => {
    let r = await api("PUT", "squash", { url: `${squashUrl}/squash`, auth: "token", secret: "wrong" });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/refused the API token/);
    r = await api("PUT", "squash", { url: `${squashUrl}/squash`, auth: "basic", username: "alice", secret: "nope" });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/redirect.*\/squash\/login/);
  });

  test("connecting finds the /squash context path and never returns the token", async () => {
    const r = await api("PUT", "squash", { url: `${squashUrl}/squash/test-case-workspace/test-case/detail/10/content`.replace("/squash", ""), auth: "token", secret: TOKEN });
    expect(r.status).toBe(200);
    expect(r.data.squash.url).toBe(`${squashUrl}/squash`);
    expect(r.data.squashHasSecret).toBe(true);
    expect(JSON.stringify(r.data)).not.toContain(TOKEN);
  });

  test("preview: ordered steps, inlined calls, checks, parameters as variables", async () => {
    const r = await api("POST", "squash/preview", { refs: "10 14 15 12 99", checks: true });
    expect(r.status).toBe(200);
    const [tc10, tc14, tc15, tc12, tc99] = r.data.results;
    expect(tc10.ok).toBe(true);
    expect(tc10.test.name).toBe("TC-10 - Connexion");
    expect(tc10.test.steps).toEqual(["Aller sur /login", "Saisir {{login}} et {{mot_de_passe}}", "Cliquer sur Se connecter", "Check: L'accueil s'affiche"]);
    expect(tc10.test.variables).toEqual([
      { name: "login", squashName: "login", secret: false },
      { name: "mot_de_passe", squashName: "mot-de-passe", secret: true },
    ]);
    expect(tc10.test.prerequisite).toBe("Un compte existe");
    expect(tc10.test.datasets).toEqual([{ id: 100, name: "Alice" }]);
    expect(tc14.test.steps).toEqual(["Given I open {{page}}", "Then I see it"]);
    expect(tc15).toMatchObject({ ok: false, error: expect.stringMatching(/exploratory/) });
    expect(tc12.test.steps).toEqual(["Étape B"]);
    expect(tc12.test.warnings.join()).toMatch(/calls itself/);
    expect(tc99).toMatchObject({ ok: false, error: expect.stringMatching(/not found/) });
  });

  test("kinds from _type, keyword steps, <param> placeholders, names the computer's environment already uses", async () => {
    const r = await api("POST", "squash/preview", { refs: "16 17 18" });
    const [tc16, tc17, tc18] = r.data.results;
    expect(tc16).toMatchObject({ ok: false, error: expect.stringMatching(/exploratory/) });
    expect(tc17.test).toMatchObject({ kind: "SCRIPTED", steps: ["Given I log in"] });
    expect(tc18.test.kind).toBe("KEYWORD");
    expect(tc18.test.steps).toEqual(["Given I open {{path_2}}", "When I type {{login}} and <other>"]);
    expect(tc18.test.variables.map((v: { name: string }) => v.name)).toEqual(["login", "path_2"]);
    expect(tc18.test.warnings.join()).toMatch(/"path" is an environment variable/);
  });

  test("options: no checks, prerequisite first", async () => {
    const r = await api("POST", "squash/preview", { refs: "10", checks: false, prerequisite: true });
    expect(r.data.results[0].test.steps).toEqual(["Un compte existe", "Aller sur /login", "Saisir {{login}} et {{mot_de_passe}}", "Cliquer sur Se connecter"]);
  });

  test("import writes a test, dataset values where none clash, and re-import updates it", async () => {
    let r = await api("POST", "squash/import", { items: [{ testCaseId: 10, datasetId: 100 }], baseURL: "http://127.0.0.1:3000" });
    expect(r.status).toBe(200);
    const res = r.data.results[0];
    expect(res).toMatchObject({ ok: true, created: true, valuesWritten: ["mot_de_passe"], valueConflicts: ["login"] });
    const file = parseYaml(readFileSync(join(wsDir, `${res.id}.yaml`), "utf8"));
    expect(file.squash).toEqual({ url: `${squashUrl}/squash`, testCaseId: 10, datasetId: 100 });
    expect(file.variables).toEqual({ login: { from: "env" }, mot_de_passe: { from: "env", secret: true } });
    expect(readFileSync(join(wsDir, ".env"), "utf8")).toMatch(/login=someone-else[\s\S]*mot_de_passe=s3cret/);

    // The user edits the site URL and saves: the Squash link stays.
    const dto = (await api("GET", `tests/${res.id}`)).data;
    expect(dto.squash.testCaseId).toBe(10);
    await api("PUT", `tests/${res.id}`, { ...dto, baseURL: "http://127.0.0.1:4000", variables: dto.variables.map((v: { name: string; secret: boolean }) => ({ name: v.name, secret: v.secret })) });
    expect(parseYaml(readFileSync(join(wsDir, `${res.id}.yaml`), "utf8")).squash.testCaseId).toBe(10);

    // Re-import: same file, new steps, the user's site URL kept.
    r = await api("POST", "squash/import", { items: [{ testCaseId: 10 }], baseURL: "http://elsewhere", checks: false });
    expect(r.data.results[0]).toMatchObject({ ok: true, created: false, id: res.id });
    const again = parseYaml(readFileSync(join(wsDir, `${res.id}.yaml`), "utf8"));
    expect(again.baseURL).toBe("http://127.0.0.1:4000");
    expect(again.steps).not.toContain("Check: L'accueil s'affiche");

    // A duplicate isn't linked, so re-importing still updates only the original.
    const copy = (await api("POST", `tests/${res.id}/duplicate`)).data.id;
    expect(parseYaml(readFileSync(join(wsDir, `${copy}.yaml`), "utf8")).squash).toBeUndefined();
    r = await api("POST", "squash/preview", { refs: "10" });
    expect(r.data.results[0].existing.map((e: { id: string }) => e.id)).toEqual([res.id]);
  });

  test("a bad site URL is refused", async () => {
    const r = await api("POST", "squash/import", { items: [{ testCaseId: 11 }], baseURL: "not a url" });
    expect(r.status).toBe(400);
  });
});
