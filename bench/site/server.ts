/**
 * Fixture site for exploring and benchmarking.
 * Plain server-rendered HTML, no dependencies. Sessions are kept in memory.
 *
 * Elements carry `data-bench-id` attributes so benchmark goldens can say which element
 * was meant. The explorer never uses them.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { handleBenchPage } from "./pages.ts";

export const FIXTURE_USER = { email: "alice@example.com", password: "hunter2" };

interface State {
  sessions: Set<string>;
  displayName: string;
  users: { name: string; email: string }[];
}

function freshState(): State {
  return {
    sessions: new Set(),
    displayName: "Alice",
    users: [
      { name: "Alice", email: "alice@example.com" },
      { name: "Bob", email: "bob@example.com" },
      { name: "Carol", email: "carol@example.com" },
    ],
  };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function layout(title: string, body: string, loggedIn: boolean): string {
  const nav = loggedIn
    ? `<nav aria-label="Main">
        <a href="/dashboard" data-bench-id="nav-dashboard">Dashboard</a>
        <a href="/profile" data-bench-id="nav-profile">Profile</a>
        <a href="/users" data-bench-id="nav-users">Users</a>
        <form method="post" action="/logout" style="display:inline">
          <button type="submit" data-bench-id="sign-out">Sign out</button>
        </form>
      </nav>`
    : "";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; }
  nav { display: flex; gap: 1rem; margin-bottom: 1.5rem; }
  label { display: block; margin-top: .75rem; }
  td, th { padding: .25rem .75rem; text-align: left; }
</style></head>
<body>
${nav}
<main>
${body}
</main>
</body></html>`;
}

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(new URLSearchParams(data)));
    req.on("error", reject);
  });
}

function session(req: IncomingMessage, state: State): string | undefined {
  const m = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie ?? "");
  return m && state.sessions.has(m[1]!) ? m[1] : undefined;
}

function send(res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(html);
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { location: to, ...headers });
  res.end();
}

function loginPage(error?: string): string {
  return layout(
    "Sign in",
    `<h1>Sign in</h1>
    ${error ? `<p role="alert" data-bench-id="login-error">${esc(error)}</p>` : ""}
    <form method="post" action="/login" aria-label="Sign in">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" data-bench-id="email-input">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" data-bench-id="password-input">
      <p><button type="submit" data-bench-id="sign-in-button">Sign in</button></p>
    </form>
    <p><a href="/forgot" data-bench-id="forgot-link">Forgot password?</a></p>`,
    false,
  );
}

async function handle(req: IncomingMessage, res: ServerResponse, state: State) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const sid = session(req, state);
  const path = url.pathname;

  // A page behind HTTP sign-in: the browser's own user name / password box, not a form.
  if (req.method === "GET" && path === "/intranet") {
    const [scheme, encoded] = (req.headers.authorization ?? "").split(" ");
    const [user, pass] = Buffer.from(encoded ?? "", "base64").toString().split(":");
    if (scheme !== "Basic" || user !== "alice" || pass !== FIXTURE_USER.password) {
      return send(res, 401, "<h1>Sign-in required</h1>", { "www-authenticate": 'Basic realm="Intranet"' });
    }
    return send(res, 200, layout("Intranet", `<h1>Intranet</h1><p>Signed in as ${esc(user)}</p>`, false));
  }

  // Slow pages, for timeouts: /slow answers after ?ms=; /slow-load answers at once but its "load"
  // event waits for an image served by /slow.
  if (req.method === "GET" && path === "/slow") {
    const ms = Math.min(Number(url.searchParams.get("ms")) || 0, 30_000);
    await new Promise((r) => setTimeout(r, ms));
    if (res.destroyed) return;
    return send(res, 200, layout("Slow page", `<h1>Slow page</h1><p>Answered after ${ms} ms</p>`, false));
  }
  if (req.method === "GET" && path === "/slow-load") {
    const ms = Math.min(Number(url.searchParams.get("ms")) || 0, 30_000);
    return send(res, 200, layout("Slow load", `<h1>Slow load</h1><img alt="" src="/slow?ms=${ms}">`, false));
  }

  if (req.method === "GET" && (path === "/" || path === "/login")) {
    return sid ? redirect(res, "/dashboard") : send(res, 200, loginPage());
  }

  if (req.method === "POST" && path === "/login") {
    const form = await readForm(req);
    if (form.get("email") === FIXTURE_USER.email && form.get("password") === FIXTURE_USER.password) {
      const id = randomUUID();
      state.sessions.add(id);
      return redirect(res, "/dashboard", { "set-cookie": `session=${id}; Path=/; HttpOnly; SameSite=Lax` });
    }
    return send(res, 200, loginPage("Invalid email or password"));
  }

  if (req.method === "GET" && path === "/forgot") {
    return send(res, 200, layout("Forgot password", `<h1>Forgot password</h1><p>Ask your administrator.</p>`, false));
  }

  if (await handleBenchPage(req, res, url)) return;

  // Test hook: restore users and profile data. Sessions survive, so saved login states stay valid.
  if (req.method === "POST" && path === "/__reset") {
    const fresh = freshState();
    state.displayName = fresh.displayName;
    state.users = fresh.users;
    res.writeHead(204);
    return res.end();
  }

  // Everything below needs a session.
  if (!sid) return redirect(res, "/login");

  if (req.method === "POST" && path === "/logout") {
    state.sessions.delete(sid);
    return redirect(res, "/login", { "set-cookie": "session=; Path=/; Max-Age=0" });
  }

  if (req.method === "GET" && path === "/dashboard") {
    return send(
      res,
      200,
      layout(
        "Dashboard",
        `<h1 data-bench-id="welcome-heading">Welcome</h1>
        <p>Signed in as ${esc(state.displayName)}.</p>`,
        true,
      ),
    );
  }

  if (req.method === "GET" && path === "/profile") {
    const saved = url.searchParams.get("saved") === "1";
    return send(
      res,
      200,
      layout(
        "Profile",
        `<h1>Profile</h1>
        ${saved ? `<p role="status" data-bench-id="profile-saved">Profile saved</p>` : ""}
        <form method="post" action="/profile" aria-label="Profile">
          <label for="display-name">Display name</label>
          <input id="display-name" name="displayName" value="${esc(state.displayName)}" data-bench-id="display-name-input">
          <p><button type="submit" data-bench-id="save-button">Save</button></p>
        </form>`,
        true,
      ),
    );
  }

  if (req.method === "POST" && path === "/profile") {
    const form = await readForm(req);
    state.displayName = form.get("displayName")?.trim() || state.displayName;
    return redirect(res, "/profile?saved=1");
  }

  if (req.method === "GET" && path === "/users") {
    const rows = state.users
      .map(
        (u) => `<tr>
          <td>${esc(u.name)}</td><td>${esc(u.email)}</td>
          <td><form method="post" action="/users/delete" style="margin:0">
            <input type="hidden" name="email" value="${esc(u.email)}">
            <button type="submit" data-bench-id="delete-${esc(u.name.toLowerCase())}">Delete</button>
          </form></td>
        </tr>`,
      )
      .join("");
    const deleted = url.searchParams.get("deleted");
    return send(
      res,
      200,
      layout(
        "Users",
        `<h1>Users</h1>
        ${deleted ? `<p role="status" data-bench-id="user-deleted">Deleted ${esc(deleted)}</p>` : ""}
        <table aria-label="Users">
          <thead><tr><th>Name</th><th>Email</th><th>Actions</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>`,
        true,
      ),
    );
  }

  if (req.method === "POST" && path === "/users/delete") {
    const form = await readForm(req);
    const user = state.users.find((u) => u.email === form.get("email"));
    state.users = state.users.filter((u) => u !== user);
    return redirect(res, `/users${user ? `?deleted=${encodeURIComponent(user.name)}` : ""}`);
  }

  send(res, 404, layout("Not found", "<h1>Not found</h1>", true));
}

export interface RunningSite {
  url: string;
  /** Forget sessions and data changes, e.g. between tests. */
  reset(): void;
  close(): Promise<void>;
}

export function startSite(port = 0): Promise<RunningSite> {
  let state = freshState();
  const server = createServer((req, res) => {
    handle(req, res, state).catch((err) => send(res, 500, `<pre>${esc(String(err))}</pre>`));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const { port: actual } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${actual}`,
        reset: () => (state = freshState()),
        close: () =>
          new Promise((r) => {
            server.close(() => r());
            // Don't wait for a /slow answer still pending.
            server.closeAllConnections();
          }),
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PORT ?? 3000);
  startSite(port).then((s) => console.log(`Fixture site on ${s.url}`));
}
