/**
 * The local web UI's HTTP server.
 *
 * Security: listens on 127.0.0.1 only; rejects requests whose Host isn't 127.0.0.1/localhost
 * (blocks DNS rebinding); every /api call needs the per-session token that is embedded in the
 * page (header `x-ui-token`, or `?token=` where the browser can't set headers: SSE, images).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { ZodError } from "zod";
import { cancelInstall, installBrowser, installState, listBrowsers } from "../browser/browsers.ts";
import { draftBudget, draftSteps, MAX_DRAFT_TEXT } from "../agent/draft-steps.ts";
import { ConfigError } from "../config.ts";
import { ProviderError } from "../llm/backends/openai-compatible.ts";
import { LlmDecisionModel } from "../llm/decide.ts";
import { EndpointError } from "../llm/endpoint.ts";
import { ModelError } from "../llm/types.ts";
import { TestFileError } from "../testfile.ts";
import { Busy, type RunChoice, type RunManager } from "./runs.ts";
import { ConnectError, connectLink, listModels, listTimeout, modelFor, ProviderSchema, SQUASH_SECRET_ENV, UnknownProfile, type ModelChoice, type SettingsStore } from "./settings.ts";
import { CapabilityCache, checkModel } from "./capabilities.ts";
import { checkConnection, normalizeSquashUrl, parseTestCaseRefs, SquashClient, SquashError } from "../squash/client.ts";
import { importTestCase, type ImportOptions } from "../squash/convert.ts";
import { NotFound, ValidationError, type Workspace } from "./workspace.ts";

const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

interface Bundle {
  js: string;
  css: string;
}

async function bundleWeb(): Promise<Bundle> {
  const out = await build({
    entryPoints: { app: join(WEB_DIR, "main.tsx") },
    bundle: true,
    write: false,
    outdir: "out",
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    sourcemap: "inline",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const file = (ext: string) => out.outputFiles.find((f) => f.path.endsWith(ext))?.text ?? "";
  return { js: file(".js"), css: file(".css") };
}

export interface UiServerOptions {
  ws: Workspace;
  settings: SettingsStore;
  runs: RunManager;
  port: number;
  /** Rebuild the frontend on every page load (frontend development). */
  dev?: boolean;
}

export interface UiServer {
  url: string;
  token: string;
  server: Server;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data), "application/json");

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "expected application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, "request too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServer> {
  const { ws, settings, runs } = opts;
  const capabilityCache = new CapabilityCache(settings.dir);
  const token = randomBytes(24).toString("hex");
  let bundle = await bundleWeb();
  let port = 0;

  const page = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ui-token" content="${token}">
<title>Testing Assistant</title>
<link rel="stylesheet" href="/app.css">
</head>
<body><div id="root"></div><script type="module" src="/app.js"></script></body>
</html>`;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, "forbidden host");
    const url = new URL(req.url ?? "/", `http://${host}`);
    const path = url.pathname;
    const method = req.method ?? "GET";

    // ---- static ----
    if (method === "GET" && path === "/") {
      if (opts.dev) bundle = await bundleWeb();
      return send(res, 200, page(), "text/html; charset=utf-8");
    }
    if (method === "GET" && path === "/app.js") return send(res, 200, bundle.js, "text/javascript; charset=utf-8");
    if (method === "GET" && path === "/app.css") return send(res, 200, bundle.css, "text/css; charset=utf-8");
    if (method === "GET" && path === "/favicon.ico") return send(res, 204, "", "image/x-icon");
    if (!path.startsWith("/api/")) throw new HttpError(404, "not found");

    // ---- API ----
    const given = req.headers["x-ui-token"] ?? url.searchParams.get("token");
    if (given !== token) throw new HttpError(401, "missing or wrong token");

    const parts = path.split("/").filter(Boolean).slice(1).map(decodeURIComponent); // after "api"
    const [a, b, c, d, e, f] = parts;

    if (a === "state" && method === "GET") {
      return json(res, 200, { workspace: resolve(ws.dir), tests: ws.list(), settings: settings.public(), activeRun: runs.current ?? null });
    }

    if (a === "models" && !b && method === "GET") {
      const enabled = settings.get().providers.filter((p) => p.enabled);
      const lists = await Promise.all(enabled.map((p) => listModels(p)));
      for (const l of lists) {
        const p = enabled.find((x) => x.id === l.providerId)!;
        for (const m of l.models) if (capabilityCache.get(p, m.id)) m.tested = true;
      }
      return json(res, 200, lists);
    }

    // What a provider's model can do: its server's description and a live test (cached per model;
    // `refresh` tests again). The test may load the model.
    if (a === "models" && b === "check" && method === "POST") {
      const body = (await readJson(req)) as { providerId?: string; model?: string; refresh?: boolean };
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) gone.abort();
      });
      return json(res, 200, await checkModel(providerOf(body.providerId), modelOf(body.model), capabilityCache, { refresh: !!body.refresh, signal: gone.signal }));
    }

    // Adds a profile for a provider's model, with everything known about it (see models/check).
    if (a === "profiles" && !b && method === "POST") {
      const body = (await readJson(req)) as { providerId?: string; model?: string };
      const provider = providerOf(body.providerId);
      const model = modelOf(body.model);
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) gone.abort();
      });
      const check = await checkModel(provider, model, capabilityCache, { signal: gone.signal });
      return json(res, 201, { ...settings.addProfile(provider.id, model, check.info), error: check.error ?? null });
    }

    if (a === "providers" && b === "check" && method === "POST") {
      const body = (await readJson(req)) as { provider: unknown; apiKey?: string };
      const provider = ProviderSchema.parse(body.provider);
      return json(res, 200, await listModels(provider, Math.max(6000, listTimeout(provider)), body.apiKey));
    }

    if (a === "providers" && b === "connect" && method === "POST") {
      const body = (await readJson(req)) as { url?: string; name?: string; apiKey?: string };
      return json(res, 200, await connectLink(settings, body.url ?? "", body.name, body.apiKey));
    }

    if (a === "draft-steps" && method === "POST") {
      const body = (await readJson(req)) as { text?: string; profileId?: string; providerId?: string; model?: string; baseURL?: string };
      const text = (body.text ?? "").trim();
      if (!text) throw new HttpError(400, "paste the text to turn into steps");
      if (text.length > MAX_DRAFT_TEXT) throw new HttpError(400, `the text is too long (${text.length} characters, at most ${MAX_DRAFT_TEXT})`);
      const warnings: string[] = [];
      const { model } = modelFor(choiceOf(body), settings.get(), (w) => warnings.push(w), (sel) => ({
        ...sel,
        ...draftBudget(text, sel),
      }));
      if (!(model instanceof LlmDecisionModel)) throw new HttpError(400, "this model can't write steps");
      // The dialog's Stop drops the request: stop the model too instead of letting it finish unread.
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) gone.abort();
      });
      const draft = await draftSteps(model, text, body.baseURL, gone.signal);
      return json(res, 200, { ...draft, warnings });
    }

    if (a === "browsers") {
      if (!b && method === "GET") return json(res, 200, { browsers: listBrowsers(), install: installState() ?? null });
      if (b === "install" && method === "POST") {
        const body = (await readJson(req)) as { browser?: string };
        if (!["chromium", "firefox", "webkit"].includes(body.browser ?? "")) throw new HttpError(400, "Playwright can install chromium, firefox or webkit");
        // Runs on after the response; its progress is read back through GET /api/browsers.
        installBrowser(body.browser ?? "").catch(() => {});
        return json(res, 202, { install: installState() ?? null });
      }
      if (b === "cancel" && method === "POST") return json(res, 200, { cancelled: cancelInstall() });
    }

    if (a === "squash") return squashRoute(req, res, method, b);

    if (a === "settings" && method === "PUT") {
      const body = (await readJson(req)) as { settings: unknown; apiKeys?: Record<string, string> };
      return json(res, 200, settings.save(body.settings, body.apiKeys ?? {}));
    }

    if (a === "tests") {
      if (!b && method === "GET") return json(res, 200, ws.list());
      if (!b && method === "POST") {
        const body = (await readJson(req)) as { name?: string; baseURL?: string };
        const name = (body.name ?? "").trim();
        if (!name) throw new HttpError(400, "give the test a name");
        return json(res, 201, { id: ws.create(name, body.baseURL) });
      }
      if (b && !c) {
        if (method === "GET") return json(res, 200, ws.get(b));
        if (method === "PUT") return json(res, 200, ws.save(b, await readJson(req)));
        if (method === "PATCH") {
          const body = (await readJson(req)) as { name?: string };
          ws.rename(b, body.name ?? "");
          return json(res, 200, { ok: true });
        }
        if (method === "DELETE") {
          ws.delete(b);
          return json(res, 200, { ok: true });
        }
      }
      if (b && c === "duplicate" && !d && method === "POST") return json(res, 201, { id: ws.duplicate(b) });
      if (b && c === "runs") {
        if (!d && method === "GET") return json(res, 200, ws.runs(b));
        if (!d && method === "POST") {
          const body = (await readJson(req)) as {
            decider?: string;
            profileId?: string;
            providerId?: string;
            model?: string;
            headed?: boolean;
            stepByStep?: boolean;
            /** A model run: it asks the person for help in the browser when it is stuck. */
            askHuman?: boolean;
            /** A run of this test that didn't complete: replay its passed steps, explore the rest. */
            resumeFrom?: string;
            /** With `resumeFrom`: the step to start exploring at (1-based); the ones before it are replayed. */
            fromStep?: number;
          };
          // `decider: "human"`: the person picks in the browser; otherwise a model profile does.
          const choice: RunChoice = body.decider === "human" ? { decider: "human" } : { ...choiceOf(body), ...(body.askHuman === true ? { askHuman: true } : {}) };
          const resumeFrom = typeof body.resumeFrom === "string" && body.resumeFrom ? body.resumeFrom : undefined;
          const fromStep = typeof body.fromStep === "number" ? body.fromStep : undefined;
          return json(res, 201, runs.start(b, choice, !!body.headed, !!body.stepByStep, resumeFrom, fromStep));
        }
        if (d && e === "resumable" && method === "GET") return json(res, 200, runs.resumable(b, d));
        if (d && e === "stop" && method === "POST") return json(res, 200, { stopped: runs.stop(d) });
        if (d && e === "continue" && method === "POST") {
          const body = (await readJson(req)) as { toEnd?: boolean };
          return json(res, 200, { continued: runs.continue(d, !!body.toEnd) });
        }
        if (d && e === "events" && method === "GET") return streamEvents(req, res, b, d);
        if (d && e === "trace" && method === "GET") {
          const p = join(ws.runDir(b, d), "trace.json");
          if (!existsSync(p)) throw new HttpError(404, "this run has no trace");
          return send(res, 200, readFileSync(p), "application/json");
        }
        if (d && e === "shots" && f && method === "GET") {
          if (!/^[A-Za-z0-9.-]+\.jpg$/.test(f)) throw new HttpError(400, "bad file name");
          const p = join(ws.runDir(b, d), "shots", f);
          if (!existsSync(p)) throw new HttpError(404, "no such screenshot");
          return send(res, 200, readFileSync(p), "image/jpeg");
        }
        if (d && e === "decisions" && f !== undefined && method === "GET") {
          const p = join(ws.runDir(b, d), "decisions.jsonl");
          if (!existsSync(p)) throw new HttpError(404, "no decision log");
          const line = readFileSync(p, "utf8").split("\n").filter((l) => l.trim())[Number(f)];
          if (!line) throw new HttpError(404, "no such decision");
          return send(res, 200, line, "application/json");
        }
      }
    }
    throw new HttpError(404, `no route for ${method} ${path}`);
  }

  /** A profile, or (tests) the scripted model with its decisions file. */
  function choiceOf(body: { profileId?: unknown; providerId?: unknown; model?: unknown }): ModelChoice {
    if (typeof body.profileId === "string" && body.profileId) return { profileId: body.profileId };
    if (body.providerId === "scripted" && typeof body.model === "string" && body.model) return { providerId: "scripted", model: body.model };
    throw new HttpError(400, "choose a model first");
  }

  function providerOf(id: string | undefined) {
    const p = settings.get().providers.find((x) => x.id === id);
    if (!p) throw new HttpError(400, `unknown provider "${id ?? ""}"`);
    return p;
  }

  function modelOf(model: string | undefined): string {
    if (!model) throw new HttpError(400, "choose a model");
    return model;
  }

  function squashClient(): SquashClient {
    const sq = settings.get().squash;
    const secret = process.env[SQUASH_SECRET_ENV];
    if (!sq || !secret) throw new HttpError(400, "connect to Squash TM first");
    return new SquashClient({ url: sq.url, auth: sq.auth, username: sq.username, secret });
  }

  const MAX_IMPORT = 50;

  async function squashRoute(req: IncomingMessage, res: ServerResponse, method: string, b?: string) {
    // Connect (or change the connection): checks it before saving.
    if (!b && method === "PUT") {
      const body = (await readJson(req)) as { url?: string; auth?: string; username?: string; secret?: string };
      const auth = body.auth === "basic" ? "basic" : "token";
      const username = body.username?.trim() || undefined;
      if (auth === "basic" && !username) throw new HttpError(400, "enter the Squash TM user name");
      const prev = settings.get().squash;
      const secret = body.secret || (prev?.auth === auth ? process.env[SQUASH_SECRET_ENV] : undefined);
      if (!secret) throw new HttpError(400, auth === "token" ? "paste a Squash TM API token" : "enter the password");
      let url: string;
      try {
        url = await checkConnection({ url: normalizeSquashUrl(body.url ?? ""), auth, username, secret });
      } catch (e) {
        throw e instanceof SquashError ? new HttpError(400, e.message) : e;
      }
      return json(res, 200, settings.saveSquash({ ...prev, url, auth, username }, body.secret || undefined));
    }

    const body = (await readJson(req)) as {
      refs?: string;
      items?: { testCaseId?: unknown; datasetId?: unknown }[];
      baseURL?: string;
      checks?: boolean;
      prerequisite?: boolean;
    };
    const opts: ImportOptions = { checks: body.checks !== false, prerequisite: !!body.prerequisite, reserved: ws.reservedName };
    const client = squashClient();
    const url = client.conn.url;
    const fail = (e: unknown) => (e instanceof SquashError || e instanceof ValidationError ? e.message : `${(e as Error).message}`);

    // Reads test cases without saving anything, so the user can choose datasets and check the steps.
    if (b === "preview" && method === "POST") {
      const { ids, unknown } = parseTestCaseRefs(body.refs ?? "");
      if (!ids.length) throw new HttpError(400, unknown.length ? `not a test case id or link: ${unknown.join(" ")}` : "enter test case ids or links");
      if (ids.length > MAX_IMPORT) throw new HttpError(400, `at most ${MAX_IMPORT} test cases at a time`);
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            const imp = await importTestCase(client, id, opts);
            const existing = ws.findSquash(url, id).map((tid) => ({ id: tid, name: ws.get(tid).name }));
            return { ok: true as const, test: imp, existing };
          } catch (e) {
            return { ok: false as const, testCaseId: id, error: fail(e) };
          }
        }),
      );
      return json(res, 200, { results, unknown });
    }

    if (b === "import" && method === "POST") {
      const items = (body.items ?? []).map((it) => ({ testCaseId: Number(it.testCaseId), datasetId: it.datasetId == null ? undefined : Number(it.datasetId) }));
      if (!items.length) throw new HttpError(400, "nothing to import");
      if (items.length > MAX_IMPORT) throw new HttpError(400, `at most ${MAX_IMPORT} test cases at a time`);
      if (items.some((it) => !Number.isSafeInteger(it.testCaseId) || (it.datasetId !== undefined && !Number.isSafeInteger(it.datasetId)))) {
        throw new HttpError(400, "bad test case or dataset id");
      }
      const baseURL = (body.baseURL ?? "").trim();
      if (!URL.canParse(baseURL)) throw new HttpError(400, "the site URL must be a full URL, like https://app.example.com");
      const results = [];
      for (const it of items) {
        try {
          const imp = await importTestCase(client, it.testCaseId, { ...opts, datasetId: it.datasetId });
          results.push({ ok: true as const, ...ws.importSquash(imp, url, baseURL) });
        } catch (e) {
          results.push({ ok: false as const, testCaseId: it.testCaseId, error: fail(e) });
        }
      }
      const sq = settings.get().squash;
      if (sq && sq.baseURL !== baseURL) settings.saveSquash({ ...sq, baseURL });
      return json(res, 200, { results, settings: settings.public() });
    }
    throw new HttpError(404, `no route for ${method} /api/squash/${b ?? ""}`);
  }

  function streamEvents(req: IncomingMessage, res: ServerResponse, testId: string, runId: string) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const unsubscribe = runs.subscribe(testId, runId, write, () => {
      res.write("event: end\ndata: {}\n\n");
      res.end();
    });
    req.on("close", unsubscribe);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) return res.end();
      const status =
        e instanceof HttpError ? e.status
        : e instanceof NotFound ? 404
        : e instanceof ValidationError || e instanceof ZodError || e instanceof TestFileError || e instanceof ConnectError || e instanceof UnknownProfile || e instanceof EndpointError || e instanceof ConfigError ? 400
        : e instanceof Busy ? 409
        : e instanceof ModelError || e instanceof ProviderError || e instanceof SquashError ? 502
        : 500;
      const message = e instanceof ZodError ? e.issues.map((i) => i.message).join("; ") : (e as Error).message;
      json(res, status, { error: message });
    });
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port, "127.0.0.1", () => ok());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    token,
    server,
    close: () => {
      cancelInstall();
      return new Promise((r) => server.close(() => r()));
    },
  };
}
