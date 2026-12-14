// The capture overlay, run in the page under test (installed by overlay.ts as an init script).
// Plain browser JavaScript: it is sent to the page as text, as written.
//
// During a person's turn it shows the step in a bar, highlights the element under the pointer
// (snapped to what will be targeted), and on click freezes it and opens a popup with the likely
// action first. Everything else the page would get from the person (clicks, keys) is held back
// while the turn lasts. Outside a turn it is not in the page at all.
//
// The page must not notice the overlay either: a dropdown list that closes when focus leaves it
// or on a click elsewhere (Kendo, most widget kits) would close as soon as the person picks one
// of its options. So the overlay's own events are stopped before any page listener hears them,
// and the popup doesn't take the page's focus unless the person has to type: its OK button only
// looks focused, and the keys (caught anyway during a turn) are sent to it.
//
// It lives in a closed shadow root on an aria-hidden host, so the page's CSS, the accessibility
// snapshot and locators don't see it; and it is taken out of the document between turns.
//
// `targetFor(el)` → { el, ref, role } | undefined   (tags.ts)
// `cfg`: { binding, tagProp, genProp, controls, canStop }
(targetFor, cfg) => {
  if (window.top !== window || window.__explorerOverlay) return;

  const send = (msg) => window[cfg.binding](msg);

  // ---------- state ----------
  let turn = null; // the turn shown; null outside a turn
  let hover = null; // { el, ref, role } under the pointer
  let stack = []; // Alt+↑ history, to come back down with Alt+↓
  let picked = null; // { target, info, index, edits } once clicked
  let prompt = null; // the bar's inline prompt: { act, label, value }
  let sent = false; // an answer is on its way: wait for the next turn
  let message = ""; // a short note in the bar (nothing to pick here, …)
  let dirty = false; // the page changed since its elements were marked
  let refreshing = null; // the refresh in flight
  let lastRefresh = 0;
  let pointer = null; // last pointer position { x, y }
  let barAtBottom = true; // the top of a page usually holds what gets picked (headings, navigation)
  let vfocus = null; // the popup part that looks focused ("ok", "cancel", "choice:1", "checked"), the real focus staying in the page
  let removing = false; // a recorded action is being removed: the list is about to change
  let listScroll = null; // where the recorded list was scrolled, to keep it there after a removal
  let confirmStop = false; // the bar asks "stop the run?"
  let stopping = false; // Stop was confirmed: the run is ending

  // ---------- DOM ----------
  const host = document.createElement("explorer-capture");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; display: block;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    * { box-sizing: border-box; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
    .box { position: fixed; border: 2px solid #0a84ff; background: rgba(10,132,255,.12); border-radius: 3px; display: none; pointer-events: none; }
    .box.picked { border-color: #ff9f0a; background: rgba(255,159,10,.14); }
    .tag { position: fixed; display: none; pointer-events: none; background: #0a84ff; color: #fff; padding: 1px 6px; border-radius: 3px; font-size: 12px; white-space: nowrap; }
    .bar { position: fixed; left: 50%; transform: translateX(-50%); top: 8px; width: min(760px, calc(100vw - 16px)); pointer-events: auto;
      background: #1f2328; color: #f0f3f6; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.35); padding: 8px 10px; }
    .bar.bottom { top: auto; bottom: 8px; }
    .bar .step b { color: #9cdcfe; }
    .bar .last { color: #b5bcc4; font-size: 12px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .bar .done { list-style: none; margin: 4px 0 0; padding: 0; max-height: 8.6em; overflow-y: auto; color: #b5bcc4; font-size: 12px; }
    .bar .done li { display: flex; align-items: baseline; gap: 4px; }
    .bar .done .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .bar .done li:last-child { color: #f0f3f6; }
    .bar .done button.rm { flex: none; padding: 0 6px; font-size: 11px; line-height: 16px; background: transparent; border-color: transparent; color: #8b949e; }
    .bar .done li:hover button.rm { border-color: #484f58; color: #f0f3f6; }
    .bar .done button.rm:hover { background: #5a1e1e; border-color: #ff8a80; }
    .bar .done .n { display: inline-block; min-width: 22px; color: #8b949e; }
    .bar .warn { color: #ffcc66; }
    .bar .error { color: #ff8a80; margin-top: 4px; }
    .bar .note { color: #ffcc66; margin-top: 4px; }
    .bar .hint { color: #8b949e; font-size: 12px; margin-top: 4px; }
    .bar .help { background: #3a2f12; color: #ffd479; border-radius: 5px; padding: 4px 8px; margin-bottom: 6px; }
    .bar .help b { color: #ffe7a8; }
    .bar .help .why { color: #f0f3f6; }
    .row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; align-items: center; }
    button { background: #30363d; color: #f0f3f6; border: 1px solid #484f58; border-radius: 5px; padding: 3px 9px; cursor: pointer; }
    button:hover { background: #3b434b; }
    button.primary { background: #0a84ff; border-color: #0a84ff; }
    button.danger { background: #5a1e1e; border-color: #a33; }
    button.danger:hover { background: #7a2626; }
    .row .end { margin-left: auto; }
    input[type=text], select { background: #0d1117; color: #f0f3f6; border: 1px solid #484f58; border-radius: 5px; padding: 3px 6px; min-width: 0; }
    input[type=text] { flex: 1; }
    .popup { position: fixed; display: none; pointer-events: auto; width: 340px; background: #1f2328; color: #f0f3f6; border-radius: 8px;
      box-shadow: 0 6px 24px rgba(0,0,0,.35); padding: 8px 10px; }
    .popup .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .popup .title small { color: #8b949e; font-weight: normal; }
    .popup .hint { color: #8b949e; font-size: 12px; }
    .popup label.choice { display: flex; gap: 6px; align-items: center; padding: 2px 0; cursor: pointer; }
    .chip { font-size: 12px; padding: 1px 6px; background: #21262d; }
    .vfocus { outline: 2px solid #9cdcfe; outline-offset: 1px; border-radius: 4px; }
  </style>
  <div class="box"></div><div class="tag"></div><div class="popup"></div><div class="bar"></div>`;
  const $ = (sel) => root.querySelector(sel);
  const box = $(".box");
  const tag = $(".tag");
  const bar = $(".bar");
  const popup = $(".popup");

  const h = (name, attrs, ...children) => {
    const e = document.createElement(name);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k in e && typeof v !== "string") e[k] = v;
      else e.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
    return e;
  };

  // ---------- marks ----------
  const tagOf = (e) => {
    const t = e && e[cfg.tagProp];
    return t && t.gen === window[cfg.genProp] ? { el: e, ref: t.ref, role: t.role } : undefined;
  };
  const parentOf = (e) => {
    if (e.parentElement) return e.parentElement;
    const r = e.getRootNode && e.getRootNode();
    return r && r.host ? r.host : null;
  };
  /** The marked element around `t`, any role. */
  const markedParent = (t) => {
    for (let cur = parentOf(t.el); cur; cur = parentOf(cur)) {
      const p = tagOf(cur);
      if (p) return p;
    }
    return undefined;
  };
  const isControl = (t) => !!t && cfg.controls.includes(t.role);
  const inOverlay = (e) => e.composedPath().includes(host);

  // The page changed: its new elements aren't marked yet. Our own host doesn't count.
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.target === host || [...r.addedNodes, ...r.removedNodes].includes(host)) continue;
      dirty = true;
      return;
    }
  });

  const refresh = () => {
    if (!refreshing) {
      refreshing = (async () => {
        try {
          await send({ type: "refresh" });
        } finally {
          dirty = false;
          lastRefresh = Date.now();
          refreshing = null;
        }
      })();
    }
    return refreshing;
  };

  // ---------- drawing ----------
  const current = () => (picked ? picked.target : hover);

  const drawBox = () => {
    const t = current();
    if (!turn || !t || !t.el.isConnected) {
      box.style.display = tag.style.display = "none";
      return;
    }
    const r = t.el.getBoundingClientRect();
    Object.assign(box.style, { display: "block", left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
    box.classList.toggle("picked", !!picked);
    tag.textContent = picked && picked.info ? `${picked.info.role}${picked.info.name ? ` “${picked.info.name}”` : ""}` : t.role;
    // Hovering: the tag goes under the element, so it doesn't hide the label above a field.
    // Picked: above it, as the popup opens under it.
    const fitsBelow = r.bottom + 26 < innerHeight;
    const fitsAbove = r.top >= 22;
    const above = picked ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove;
    Object.assign(tag.style, { display: "block", left: `${Math.max(0, r.left)}px`, top: `${above ? r.top - 22 : r.bottom + 4}px` });
    if (picked && popup.style.display === "block") placePopup(r);
  };

  const placePopup = (r) => {
    const pw = popup.offsetWidth || 340;
    const ph = popup.offsetHeight || 200;
    const below = r.bottom + 8;
    const top = below + ph < innerHeight ? below : Math.max(8, r.top - ph - 8);
    const left = Math.min(Math.max(8, r.left), innerWidth - pw - 8);
    Object.assign(popup.style, { left: `${left}px`, top: `${top}px` });
  };

  /** Appends the children that are there (no "null" text for the ones left out). */
  const fill = (el, ...kids) => el.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));

  /** Why the AI handed the turn over (`turn.help.trigger`). */
  const HELP_TITLE = { asked: "The AI asks for your help:", "gave-up": "The AI gave up:", stuck: "The AI is stuck:" };

  const drawBar = () => {
    // Keep what was typed in the prompt across redraws.
    const typed = root.querySelector('[data-act="prompt-input"]');
    if (prompt && typed) prompt.value = typed.value;
    bar.className = `bar${barAtBottom ? " bottom" : ""}`;
    bar.replaceChildren();
    if (!turn) return;
    fill(bar,
      turn.help ? h("div", { class: "help" }, h("b", {}, HELP_TITLE[turn.help.trigger] || "The AI needs your help"), " ", h("span", { class: "why" }, turn.help.message),
        h("div", { class: "hint" }, "Do the next action of this step: the AI goes on after it. Or mark the step done, or say it can't be done.")) : null,
      h("div", { class: "step" }, h("b", {}, `Step ${turn.stepNumber} of ${turn.stepCount}`), " ", turn.stepText),
      turn.done.length
        ? h(
            "ol",
            { class: "done", "aria-label": "Recorded in this step" },
            turn.done.map((d, i) =>
              h(
                "li",
                {},
                h("span", { class: "n" }, `${i + 1}.`),
                h(
                  "span",
                  { class: "what", title: d },
                  d,
                  i === turn.done.length - 1 && turn.lastRecorded && turn.lastRecorded.fragile
                    ? h("span", { class: "warn" }, "  ⚠ fragile locator: pick a more specific element if you can")
                    : null,
                ),
                sent ? null : h("button", { class: "rm", "data-act": "remove", "data-index": String(i), title: "Remove this action from the test", "aria-label": `Remove action ${i + 1}` }, "✕"),
              ),
            ),
          )
        : h("div", { class: "last" }, "Nothing recorded in this step yet"),
      turn.lastError ? h("div", { class: "error" }, turn.lastError) : null,
      message ? h("div", { class: "note" }, message) : null,
    );
    // A long step scrolls its list: keep the latest action in sight (or, after a removal, where it was).
    const list = bar.querySelector(".done");
    if (list) list.scrollTop = listScroll ?? list.scrollHeight;
    listScroll = null;
    if (sent) {
      fill(bar, h("div", { class: "hint" }, stopping ? "Stopping the run…" : "Recording…"));
      return;
    }
    if (confirmStop) {
      fill(
        bar,
        h(
          "div",
          { class: "row" },
          h("span", {}, "Stop the run? The steps done so far are kept; this one isn't."),
          h("button", { class: "danger", "data-act": "stop-ok" }, "Stop ⏎"),
          h("button", { "data-act": "stop-cancel" }, "Keep recording"),
        ),
      );
      return;
    }
    if (prompt) {
      const input = h("input", { type: "text", value: prompt.value, "data-act": "prompt-input" });
      fill(
        bar,
        h("div", { class: "row" }, h("span", {}, prompt.label), input, h("button", { class: "primary", "data-act": "prompt-ok" }, "OK"), h("button", { "data-act": "prompt-cancel" }, "Cancel")),
      );
      input.focus();
      return;
    }
    fill(
      bar,
      h("div", { class: "hint" }, "Point at an element and click it · Alt+↑ / Alt+↓: the element around it / back · Esc: cancel · Ctrl+⏎: step done"),
      h(
        "div",
        { class: "row" },
        h("button", { class: "primary", "data-act": "done" }, "Step done"),
        h("button", { "data-act": "goto" }, "Go to URL…"),
        h("button", { "data-act": "press" }, "Press key…"),
        h("button", { "data-act": "url" }, "Check the URL…"),
        h("button", { "data-act": "fail" }, "Can't do this step…"),
        h("button", { "data-act": "move", title: "Move this bar" }, barAtBottom ? "↑" : "↓"),
        cfg.canStop ? h("button", { class: "danger end", "data-act": "stop", title: "Stop the run: the steps done so far are kept" }, "■ Stop") : null,
      ),
    );
  };

  const FIELD = { value: "value", expected: "expected", option: "option", checked: "checked", key: "key" };

  const drawPopup = () => {
    if (!picked || !picked.info) {
      popup.style.display = "none";
      return;
    }
    // Keep what was typed in the editor across redraws.
    if (popup.style.display === "block") readEdit();
    const { info } = picked;
    const choice = info.choices[picked.index];
    const field = choice.edit && FIELD[choice.edit];
    const value = field ? (field in picked.edits ? picked.edits[field] : choice.decision[field]) : undefined;

    let editor = null;
    if (choice.edit === "option") {
      editor = h("select", { "data-act": "edit", "data-field": field }, choice.options.map((o) => h("option", { value: o, selected: o === value }, o)));
    } else if (choice.edit === "checked") {
      editor = h("label", { class: "choice", "data-vf": "checked" }, h("input", { type: "checkbox", "data-act": "edit", "data-field": field, checked: !!value }), "checked");
    } else if (field) {
      editor = h("input", { type: "text", value: value ?? "", "data-act": "edit", "data-field": field });
    }
    const vars =
      (choice.edit === "value" || choice.edit === "expected") && turn.variables.length
        ? h("div", { class: "row" }, "Use:", turn.variables.map((v) => h("button", { class: "chip", "data-var": v }, `{{${v}}}`)))
        : null;

    popup.replaceChildren();
    fill(
      popup,
      h("div", { class: "title" }, `${info.role}${info.name ? ` “${info.name}”` : ""} `, h("small", {}, info.ref)),
      h(
        "div",
        { style: "margin-top:4px" },
        info.choices.map((c, i) =>
          h(
            "label",
            { class: "choice", "data-vf": `choice:${i}` },
            h("input", { type: "radio", name: "choice", "data-choice": String(i), checked: i === picked.index }),
            c.label,
          ),
        ),
      ),
      editor ? h("div", { class: "row" }, editor) : null,
      vars,
      h(
        "div",
        { class: "row" },
        h("button", { class: "primary", "data-act": "ok", "data-vf": "ok" }, "OK ⏎"),
        h("button", { "data-act": "cancel", "data-vf": "cancel" }, "Cancel"),
        h("span", { class: "hint" }, "Ctrl+⏎: OK, then step done"),
      ),
    );
    popup.style.display = "block";
    drawBox();
    // Typing needs the real focus (and takes it from the page). Anything else only looks focused.
    const edit = popup.querySelector('[data-act="edit"]');
    if (edit && needsTyping(edit)) {
      vfocus = null;
      edit.focus();
    } else {
      if (!vfocus || !popup.querySelector(`[data-vf="${vfocus}"]`)) vfocus = "ok";
      // A field focused for the choice shown before: let go of it.
      if (root.activeElement) root.activeElement.blur();
    }
    markFocus();
  };

  /** A text box or a list: the person types into it, so it gets the real focus. */
  const needsTyping = (el) => el.tagName === "SELECT" || (el.tagName === "INPUT" && el.type === "text");

  const markFocus = () => {
    for (const e of popup.querySelectorAll("[data-vf]")) e.classList.toggle("vfocus", e.getAttribute("data-vf") === vfocus);
  };

  /** Moves the look-alike focus along the popup's parts: choices, check box, OK, Cancel. */
  const moveFocus = (step) => {
    const parts = Array.from(popup.querySelectorAll("[data-vf]")).map((e) => e.getAttribute("data-vf"));
    if (!parts.length) return;
    const i = parts.indexOf(vfocus);
    vfocus = parts[(i + step + parts.length) % parts.length];
    markFocus();
  };

  const setChoice = (i) => {
    if (!picked || !picked.info || i < 0 || i >= picked.info.choices.length) return;
    readEdit();
    picked.index = i;
    if (vfocus && vfocus.startsWith("choice:")) vfocus = `choice:${i}`;
    drawPopup();
  };

  const toggleChecked = () => {
    const box = popup.querySelector('[data-act="edit"][type="checkbox"]');
    if (!box) return;
    box.checked = !box.checked;
    readEdit();
  };

  /** Space on the part that looks focused. */
  const activate = () => {
    if (!vfocus) return;
    if (vfocus === "ok") confirmPick(false);
    else if (vfocus === "cancel") cancel();
    else if (vfocus === "checked") toggleChecked();
    else if (vfocus.startsWith("choice:")) setChoice(Number(vfocus.slice(7)));
  };

  /** Keys for the popup while the real focus stays in the page. True: the key was for the popup. */
  const popupKey = (e) => {
    if (!picked || !picked.info || e.altKey) return false;
    if (e.ctrlKey || e.metaKey) {
      if (e.key !== "Enter") return false;
      confirmPick(true);
      return true;
    }
    switch (e.key) {
      case "Enter":
        if (vfocus === "cancel") cancel();
        else confirmPick(false);
        return true;
      case "Escape":
        cancel();
        return true;
      case "ArrowDown":
      case "ArrowUp":
        setChoice(picked.index + (e.key === "ArrowDown" ? 1 : -1));
        return true;
      case "Tab":
        moveFocus(e.shiftKey ? -1 : 1);
        return true;
      case " ":
        activate();
        return true;
    }
    return false;
  };

  const draw = () => {
    drawBar();
    drawPopup();
    drawBox();
  };

  // ---------- answering ----------
  /** Sends the person's decision; `thenDone`: the step is done once it has been recorded. */
  const answer = (decision, thenDone = false) => {
    sent = true;
    picked = null;
    vfocus = null;
    prompt = null;
    message = "";
    draw();
    send({ type: "answer", decision, ...(thenDone ? { thenDone: true } : {}) });
  };

  const readEdit = () => {
    // The editor says which field it edits: it may be from the choice shown before a switch.
    const e = popup.querySelector('[data-act="edit"]');
    if (!e || !picked) return;
    picked.edits[e.getAttribute("data-field")] = e.type === "checkbox" ? e.checked : e.value;
  };

  const confirmPick = (thenDone) => {
    readEdit();
    // Only the chosen action's own field: text typed for another choice must not come along.
    const choice = picked.info.choices[picked.index];
    const field = choice.edit && FIELD[choice.edit];
    answer(field && field in picked.edits ? { ...choice.decision, [field]: picked.edits[field] } : choice.decision, thenDone);
  };

  /** Ends the run (confirmed): the steps done so far are kept, this one stops where it is. */
  const stopRun = () => {
    confirmStop = false;
    stopping = true;
    sent = true;
    picked = null;
    prompt = null;
    vfocus = null;
    message = "";
    draw();
    send({ type: "stop" });
  };

  const cancel = () => {
    if (confirmStop) confirmStop = false;
    else if (prompt) prompt = null;
    else if (picked) {
      picked = null;
      stack = [];
    }
    vfocus = null;
    message = "";
    draw();
  };

  /** Freezes `t` and asks what can be done with it. */
  const pick = async (t) => {
    picked = { target: t, info: null, index: 0, edits: {} };
    vfocus = null;
    message = "";
    draw();
    const info = await send({ type: "choices", ref: t.ref });
    if (!picked || picked.target !== t) return;
    if (!info) {
      picked = null;
      dirty = true;
      message = "That element changed: point at it again.";
      draw();
      return;
    }
    picked.info = info;
    draw();
  };

  /** Takes recorded action `index` out of the step. The page keeps what it did. */
  const removeAction = async (index) => {
    if (removing || !turn || !turn.done[index]) return;
    removing = true;
    const what = turn.done[index];
    const list = bar.querySelector(".done");
    try {
      const now = await send({ type: "remove", index });
      if (!turn || sent) return;
      if (now) {
        turn.done = now.done;
        turn.lastRecorded = now.lastRecorded;
        message = `Removed “${what}” from the test. The page still shows what it did.`;
      } else message = "That action couldn't be removed.";
      listScroll = list ? list.scrollTop : null;
      drawBar();
    } finally {
      removing = false;
    }
  };

  const startPrompt = (act) => {
    const path = location.pathname + location.search;
    const prompts = {
      goto: { label: "Go to", value: path },
      press: { label: "Press key", value: "Enter" },
      url: { label: "The URL is", value: path },
      fail: { label: "Why not?", value: "" },
    };
    prompt = { act, ...prompts[act] };
    picked = null;
    confirmStop = false;
    draw();
  };

  const confirmPrompt = (thenDone) => {
    const v = (root.querySelector('[data-act="prompt-input"]') || {}).value || "";
    const act = prompt.act;
    if (act === "fail" && !v.trim()) {
      message = "Say why the step can't be done.";
      draw();
      return;
    }
    const decisions = {
      goto: { action: "goto", url: v },
      press: { action: "press", key: v },
      url: { action: "assert", kind: "url", expected: v },
      fail: { action: "fail", reason: v },
    };
    // A step that can't be done isn't done either.
    answer(decisions[act], thenDone && act !== "fail");
  };

  /** A click on a part of the overlay (`el`, inside the shadow root). */
  const overlayClick = (e, el) => {
    if (!turn || sent || !el || !el.closest) return;
    const attr = (name) => {
      const a = el.closest(`[${name}]`);
      return a ? a.getAttribute(name) : null;
    };
    const act = attr("data-act");
    const v = attr("data-var");
    const vf = attr("data-vf");
    if (v) {
      const input = popup.querySelector('[data-act="edit"]');
      if (input) input.value = `{{${v}}}`;
      readEdit();
      return;
    }
    // Choices and the check box are done here, not by the browser: their labels never take the focus.
    if (vf && vf.startsWith("choice:")) {
      e.preventDefault();
      vfocus = vf;
      setChoice(Number(vf.slice(7)));
      return;
    }
    if (vf === "checked") {
      e.preventDefault();
      vfocus = vf;
      toggleChecked();
      markFocus();
      return;
    }
    if (act === "remove") removeAction(Number(attr("data-index")));
    else if (act === "done") answer({ action: "done" });
    else if (act === "goto" || act === "press" || act === "url" || act === "fail") startPrompt(act);
    else if (act === "prompt-ok") confirmPrompt(e.ctrlKey || e.metaKey);
    else if (act === "stop") {
      confirmStop = true;
      picked = null;
      prompt = null;
      vfocus = null;
      message = "";
      draw();
    } else if (act === "stop-ok") stopRun();
    else if (act === "prompt-cancel" || act === "cancel" || act === "stop-cancel") cancel();
    else if (act === "ok") confirmPick(e.ctrlKey || e.metaKey);
    else if (act === "move") {
      barAtBottom = !barAtBottom;
      drawBar();
    }
  };

  /** A key typed into a part of the overlay that has the real focus (a text box, a list, the bar's prompt). */
  const overlayKey = (e) => {
    if (!turn || sent) return;
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      onKey(e);
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Ctrl+Enter: OK, then the step is done.
      const thenDone = e.ctrlKey || e.metaKey;
      if (confirmStop) stopRun();
      else if (prompt) confirmPrompt(thenDone);
      else if (picked && picked.info) confirmPick(thenDone);
      else if (!picked && thenDone) answer({ action: "done" });
    } else if (e.key === "Tab") {
      // The browser would move the focus on, into the page.
      e.preventDefault();
    }
  };

  // ---------- the page, while it's the person's turn ----------
  const point = (x, y) => {
    const el = document.elementFromPoint(x, y);
    return el && el !== host ? targetFor(el) : undefined;
  };

  const onMove = (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    if (!turn || sent || picked || prompt) return;
    const t = point(e.clientX, e.clientY);
    if ((!t || !isControl(t)) && dirty && Date.now() - lastRefresh > 500) {
      // Pointing into something new (an opened menu…): mark it, then look again.
      refresh().then(() => {
        if (pointer && !picked) {
          hover = point(pointer.x, pointer.y) || null;
          drawBox();
        }
      });
    }
    if (!t || !hover || t.el !== hover.el) {
      hover = t || null;
      stack = [];
      drawBox();
    }
  };

  const onClick = async (e) => {
    if (prompt || sent) return;
    if (confirmStop) {
      cancel();
      return;
    }
    if (picked) {
      cancel();
      return;
    }
    let t = point(e.clientX, e.clientY);
    if (dirty && (!t || !isControl(t))) {
      await refresh();
      t = point(e.clientX, e.clientY);
    }
    if (hover && t && hover.el !== t.el && stack.length) t = hover; // keep an Alt+↑ choice
    if (!t) {
      message = "Nothing to pick there.";
      drawBar();
      return;
    }
    pick(t);
  };

  const onKey = (e) => {
    if (sent || popupKey(e)) return;
    if (e.key === "Escape") return cancel();
    if (confirmStop) {
      if (e.key === "Enter" && !e.altKey) stopRun();
      return;
    }
    // Ctrl+Enter with nothing picked: the step is done, as its button says.
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.altKey && !picked && !prompt) return answer({ action: "done" });
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const t = current();
    if (!t) return;
    let next;
    if (e.key === "ArrowUp") {
      next = markedParent(t);
      if (next) stack.push(t);
    } else next = stack.pop();
    if (!next) return;
    if (picked) pick(next);
    else {
      hover = next;
      drawBox();
    }
  };

  const HELD = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "touchstart", "touchend",
    "keydown", "keyup", "keypress", "beforeinput", "input", "submit", "paste"];
  for (const type of HELD) {
    window.addEventListener(
      type,
      (e) => {
        if (!turn || inOverlay(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type === "click") onClick(e);
        else if (type === "keydown") onKey(e);
      },
      true,
    );
  }
  window.addEventListener("mousemove", (e) => onMove(e), { capture: true, passive: true });

  // The overlay's own events: handled here and stopped, so no page listener hears them (registered
  // before the page's scripts, these run first). A widget that closes on a click elsewhere, or when
  // the pointer leaves it, never learns the person used the overlay. The browser's own handling
  // (typing, a list opening) still happens: it isn't a listener.
  const OWN = [...HELD, "change", "focusin", "focusout", "focus", "blur", "mousemove", "pointermove", "wheel",
    "mouseover", "mouseout", "mouseenter", "mouseleave", "pointerover", "pointerout", "pointerenter", "pointerleave"];
  /** The part of the overlay an event is on: where the pointer is, or what has the focus. */
  const partOf = (e) =>
    "clientX" in e && !(e.type === "click" && e.detail === 0) ? root.elementFromPoint(e.clientX, e.clientY) : root.activeElement;
  for (const type of OWN) {
    window.addEventListener(
      type,
      (e) => {
        // From the page into the overlay (mouseout, pointerleave…): the page mustn't see that either.
        const entering = e.relatedTarget === host;
        if (!inOverlay(e) && !entering) return;
        e.stopImmediatePropagation();
        if (entering) return;
        const part = partOf(e);
        if (type === "mousedown") {
          // Only typing takes the focus: a click anywhere else in the overlay leaves it in the page.
          if (!part || !needsTyping(part)) e.preventDefault();
        } else if (type === "click") overlayClick(e, part);
        else if (type === "keydown") overlayKey(e);
        else if (type === "change") readEdit();
      },
      true,
    );
  }
  window.addEventListener("scroll", () => turn && drawBox(), { capture: true, passive: true });
  window.addEventListener("resize", () => turn && drawBox(), { passive: true });

  // ---------- what the server calls ----------
  window.__explorerOverlay = {
    show(t) {
      turn = t;
      sent = false;
      picked = null;
      prompt = null;
      vfocus = null;
      message = "";
      confirmStop = stopping = false;
      stack = [];
      dirty = false;
      lastRefresh = Date.now();
      if (!host.isConnected) document.documentElement.appendChild(host);
      observer.disconnect();
      observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true,
        attributeFilter: ["hidden", "style", "class", "open", "aria-hidden", "aria-expanded", "disabled"],
      });
      hover = pointer ? point(pointer.x, pointer.y) || null : null;
      draw();
    },
    hide() {
      turn = null;
      hover = picked = prompt = vfocus = null;
      observer.disconnect();
      host.remove();
    },
    /** Where a part of the overlay is (tests): a selector inside the overlay. */
    rect(selector) {
      const e = root.querySelector(selector);
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    },
    /** What the overlay shows (tests). */
    state() {
      return {
        turn: !!turn,
        sent,
        hover: hover ? hover.ref : null,
        picked: picked ? picked.target.ref : null,
        choices: picked && picked.info ? picked.info.choices.map((c) => c.label) : null,
        choice: picked && picked.info ? picked.index : null,
        message,
        prompt: prompt ? prompt.act : null,
        confirmStop,
        stopping,
        /** What has the real focus: the data-act of the focused part of the overlay (null: the page has it). */
        focus: root.activeElement ? root.activeElement.getAttribute("data-act") : null,
        /** The part that only looks focused ("ok", "choice:1"…), the real focus staying in the page. */
        vfocus,
        text: bar.textContent,
      };
    },
  };
};
