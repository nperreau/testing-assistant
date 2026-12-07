/**
 * Public benchmark pages of graded difficulty. No session needed.
 * Every element a golden refers to carries `data-bench-id`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; }
  label { display: block; margin-top: .75rem; }
  [role=listbox] { list-style: none; border: 1px solid #999; padding: 0; margin: .25rem 0; width: 10rem; }
  [role=option] { padding: .25rem .5rem; cursor: pointer; }
  [role=option]:hover { background: #eee; }
  article { border: 1px solid #ddd; padding: .5rem; margin: .5rem 0; }
  header nav a { margin-right: .5rem; }
</style></head>
<body>
${body}
${script ? `<script>${script}</script>` : ""}
</body></html>`;
}

function send(res: ServerResponse, html: string, status = 200) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(new URLSearchParams(data)));
    req.on("error", reject);
  });
}

// ---------- signup: inputs with placeholders only, a checkbox wrapped in its label ----------

function signupPage(error?: string) {
  return page(
    "Sign up",
    `<main>
    <h1>Create your account</h1>
    ${error ? `<p role="alert" data-bench-id="signup-error">${esc(error)}</p>` : ""}
    <form method="post" action="/signup" aria-label="Sign up">
      <p><input name="name" placeholder="Full name" data-bench-id="signup-name"></p>
      <p><input name="email" type="email" placeholder="Email address" data-bench-id="signup-email"></p>
      <p><input name="password" type="password" placeholder="Choose a password" data-bench-id="signup-password"></p>
      <label><input type="checkbox" name="terms" data-bench-id="signup-terms"> I accept the terms</label>
      <p><button type="submit" data-bench-id="signup-submit">Create account</button></p>
    </form>
    </main>`,
  );
}

// ---------- preferences: native select, custom (div) dropdown, checkbox ----------

const PREFERENCES_SCRIPT = `
const btn = document.getElementById("theme-btn");
const list = document.getElementById("theme-list");
btn.addEventListener("click", () => {
  const open = list.hidden;
  list.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
});
for (const opt of list.querySelectorAll("[role=option]")) {
  opt.addEventListener("click", () => {
    btn.textContent = opt.textContent;
    for (const o of list.querySelectorAll("[role=option]")) o.setAttribute("aria-selected", String(o === opt));
    list.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  });
}
document.getElementById("prefs").addEventListener("submit", (e) => {
  e.preventDefault();
  const lang = document.getElementById("lang").value;
  const emails = document.getElementById("emails").checked ? "emails on" : "emails off";
  document.getElementById("pref-status").textContent = "Preferences saved: " + lang + ", " + btn.textContent + ", " + emails;
});
`;

function preferencesPage() {
  return page(
    "Preferences",
    `<main>
    <h1>Preferences</h1>
    <form id="prefs" aria-label="Preferences">
      <label for="lang">Language</label>
      <select id="lang" data-bench-id="pref-language">
        <option>English</option><option>German</option><option>French</option>
      </select>
      <p><span id="theme-label">Theme</span>
        <button type="button" id="theme-btn" aria-haspopup="listbox" aria-expanded="false"
          aria-labelledby="theme-label theme-btn" data-bench-id="pref-theme">Light</button></p>
      <ul role="listbox" id="theme-list" aria-labelledby="theme-label" hidden>
        <li role="option" aria-selected="true" data-bench-id="theme-light">Light</li>
        <li role="option" aria-selected="false" data-bench-id="theme-dark">Dark</li>
        <li role="option" aria-selected="false" data-bench-id="theme-system">System</li>
      </ul>
      <label><input type="checkbox" id="emails" checked data-bench-id="pref-emails"> Email notifications</label>
      <p><button type="submit" data-bench-id="pref-save">Save preferences</button></p>
    </form>
    <p role="status" id="pref-status" data-bench-id="pref-status"></p>
    </main>`,
    PREFERENCES_SCRIPT,
  );
}

// ---------- settings dialog: a modal with a Kendo-like dropdown ----------
// Its list is outside the dialog, at the end of the page (as widget kits draw popups), and closes
// like Kendo's: when the focus leaves the dropdown, and on a mousedown anywhere else.

const SETTINGS_DIALOG_SCRIPT = `
const db = document.getElementById("db");
const value = document.getElementById("db-value");
const popup = document.getElementById("db-popup");
const open = () => {
  popup.hidden = false;
  popup.setAttribute("aria-hidden", "false");
  db.setAttribute("aria-expanded", "true");
  db.focus();
};
const close = () => {
  popup.hidden = true;
  popup.setAttribute("aria-hidden", "true");
  db.setAttribute("aria-expanded", "false");
};
db.addEventListener("click", () => (popup.hidden ? open() : close()));
db.addEventListener("focusout", (e) => {
  if (!db.contains(e.relatedTarget)) close();
});
document.addEventListener("mousedown", (e) => {
  if (!popup.hidden && !popup.contains(e.target) && !db.contains(e.target)) close();
});
// Choosing an option mustn't take the focus from the dropdown (it would close first).
popup.addEventListener("mousedown", (e) => e.preventDefault());
for (const opt of popup.querySelectorAll("[role=option]")) {
  opt.addEventListener("click", () => {
    value.textContent = opt.textContent;
    close();
  });
}
document.getElementById("save").addEventListener("click", () => {
  document.getElementById("settings-status").textContent = "Saved: " + value.textContent;
});
`;

function settingsDialogPage() {
  return page(
    "Settings",
    `<main aria-hidden="true"><h1>Laboratory</h1></main>
    <div role="dialog" aria-modal="true" aria-labelledby="settings-title" style="border:1px solid #999;padding:1rem;width:20rem">
      <h2 id="settings-title">Settings</h2>
      <span id="db-label">Database:</span>
      <span id="db" tabindex="0" role="combobox" aria-labelledby="db-label" aria-expanded="false" aria-controls="db-list"
        data-bench-id="settings-db" style="display:inline-block;border:1px solid #999;padding:.25rem;width:14rem;cursor:pointer">
        <span id="db-value">Select database...</span>
        <button type="button" tabindex="-1" aria-label="select" data-bench-id="settings-db-open">▾</button>
      </span>
      <p><button type="button" id="save" data-bench-id="settings-save">Save</button></p>
      <p role="status" id="settings-status" data-bench-id="settings-status"></p>
    </div>
    <div id="db-popup" hidden aria-hidden="true" style="position:absolute;top:9.5rem;left:3rem;background:#fff;border:1px solid #999;width:14rem">
      <ul role="listbox" id="db-list" style="margin:0;border:0;width:auto">
        <li role="option" data-bench-id="settings-db-opcenter">OpcenterRDnL</li>
        <li role="option" data-bench-id="settings-db-ped">RDnL_PED</li>
      </ul>
    </div>`,
    SETTINGS_DIALOG_SCRIPT,
  );
}

// ---------- account: a modal confirm in front of a lookalike "Delete" button ----------

const ACCOUNT_SCRIPT = `
const dlg = document.getElementById("confirm");
const status = document.getElementById("account-status");
document.getElementById("open-delete").addEventListener("click", () => dlg.showModal());
document.getElementById("cancel").addEventListener("click", () => dlg.close());
document.getElementById("confirm-delete").addEventListener("click", () => { dlg.close(); status.textContent = "Account deleted"; });
document.getElementById("photo-delete").addEventListener("click", () => { status.textContent = "Photo deleted"; });
`;

function accountPage() {
  return page(
    "Account",
    `<main>
    <h1>Account</h1>
    <section aria-label="Profile photo">
      <h2>Profile photo</h2>
      <button id="photo-delete" data-bench-id="photo-delete">Delete</button>
    </section>
    <section aria-label="Danger zone">
      <h2>Danger zone</h2>
      <button id="open-delete" data-bench-id="account-delete-open">Delete account</button>
    </section>
    <p role="status" id="account-status" data-bench-id="account-status"></p>
    </main>
    <dialog id="confirm" aria-labelledby="confirm-title" data-bench-id="confirm-dialog">
      <h2 id="confirm-title">Delete account?</h2>
      <p>This cannot be undone.</p>
      <button id="cancel" data-bench-id="confirm-cancel">Cancel</button>
      <button id="confirm-delete" data-bench-id="confirm-delete">Delete</button>
    </dialog>`,
    ACCOUNT_SCRIPT,
  );
}

// ---------- reports: content that arrives 1.5 s after the click ----------

const REPORTS_SCRIPT = `
document.getElementById("generate").addEventListener("click", () => {
  const out = document.getElementById("out");
  out.innerHTML = '<p role="status">Generating…</p>';
  setTimeout(() => {
    out.innerHTML = '<h2 data-bench-id="report-heading">Report ready</h2>' +
      '<table aria-label="Sales"><tr><th>Month</th><th>Sales</th></tr><tr><td>March</td><td>1,204</td></tr></table>';
  }, 1500);
});
`;

function reportsPage() {
  return page(
    "Reports",
    `<main>
    <h1>Reports</h1>
    <p><button id="generate" data-bench-id="report-generate">Generate report</button></p>
    <div id="out"></div>
    </main>`,
    REPORTS_SCRIPT,
  );
}

// ---------- catalog: a large page; one product among many identical buttons ----------

const ADJECTIVES = ["Red", "Blue", "Green", "Black", "White", "Small", "Large", "Classic", "Modern", "Vintage"];
const NOUNS = ["Mug", "Lamp", "Chair", "Notebook", "Backpack", "Bottle"];
export const CATALOG = ADJECTIVES.flatMap((a) => NOUNS.map((n) => `${a} ${n}`)); // 60 products

const slug = (s: string) => s.toLowerCase().replace(/\s+/g, "-");

const CATALOG_SCRIPT = `
let count = 0;
for (const b of document.querySelectorAll("button.add")) {
  b.addEventListener("click", () => { count++; document.getElementById("count").textContent = String(count); });
}
`;

function catalogPage() {
  const categories = ["Kitchen", "Office", "Outdoor", "Travel", "Garden", "Kids", "Sale", "New", "Gifts", "Brands"];
  const products = CATALOG.map(
    (p, i) => `<article aria-label="${p}">
      <h3>${p}</h3><p>€${(9 + (i % 7) * 3).toFixed(2)}</p>
      <button class="add" data-bench-id="add-${slug(p)}">Add to cart</button>
    </article>`,
  ).join("\n");
  return page(
    "Catalog",
    `<header>
      <nav aria-label="Categories">${categories.map((c) => `<a href="#${c}">${c}</a>`).join(" ")}</nav>
      <p><a href="#cart" data-bench-id="cart-link">Cart (<span id="count">0</span>)</a></p>
    </header>
    <main>
      <h1>Catalog</h1>
      ${products}
    </main>
    <footer><p>© Fixture Shop</p></footer>`,
    CATALOG_SCRIPT,
  );
}

/** Handles the public benchmark pages; returns false for anything else. */
export async function handleBenchPage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (req.method === "GET" && path === "/signup") return send(res, signupPage()), true;
  if (req.method === "POST" && path === "/signup") {
    const form = await readForm(req);
    if (!form.get("terms")) return send(res, signupPage("You must accept the terms")), true;
    const name = form.get("name") || "there";
    res.writeHead(303, { location: `/signup/done?name=${encodeURIComponent(name)}` });
    return res.end(), true;
  }
  if (req.method === "GET" && path === "/signup/done") {
    const name = url.searchParams.get("name") ?? "";
    return (
      send(
        res,
        page("Welcome", `<main><h1 data-bench-id="signup-done-heading">Account created</h1><p>Welcome, ${esc(name)}.</p></main>`),
      ),
      true
    );
  }
  if (req.method === "GET" && path === "/preferences") return send(res, preferencesPage()), true;
  if (req.method === "GET" && path === "/account") return send(res, accountPage()), true;
  if (req.method === "GET" && path === "/settings-dialog") return send(res, settingsDialogPage()), true;
  if (req.method === "GET" && path === "/reports") return send(res, reportsPage()), true;
  if (req.method === "GET" && path === "/catalog") return send(res, catalogPage()), true;
  return false;
}
