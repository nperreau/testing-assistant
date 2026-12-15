# Test Explorer — Design

Turns plain-text test steps into a deterministic JSON **action trace** by exploring a live site once with an LLM and a real browser. The trace is later compiled into a script that runs in CI with no AI involved.

```
Test steps (text)
   │
   ▼
[Explorer]   LLM + browser, runs once, step by step on the live site
   │   per decision: snapshot page → LLM picks an element ref + action → harness turns
   │   the ref into a stable locator → checks it targets exactly that element → acts → verifies
   ▼
Action trace (JSON)                ◄── this document
   │
   ▼
[Compiler, no LLM] → Playwright / ATS / …        (later)
   │
   ▼
CI run → on failure, re-explore the broken step  (later: healing)
```

## 1. Goals and non-goals

**Goals**

- Text steps + a base URL produce a trace of actions with stable, verified locators.
- **Any LLM, fully local.** The model is a config entry; nothing in the explorer depends on a provider.
- Work with **small local models**: the LLM makes one tiny, constrained decision at a time; the harness does everything else.
- **Benchmark built in**, so models can be compared and the smallest reliable one chosen.
- Secrets never reach the LLM and never appear in the trace.

**Non-goals (for now)**

- Healing broken steps in CI.
- The compiler (the trace format is designed for it, see §8).
- iframes, multiple tabs/popups, file uploads, drag and drop, canvas apps.

## 2. Input: the test file

Tests are YAML files.

```yaml
name: Login
baseURL: http://localhost:3000
variables:
  EMAIL:    { from: env }                 # value read from env / .env
  PASSWORD: { from: env, secret: true }
settings:
  onStepFailure: stop                     # stop (default) | continue
  translate: true                         # true (default) | false
  blockHttp: true                         # true (default) | false
allowedDomains: [login.example.com]       # optional: hosts the pages may go to besides the site's own
saveState: .auth/user.json                # optional: save cookies/storage after the last step
steps:
  - Go to /login
  - Log in with email {{EMAIL}} and password {{PASSWORD}}
  - Verify the heading "Welcome" is visible
```

```yaml
name: Edit profile
baseURL: http://localhost:3000
startURL: /profile                        # optional: opened before the first step
useState: .auth/user.json                 # optional: start already logged in
steps:
  - Change the display name to "Alice"
  - Verify the text "Profile saved" is visible
```

- Each step gets a stable id (`s1`, `s2`, …). The step text is the unit of review (and later of healing).
- `{{VAR}}` placeholders stay as placeholders everywhere: in the prompt, in the model's output and in the trace. Only the harness substitutes real values, at the moment it acts.

### Start page

`startURL` is the page the browser opens before the first step, so the steps don't need to begin with a "Go to". It is a path on the site (`/OpcenterRDnL/`), resolved against `baseURL` when the test runs (so it follows `--base-url`), or a full address on one of the test's hosts; the navigation restrictions apply to it like to a `goto`. Without it the browser starts on `about:blank` and the first step opens the site.

It is kept apart from `baseURL` on purpose. `baseURL` says where the site is (the allowed host, the sign-in's origin, what a path means), the start page where this test begins. Folding the two together would put an app's folder into `baseURL`, where a path with a leading slash drops it again (`/login` against `https://host/app/` is `https://host/login`), and every test would load a page first, even those whose first step goes elsewhere.

It opens after the setup requests, in the exploration (before an earlier run's actions are replayed on a resume) and in the replay. A start page that doesn't open stops the run as a setup failure, not as a failed step. The trace records it under `preconditions.startURL`, outside the steps, so step `s1` keeps its own actions.

The model's prompt shows the site with what a path means on it (`Site: https://host/ (a goto with a path opens it on this site: "/login" opens https://host/login)`), and says when the page is still `about:blank`, so it doesn't have to guess where a relative `goto` goes.

### Preconditions: saved login state

- `saveState: <path>` — after the last step passes, the explorer saves Playwright's `storageState` (cookies + local storage) to that path.
- `useState: <path>` — the browser context starts from that saved state, so the test doesn't repeat the login.
- Missing state file → `explore` fails before starting, naming the test that produces it.
- State files contain live session tokens: they belong in `.gitignore`. The trace records only the path.
- Later, the compiler maps these to Playwright's setup-project pattern (`storageState` + a setup test).

### Setup requests

Tests that change data (delete a user, place an order) can't be replayed against the same data: the exploration already consumed it. `setup` lists HTTP requests that run **before exploring and again before the replay**, with the browser context's cookies (so they act as the logged-in user):

```yaml
setup:
  - { method: POST, url: /__reset }          # relative to baseURL; {{VAR}} allowed in url and body
  - { method: POST, url: /api/users, body: { name: "Bob" } }
```

A request answering HTTP ≥ 400 stops the run. The trace records them under `preconditions.setup`; the compiler will map them to a `beforeEach`. The fixture site has `POST /__reset` (restores data, keeps sessions so saved login states stay valid).

### Navigation restrictions

The pages of a test stay on its own sites, whoever picks the actions (a model that reads pages which may hold someone else's text, or a person), and in the replay too. So a value typed into a page, a secret variable included, only ever goes to a site the test names.

- **Allowed hosts**: the host of `baseURL`, plus those under `allowedDomains` (an exact host, or `*.example.com` for its subdomains). A whole page going anywhere else is stopped: a `goto`, a click on a link, a form sent elsewhere, a script that moves the page, a new tab. What a page loads for itself (images, scripts, fonts, background requests) may come from any host.
- **`blockHttp`** (on by default): every plain-http request is refused, pages and what they load alike. Requests to this computer (`localhost`, `127.x.x.x`, `[::1]`) are never blocked: they don't cross a network. A `baseURL` on plain http elsewhere is refused when the test is loaded, until the setting is turned off.
- A `goto` only opens `http` / `https` addresses: never a file of this computer.
- A stopped navigation is feedback for whoever chose the action ("localhost was not opened: this test may only go to …"); the action isn't recorded. The user gets a warning that says what to add if the test needs that host (a sign-in page on another address is the usual case).
- `setup` requests are held to the same rules when the test is loaded. The trace keeps both settings under `preconditions.navigation`, so a replay from the trace alone applies them.

Enforced on the browser context (`src/browser/guard.ts`), with request interception. Two costs and limits to know:

- Interception turns the browser's HTTP cache off, so a site with many pages loads its scripts and styles again on each one.
- A redirect answered by a server is followed inside the browser without a new check. The page is checked again where it lands and taken back (or blanked) before anything is read from it or typed into it, but that one request was sent: the list can't stop an allowed site from redirecting elsewhere.

### Settings

| Setting         | Values                     | Default | Meaning                                                                 |
|-----------------|----------------------------|---------|-------------------------------------------------------------------------|
| `onStepFailure` | `stop` \| `continue`       | `stop`  | After a failed step: end the run, or keep exploring the next steps     |
| `translate`     | `true` \| `false`          | `true`  | The steps may name things in another language or wording than the site; the model is told (under the current step) to match them to the page's own words and to check texts by ref or as the page shows them |

| `blockHttp`     | `true` \| `false`          | `true`  | Refuse every plain-http request, except to this computer (see "Navigation restrictions") |

Settings can also be overridden on the CLI (`--on-step-failure continue`). With `continue`, later steps run on whatever page the failed step left behind, so their results may be meaningless; the trace is marked `incomplete` either way.

## 3. Architecture

```
src/
  llm/
    backends/        openai-compatible.ts, scripted.ts      (transport only)
    strategies/      native-schema.ts, json-mode.ts, prompt-only.ts
    decide.ts        DecisionModel: request → validated decision (+ retries)
    log.ts           decision log (JSONL)
    probe.ts         checks what a given endpoint actually supports
  browser/
    snapshot.ts      ariaSnapshot → parse → redact / compact / trim → text for the model
    refs.ts          resolveRef(): snapshot ref → element (the one place that knows `aria-ref=`)
    locators.ts      element → verified stable locator
    perform.ts       executes an action on a locator
    settle.ts        waits for the page to become quiet; diffs before/after
  agent/
    explore.ts       the step loop
    prompt.ts        renders the prompt from snapshot + state
    actions.schema.ts  Zod: what the model may return
  trace/
    trace.schema.ts  Zod: the trace format
    replay.ts        runs a trace with no LLM (validation + benchmark)
  cli.ts             explore | replay | probe | bench
bench/
  site/              local fixture site with graded difficulty
  cases/             test files + golden expectations
  run.ts
```

**Engine vs. interface.** `agent/explore.ts` never prints. It emits typed events (`stepStarted`, `decision`, `actionPerformed`, `harnessRejected`, `stepFinished`, `runFinished`, …). The CLI is one subscriber that renders them to the terminal; the later UI is another. Nothing in the engine changes when the UI arrives.

**Stack:** Node 24, TypeScript, Playwright (library mode, Chromium, pinned to an exact version — currently 1.65.2), Zod v4 (validation, TS types and JSON Schema from one definition), Vitest for tests.

## 4. LLM layer: provider decoupling

Three layers; the agent only knows the top one.

```
Agent ──► DecisionModel.decide(request) ──► JsonStrategy ──► Backend
```

```ts
interface Backend {                      // transport only
  chat(messages: Msg[], opts: { jsonSchema?: object; jsonMode?: boolean }): Promise<RawReply>
}
interface DecisionModel {                // what the agent calls
  decide<T>(messages: Msg[], schema: ZodType<T>): Promise<Decided<T>>
}
```

**Backends**

- `openai-compatible`: `/v1/chat/completions`. Covers LM Studio, llama.cpp server, vLLM and hosted APIs.
- `ollama`: Ollama's native `/api/chat`, with `num_ctx` per request (`contextLength`, default 8192). **Not** Ollama's OpenAI-compatible endpoint: measured on 2026-12-02, it silently truncates every prompt to 2048 tokens and ignores per-request context settings; the catalog page (4.7k tokens) arrived cut in half with no error. The decision layer also warns when a server counts far fewer prompt tokens than were sent.
- `scripted`: replays a fixed list of decisions from a file. Tests the harness with no model at all, so failures in real runs belong to the model, not the harness.
- `anthropic`: Anthropic's Messages API (Claude) through the official SDK (`@anthropic-ai/sdk`). System messages go in the top-level `system` field; `native-schema` sends the schema as `output_config.format`, made strict by the SDK's helper (`json-mode` has no equivalent and sends nothing); no temperature, since current Claude models reject sampling parameters; reasoning on = `thinking: {type: "adaptive", display: "summarized"}`, off = `disabled` (models whose thinking can't be turned off refuse it: dropped once with a warning); prompt caching, on unless turned off (the provider's "Prompt caching" checkbox, `promptCaching: false` in the config): one cache breakpoint on the system prompt, since every request is that same system prompt plus a new page snapshot (a breakpoint on the last message would be written each time and never read); cached tokens count as prompt tokens; a safety refusal (`stop_reason: "refusal"`) fails the step without retries. The key comes from the provider's variable (`ANTHROPIC_API_KEY`), or, with none set, the SDK finds the profile `ant auth login` stored. Model lists and capabilities (vision, thinking, structured outputs, context) come from the Models API. Server-side refusal fallbacks are not used: the model is the user's choice.

**JSON strategies** (how valid JSON is obtained)

| Strategy        | Server does                          | Harness does                                  |
|-----------------|--------------------------------------|-----------------------------------------------|
| `native-schema` | enforces the JSON Schema             | validates anyway                              |
| `json-mode`     | guarantees syntactically valid JSON  | puts schema in prompt, validates              |
| `prompt-only`   | nothing                              | puts schema in prompt, extracts JSON, validates |

Every strategy validates with Zod. On failure, the Zod error is sent back to the model and the call retried (default max 2 retries). Support differs between servers and versions, so `probe` tests an endpoint and reports which strategy it really honors.

**Choosing a model (CLI)**

```
--provider <preset> --model <id> [--endpoint URL]   ad hoc, no config: ollama, lmstudio, llamacpp, vllm,
                                                     strata, openai, openrouter, anthropic,
                                                     openai-compatible (needs --endpoint)
--model <name>                                       an entry under models: in explorer.config.yaml
--model scripted:<file>                              the scripted fake
(nothing)                                            defaultModel from the config
```

Flags `--endpoint`, `--json`, `--api-key-env`, `--temperature`, `--max-tokens`, `--timeout-ms` override the config entry. API keys are only read from environment variables (or `.env`); the config and CLI name the variable, never the key.

**Model config**

```yaml
defaultModel: qwen-7b
models:
  qwen-7b:  { backend: ollama, model: qwen2.5:7b, contextLength: 8192, json: auto }
  my-vllm:  { backend: openai-compatible, endpoint: http://gpu-box:8000/v1, model: Qwen/Qwen2.5-14B-Instruct }
  gpt-mini: { backend: openai-compatible, provider: openai, model: gpt-4.1-mini, apiKeyEnv: OPENAI_API_KEY }
  claude:   { backend: anthropic, model: claude-opus-5-5, reasoning: on, maxTokens: 4096 }
  scripted: { backend: scripted, file: bench/cases/login.decisions.json }
```

Tunable per model: `json` (default `auto`), `temperature` (default 0, `null` = don't send), `maxTokens` (1024), `timeoutMs` (120 s), `maxRetries` (2), `requireReason` (§6), `extraBody` (server-specific request fields).

**`auto` strategy:** starts with `native-schema`; when the server answers 400/422 it steps down to `json-mode`, then `prompt-only`, warns once, and remembers the choice.

**Errors:** an unreachable server, bad credentials, an unknown model (404) or a timeout stop the run with a clear message (`ProviderError`). A reply that stays invalid after the retries fails the step (`ModelError`). Replies are parsed leniently: `<think>` blocks, code fences and chatter around the JSON object are tolerated.

**Decision log.** Every call appends one JSONL line: run id, step id, model, prompt variant, full messages, raw output, parsed decision, valid?, validation error, attempt number, latency, prompt/completion tokens. The benchmark and debugging both read this.

## 5. Page snapshot

The snapshot comes from **Playwright's own accessibility snapshot**: `page.ariaSnapshot({ mode: "ai", boxes: true })` (public API, checked in Playwright 1.65.2). Using Playwright's computation means the roles and names the model sees are exactly the ones `getByRole` will match later, and Playwright maintains it.

### What it gives us

A YAML tree of the accessibility tree, with a ref on each element:

```yaml
- main [ref=e1]:
  - heading "Sign in" [level=1] [ref=e2]
  - form "Sign in" [ref=e3]:
    - textbox "Email" [ref=e4]: alice@example.com
    - textbox "Password" [ref=e5]
    - button "Sign in" [ref=e6]
  - link "Forgot password?" [ref=e7]:
    - /url: /forgot
```

- Roles, accessible names, states (`[checked]`, `[disabled]`, `[expanded]`, `[selected]`, `[level=N]`), input values, link URLs.
- Ancestors come for free from the tree (form, dialog, row, list item, landmark), which the prompt and scoped locators both use.
- `boxes: true` adds each element's viewport position, used for trimming (below) and stripped before the model sees the snapshot.

### Refs

- Refs are strings produced by Playwright: `e6` on a first page load, frame-prefixed like `f2e28` after navigations. Treat them as opaque strings. Refs stay the same across snapshots of the same document.
- The harness resolves a ref with the `aria-ref=e6` selector. **This selector is not in Playwright's typed public API** (it is registered in the selector engines and used by Playwright's own MCP server). It sits behind one function, `resolveRef()`, and is covered by a test so a Playwright upgrade that breaks it fails loudly. Playwright is pinned to an exact version.
- Refs are only valid for the snapshot they came from.

### Post-processing before the model sees it

`snapshot.ts` parses the YAML into a tree, transforms it, and prints it back:

1. **Redact.** Any text equal to a variable's value becomes `{{VAR}}` (all variables, secret or not). Password fields never show a value. Applied to the whole tree, including headings and messages.
2. **Compact** (a benchmark knob). Drop `generic` wrappers without names, collapse single-child chains, drop `/url` lines.
3. **Trim to budget** — `maxSnapshotTokens` (estimated as chars/4). Priority:
   1. If a modal dialog is open, only its subtree (the background is inert anyway).
   2. Nodes inside the viewport (from boxes).
   3. Nodes in the same container as the last action.
   4. The rest, then `# … N more elements not shown`.
4. Strip boxes.

### Known limits of AI mode

- It can omit an element's name when it repeats its printed children (a heading containing a link). The full name for locators is read separately for the chosen element only (§8).
- It includes iframes. They stay out of scope for now. Ref prefixes don't tell main-frame and iframe refs apart, so the harness detects an `iframe` ancestor in the parsed tree and rejects such refs with a clear error.
- Table rows have no name in AI mode (their name would repeat their cells). Scoped locators use the row's first cell text instead (§8).
- **Input values are shown in plain text, passwords included.** Redaction (below) is therefore mandatory, not cosmetic.

## 6. Decisions: what the model may return

A discriminated union (Zod), one action per call:

```ts
// ref = a Playwright snapshot ref, e.g. "e6"
{ action: "goto",   url }                                   // relative URLs resolved against baseURL
{ action: "click",  ref }
{ action: "fill",   ref, value }                            // value may contain {{VAR}}
{ action: "select", ref, option }
{ action: "check",  ref, checked }
{ action: "press",  key, ref? }
{ action: "assert", kind: "visible"|"hidden"|"text"|"value"|"url", ref?, expected? }
{ action: "done" }
{ action: "fail",   reason }                                // the step can't be done on this page
```

Optional `reason` field (first in the schema, ≤ 1 sentence). With `requireReason: true` it becomes mandatory and the prompt asks the model to start by saying whether the step is already complete. Small models often pick better when they write a sentence first, at a token cost. It is a per-model knob, decided by benchmark. It is logged but not stored in the trace.

### Prompt

- A short, fixed system prompt (rules + the action list), identical across steps so local servers can reuse the prompt cache.
- The user message, in this order (small models weigh the end most): URL/title, the snapshot, **the whole list of test steps with the current one marked and later ones labelled "later, not now"**, variable names, last error, the current step, actions already done for it, and the question: does that complete the step? If yes `done`, else the one next action.
- **The page's own words, everywhere the model reads.** Small models misread anything that isn't the snapshot's vocabulary (seen with Qwen3.5-9B, 2026-12-15):
  - "Already done" names each element as the snapshot does (`click button "Theme Light"`, `check checkbox "Email notifications" = false`, `click button "Add to cart" in article "Blue Mug"` for a scoped locator), not as Playwright code: in code the model took them for "selectors which aren't refs" and did the step again. People (CLI, the recording overlay, the chat) still see the code.
  - The snapshot says `[focused]` for Playwright's `[active]` (read as "on": an unticked, focused checkbox got clicked again) and `[unchecked]` on a checkbox, radio or switch that isn't ticked.
- **Actions that would record the wrong thing** are turned into the right one or refused with how: a click that ticks or unticks a box is recorded as `check` with the state it left (a replayed click toggles whatever the box is then); a click on a native `<select>` is refused with `{"action":"select",…}` and the dropdown's options (it chooses nothing and would stay in the trace).
- **Assertions come only from step text.** The prompt says: use `assert` only when the step asks to check or verify something. Observed effects of actions are recorded (§9) but never become assertions on their own.
- Prompt variants are versioned files (`prompts/v1.md`, …) so they can be benchmarked like models.

### Screenshots (vision models)

Only for a profile whose model is known to have vision (from its server, a live test or set by hand), and only if its "Send screenshots" setting isn't off (`--screenshots` on the CLI). The page text stays the model's only way to act: refs come from the snapshot, the screenshot only helps it understand the page (icons without names, pictures, layout).

- **always**: every decision's user message carries a JPEG of the visible part of the page, with a line saying so and that it should act only on refs from the page text.
- **on request** ("When it asks"): the prompt says the model may reply `{"action":"screenshot"}` once. The AI decider answers that itself: it takes the shot, appends the model's reply and a user message with the picture, and asks again with the normal schema (no second request possible). It is never a decision of the test: `LookingDecisionSchema` is a decider-local schema, and the explorer only ever sees the final action. Two model calls, one decision: one decision-log line with both exchanges and all attempts.
- **The picture is kept apart from the text**: `ChatMessage.images` (base64 + the file name), so every text-only use of a message is unchanged. Each backend maps it: OpenAI-compatible → `content` as a list of parts with an `image_url` data URL; Ollama → `images: [base64]`; Anthropic → a base64 `image` block before the text. The system prompt and its cache breakpoint are unchanged.
- **Secrets are masked in the pixels**, since the Redactor can't touch them: before the shot, every frame (open shadow roots included) tags password fields with a value, fields whose value or placeholder holds a redacted string, and elements whose own text holds one; Playwright's `mask` paints them grey, and the tags are removed. Fails closed: if a frame can't be checked or the shot fails, the decision goes without one (one warning per run). Text drawn in a canvas or an image can't be found.
- **Saved and logged by name**: the shot is `shots/decision-<n>.jpg`; the decision log keeps `{mediaType, file}` without the data, and "What the model saw" shows it.
- **A server that refuses pictures** (a 400/422 about images on a request that had some): one warning, the same attempt again without them, and none sent for the rest of the run. Checked before the JSON-format step-down, whose test an "image format" error would also match.

## 7. The explorer loop

```
context = newContext(useState?)
for step in steps:
  history = []
  for i in 1..MAX_ACTIONS_PER_STEP (default 8):
    snap     = snapshot(page)
    decision = model.decide(prompt(step, snap, history, lastError), ActionSchema)
    if done: break
    if fail: mark step failed → onStepFailure
    check decision against the harness rules     → on violation: lastError = …, continue
    target   = resolve(snap, decision.ref)
    locator  = synthesizeLocator(target)        → none found: lastError = …, continue
    before   = observe(page)
    perform(locator, decision, variables)        → throws: lastError = …, continue
    settle(page)
    effect   = diff(before, observe(page))
    verify(decision, effect)                     → fails: lastError = …, continue
    trace.add(step, decision, locator, effect)
    history.push(summary)
  if loop exhausted without done: mark step failed → onStepFailure
if every step passed:
  replay(trace) in a fresh browser context → must pass
  if saveState: save storageState
```

**`onStepFailure`** (test setting, default `stop`): `stop` ends the run and writes the trace so far; `continue` moves on to the next step. A failed step keeps the actions it did manage, its failure reason (the model's `fail` reason, or the last harness error), and `status: "failed"`. Any failure marks the whole trace `incomplete`; an incomplete trace is not replayed and can't be compiled.

### Who decides: a model or a person

`model.decide` above is one implementation of a **decider** (`src/agent/decider.ts`): it gets the situation (step, snapshot, the actions done so far, the last error) and returns a `Decision` on a snapshot ref. Everything after it is shared: harness rules, ref → verified locator (§8), perform, settle, verify, trace, replay. So a recorded run and an explored run make the same trace and pass through the same checks.

- **`AiDecider`** (`src/agent/ai-decider.ts`) wraps a `DecisionModel`: prompt, call, parse, log.
- **`HumanDecider`** (`src/human/`) asks a person through a `CaptureChannel`. Before each turn it tags every snapshot ref on its element (a JS property holding ref, snapshot generation and role), so whatever the person points at maps back to a ref: the enclosing control (a span in a button → the button), a label → its control, otherwise the nearest tagged ancestor. Answers are checked like a model's (schema, ref exists); a rejected one comes back as "last error" on the next turn.
- **`OverlayChannel`** draws the capture UI in the page itself, in a closed shadow root that is only there during the person's turn (actions, locator checks and screenshots never see it). Hover highlights an element, a click picks it and opens a popup with actions for its role, the likely one first: a field → type text, a link → click / go to its address, a check box → check or uncheck, a select → choose an option, text → check the text. The bar shows the step and the actions recorded in it so far (each with a ✕ that takes it out of the test: the page keeps what it did, the step gets its turn back, and later actions still get ids of their own, as screenshots are named after them), and has buttons for "step done", "go to a URL", "press a key", "check the URL", "can't do this step", and Stop: once confirmed in the bar, it ends the run as the app's Stop does (the channel's `onStop` aborts the run's signal; the steps done so far are kept, the current one fails as "stopped by the user", the rest stay not-run). Ctrl+Enter with nothing picked finishes the step; on OK (or Ctrl+click) it records the action, then finishes the step: the step's next turn answers "done" by itself, unless the action failed, in which case the person sees why and decides again. Page clicks and keys are held back while it's the person's turn. The page must not notice the overlay either: dropdown lists (Kendo and most widget kits) close when focus leaves them or on a click elsewhere, which would close one as soon as the person picks its option. So the overlay's own events are stopped at the window before any page listener hears them, and its popup keeps the page's focus: OK only looks focused and gets the keys (Enter, Esc, ↑/↓, Tab, Space); only a text box takes the real focus, when there is something to type. Chrome's "emulate a focused page" (on in Playwright) doesn't cover this: it hides focus going to another window, not within the page.

A run picks its decider: in the UI, "Me, in the browser" in the model list (the browser is always shown); in the CLI, `--decider human`. The trace says `meta.decider: "human"`.

### The AI asks a person for help

**`AssistedDecider`** (`src/agent/assisted-decider.ts`) is the AI with a person to ask: it wraps an `AiDecider` and a `HumanDecider` (the same overlay as recording), and hands one decision to the person when the AI is lost:

- **gave up**: the model replied `fail`. The person does the step's next action, or confirms the failure with "Can't do this step…".
- **stuck**: too many attempts in a row didn't work (`maxFailuresInARow`). The explorer doesn't fail the step: it asks the decider (`asksForHelp`) for one more decision with `Situation.stuck` saying why, and resets the count.
- **asked**: the model replied `{"action":"help","question":"..."}`. Like `screenshot`, a reply only the decider offers and answers (`replySchema({help: true})`, and a line in the prompt, `HELP_NOTE`); never part of `Decision`. Offered at most 3 times a step, since small models may lean on it; after that the model can still give up or get stuck.

The overlay bar says why ("The AI gave up: …", the model's question, or what kept failing). The person does one action and the AI goes on from the page as it is, seeing that action in "Already done". They keep the turn while their action didn't work (they see the error) and when they asked for the step to be done after it (Ctrl+Enter). Their turns don't use up the AI's `maxActionsPerStep`. Model errors and the per-step action limit still fail the step as before.

What is recorded, so a run shows how much the model needed help: a `help-requested` event (step, decision, trigger, message) and `stats.helpRequests`; `decidedBy: "human"` on the person's actions in the trace (and `by: "human"` on their `action` / `rejected` events); `meta.assisted: true`. The decision log keeps one line per decision: a handed one is the AI's call (when it made one) with the person's decision, `decidedBy: "human"` and `help: {trigger, message, aiReply}`.

The person helps in the browser window, so it must be shown from the start (Playwright can't show a hidden browser later): "Ask me when stuck" next to "Show browser" in the UI, `--ask-human` in the CLI; both force a visible browser. Off for the benchmark and unattended runs, which fail as before.

### Harness rules (checked before acting)

- `ref` exists in the current snapshot and is not inside an iframe; `fill`/`select`/`check` need an input-like role, `assert` may target any node.
- Every `{{VAR}}` in a value is a declared variable.
- The action fits the element (`fill` on a textbox, `select` on a combobox/listbox, `check` on a checkbox/radio/switch).
- Loop detection: the same action on the same element twice in a row with no observed effect is rejected.

- `done` is refused while the previous action failed: otherwise a step could pass with its key action missing. The model must fix the action or reply `fail`.

Every rejection becomes `Last error:` in the next prompt, in plain words ("ref 12 does not exist", "unknown variable {{EMIAL}}; available: EMAIL, PASSWORD").

### Settle

After each action: wait for any navigation's `load` state, then until DOM mutations are quiet for 300 ms (max 5 s). Both configurable.

### Verify

| Action   | Check                                                                 |
|----------|------------------------------------------------------------------------|
| `fill`   | input value equals the substituted value                               |
| `select` / `check` | element state changed as requested                           |
| `click`  | records the observed effect (URL change, dialog opened/closed, elements appeared/disappeared). No effect is allowed but noted. |
| `assert` | runs immediately with Playwright's `expect`, must pass                 |
| `goto`   | final URL matches (after redirects, recorded as observed)              |

## 8. Locator synthesis

**Inputs for the chosen element** (read once per action, only for that element):

- Role and **full** accessible name: `page.locator('aria-ref=e6').ariaSnapshot({ depth: 0 })` in default mode, first line parsed (e.g. `- button "Sign in"`). Same computation `getByRole` uses, and default mode doesn't omit names.
- DOM facts via `evaluate`: tag, test id attribute, `id`, `type`, `placeholder`, associated `<label>` text, own text.
- Ancestors from the snapshot tree (named dialog, form, row, list item, landmark).

Candidates in priority order:

1. `getByTestId` (configurable attribute, default `data-testid`)
2. `getByRole(role, { name, exact: true })`
3. `getByLabel(text, { exact: true })`
4. `getByPlaceholder(text, { exact: true })`
5. `getByText(text, { exact: true })`
6. Scoped: a unique container locator + one of 1–5 inside it, e.g. `getByRole('row', { name: /Alice/ }).getByRole('button', { name: 'Delete' })`. Containers are the element's ancestors in the snapshot tree, nearest first: dialog, form, row, list item, landmark, region.
7. `nth()` on the best non-unique candidate — accepted but flagged `fragile: true`.

**A candidate is accepted only if** it matches exactly one element **and** that element is the chosen ref (`locator.evaluate((el, t) => el === t, handle)`). Unique-but-wrong is rejected.

The first accepted candidate becomes the locator; up to 3 other accepted ones are kept as `alternates` (useful later for healing).

Locators are stored as **data**, not code, so any compiler can render them:

```ts
type Locator =
  | { kind: "testid";      value: string }
  | { kind: "role";        role: string; name?: string; exact?: boolean }
  | { kind: "label";       text: string; exact?: boolean }
  | { kind: "placeholder"; text: string; exact?: boolean }
  | { kind: "text";        text: string; exact?: boolean }
  | { kind: "within";      container: Locator; inner: Locator }
  | { kind: "nth";         base: Locator; index: number }
```

**Assertions** put an unnamed role (`getByRole('status')`) ahead of the element's own text: locating an element by the very text being asserted would make the check say little. `assert text "Deleted Bob"` on a status element becomes `getByRole('status')` + `toContainText('Deleted Bob')`.

Because names come from Playwright's own snapshot, role locators should match on the first try in nearly all cases. The benchmark's "locator quality" metric tracks how often we fall back further down the list.

## 9. Trace format

```json
{
  "version": 1,
  "name": "Login",
  "status": "complete",
  "baseURL": "http://localhost:3000",
  "variables": { "EMAIL": { "secret": false }, "PASSWORD": { "secret": true } },
  "preconditions": { "useState": null, "startURL": "/login" },
  "saveState": ".auth/user.json",
  "meta": { "createdAt": "2026-12-02T14:00:00Z", "model": "qwen-7b", "promptVariant": "v1",
            "tool": "0.1.0", "playwright": "1.65.2" },
  "steps": [
    {
      "id": "s2",
      "text": "Log in with email {{EMAIL}} and password {{PASSWORD}}",
      "status": "passed",
      "actions": [
        {
          "id": "s2.a1",
          "type": "fill",
          "target": {
            "locator":    { "kind": "role", "role": "textbox", "name": "Email", "exact": true },
            "alternates": [{ "kind": "label", "text": "Email", "exact": true }],
            "fragile":    false,
            "fingerprint": {
              "tag": "input", "role": "textbox", "name": "Email",
              "attrs": { "id": "email", "type": "email", "autocomplete": "username" },
              "container": "form \"Sign in\"", "text": ""
            }
          },
          "value": "{{EMAIL}}",
          "observed": { "url": "http://localhost:3000/login" }
        },
        {
          "id": "s2.a3",
          "type": "click",
          "target": { "locator": { "kind": "role", "role": "button", "name": "Sign in", "exact": true }, "...": "..." },
          "observed": { "urlChanged": "http://localhost:3000/dashboard", "appeared": ["heading \"Welcome\""] },
          "suggestedAssertions": [{ "kind": "url", "expected": "/dashboard" }]
        }
      ]
    }
  ]
}
```

- `status`: `complete` or `incomplete` (any step failed). Each step has `passed` or `failed`, and failed steps carry a `failure` reason.
- `fingerprint` describes the element as it was (for healing later), including its ancestor path from the snapshot.
- `observed` is what actually happened; `suggestedAssertions` are derived from it for a human to review. They are **not** assertions: only `assert` actions, which come from step text, are.
- No real values anywhere — only `{{VAR}}`.

## 10. Replay

`replay` runs a trace with plain Playwright and no LLM: substitutes variables, resolves each stored locator, performs the action, runs explicit assertions. Used:

- At the end of every exploration, in a fresh browser context: a trace that doesn't replay is not a valid result.
- By the end-to-end benchmark.

It is also a reference implementation of the semantics the compiler must reproduce.

## 11. Benchmark

Built in Milestones 3–4. Two questions: *which model* and *which prompt* — measured, not judged from single runs.

### Fixture site (`bench/site/`)

Server-rendered pages, no dependencies (`server.ts` for the logged-in app, `pages.ts` for public benchmark pages):

| Case (`bench/suite/`) | Page | What makes it hard | Difficulty |
|---|---|---|---|
| `login` | `/login` | baseline labelled form; multi-action step | 1 |
| `profile` | `/profile` | logged in via `setup`; fill + save | 1 |
| `signup` | `/signup` | placeholders only; checkbox inside its label; 5 actions in one step | 2 |
| `account` | `/account` | modal confirm; a lookalike "Delete" button behind it | 2 |
| `reports` | `/reports` | content appears 1.5 s after the click | 2 |
| `users` | `/users` | identical "Delete" per table row → scoped locator | 2 |
| `preferences` | `/preferences` | native select, custom (div) dropdown, checkbox; six single-action steps | 3 |
| `catalog` | `/catalog` | 60 products with identical buttons; ~4.7k-token prompt | 3 |

Elements carry `data-bench-id`; goldens refer to them. They never appear in the aria snapshot and locator synthesis ignores them. `POST /__reset` restores data (sessions survive).

### Cases

A case is a normal test file plus a `bench:` section (ignored by `explore`). A nested list is a group whose actions may come in any order; groups come in order:

```yaml
bench:
  difficulty: 1
  tags: [form, labels, assertion]
  golden:
    s1: [{ type: goto, url: /login }]
    s2:
      - [ { type: fill, target: email-input, value: "{{EMAIL}}" },
          { type: fill, target: password-input, value: "{{PASSWORD}}" } ]
      - { type: click, target: sign-in-button }
    s3: [{ type: assert, kinds: [visible, text], target: welcome-heading, expected: Welcome }]
```

`target` may be a list of acceptable bench ids. Assertion texts match loosely (either contains the other, case-insensitive). Logged-in cases log in through `setup` (`POST /login` with a form body) instead of depending on another case's saved state, so every case runs on its own.

### Reference model

`ReferenceModel` answers every decision from the golden, resolving bench ids to snapshot refs on the live page. It must pass every case end to end (a test enforces this): that proves the cases, the goldens and the scoring agree before any LLM is measured.

### Two modes

- **End-to-end** (`bench --mode e2e`): a full exploration per case × model × prompt × run. The explorer's `beforeAction` hook records which `data-bench-id` each action targeted. A step is correct when the explorer passed it **and** its actions match the golden exactly (no missing, wrong or extra actions). A case passes when every step is correct and the replay passes.
- **Decisions** (`bench --mode decisions`): `bench record` runs the reference model and saves every decision point — the prompt's content as data (`PromptState`) plus every acceptable answer — to `bench/decisions/points.jsonl` (63 points; site origin normalised, no secrets). Scoring re-renders each point with the current system prompt variant, the current message layout (`buildMessages`) and `requireReason`, so those changes are measured without a browser in seconds. **Frozen at recording time** (re-run `bench record` after changing them, or they won't show offline): the rendered snapshot text (rendering, compacting, trimming), the "already done" history lines, the fixture pages. Doesn't measure error recovery; end-to-end does.

Decision outcomes: `correct`, `overshoot` (acted when the step was already complete), `premature-done`, `gave-up`, `wrong`, `invalid` (no valid JSON after retries).

### Metrics, per model × prompt variant (× requireReason)

- End-to-end: cases passed, steps correct, step failures by kind (extra / wrong / missing / explorer failed), first-try valid JSON, retries per decision, harness rejections per step, fragile locators, locator kinds, median seconds per decision, prompt tokens per decision, total time.
- Decisions: overall accuracy, *next action right* (points expecting an action), *stops correctly* (points expecting `done`), counts per outcome, first-try valid JSON, latency, prompt tokens. Plus a per-case matrix.
- `--runs N` repeats everything (temperature 0 is not guaranteed deterministic across servers).

Output: `bench/results/<timestamp>-<mode>/results.json` (every run / point) and `report.md` (summary, per-case matrix, every failure with its reason).

### Baseline (2026-12-02, prompt v1, Ollama native API, 8192 context)

Harness and prompt unchanged from Milestone 2; one run per case at temperature 0.

| Model | Decisions correct | Next action right | Stops correctly | E2E cases passed | E2E steps correct | Failing steps: extra / wrong / missing / other |
|---|---|---|---|---|---|---|
| qwen2.5:7b | 70% | 92% | 41% | 0/8 | 41% | 6 / 2 / 1 / 0 |
| mistral (7B) | 62% | 86% | 30% | 0/8 | 26% | 7 / 2 / 0 / 1 |
| qwen (4B, older) | 14% | 19% | 7% | – | – | – |

(Steps after a failed one don't run, so they aren't in the breakdown.)

The bottleneck is knowing when a step is finished: models pick the right next action most of the time but keep acting after the step is complete (re-asserting, signing out after logging in, re-clicking "Generate"). That's the first thing to improve, measured by "stops correctly".

## 12. CLI

The CLI is the first interface. It is a batch tool, not a chat: write a test file, run `explore`, get a trace file. A UI comes later on top of the same engine (§13).

### Typical session

```powershell
npx explorer explore tests/login.yaml --model qwen-7b --headed
```

```
Login — model qwen-7b
 s1  Go to /login
     ✓ goto /login                                  → http://localhost:3000/login
 s2  Log in with email {{EMAIL}} and password {{PASSWORD}}
     ✓ fill  getByRole('textbox', { name: 'Email' })     = {{EMAIL}}
     ✓ fill  getByRole('textbox', { name: 'Password' })  = {{PASSWORD}}
     ✓ click getByRole('button', { name: 'Sign in' })    → /dashboard
 s3  Verify the heading "Welcome" is visible
     ✓ assert visible getByRole('heading', { name: 'Welcome' })
 Replay in fresh browser … ✓
 Wrote tests/login.trace.json   (5 actions, 0 fragile locators, 6 LLM calls, 14.2 s)
```

Outputs: `tests/<name>.trace.json` (the result) and `runs/<id>/decisions.jsonl` (every prompt and answer). Variable values come from the environment or a `.env` file. On failure, the terminal shows the step, the reason, and the trace is written as `incomplete`; the user rewords the step and runs again.

### Commands

```
explore <test.yaml> --model qwen-7b [--headed] [--out trace.json] [--on-step-failure stop|continue]
explore <test.yaml> --decider human               # you pick each action in the browser window
explore <test.yaml> <model> --ask-human           # the model hands you a turn in the browser when it's stuck
replay  <trace.json> [--headed]
probe   --model qwen-7b                          # which JSON strategy works on this endpoint
bench   [--mode e2e|decisions] --models qwen-7b,reference | --provider ollama --model qwen2.5:7b,mistral
        [--cases login,users] [--runs N] [--prompts v1,v2] [--require-reason true|false] [--out DIR]
bench record                                     # re-record decision points with the reference model
```

## 13. Milestones

1. ✅ **Skeleton with no LLM** (done 2026-12-02: 19 tests; login, profile and users cases explore and replay; no secret reaches the trace, log or events). Trace + action schemas, test-file loader, `scripted` backend, snapshot (ariaSnapshot + redact/compact/trim), `resolveRef`, locator synthesis, perform/settle/verify, explore loop, `onStepFailure`, `saveState`/`useState`, replay, fixture `login` + `profile` pages. *Done when* `explore` on the login case with the scripted model writes a trace that `replay` passes, and the profile case runs from the saved state.
2. 🔶 **Real models** (in progress, 2026-12-02). Done: `openai-compatible` backend with provider presets, the JSON strategies plus `auto`, `probe`, CLI model selection, tests against a fake server. First real run: `qwen2.5:7b` on Ollama passes `probe`, but on the login case it doesn't stop at step boundaries reliably: it either runs ahead into later steps or ends a step too late. This is the first prompt-tuning target for the benchmark. Original scope: `openai-compatible` backend, the three JSON strategies, `probe`, decision log. *Done when* one local model completes the login case.
3. ✅ **End-to-end benchmark** (done 2026-12-02): 8 graded cases, goldens, reference model at 100%, `bench --mode e2e`, report.
4. ✅ **Decision bench** (done 2026-12-02): `bench record`, 63 decision points, `bench --mode decisions`.
5. Later: compiler to Playwright, healing.
6. ✅ **Web UI** (done 2026-12-02, §16): test list, step editor, variables, chat with live actions, model switching, run history, provider settings. Next for it: replies in the chat (a hint for a failed step, then re-run only that step), export to `.spec.ts` once the compiler exists, live browser view.
7. Later: **plan, then act** — one call splits each step into small actions from its text, one call per action picks the element; the step ends when the list does, so the model no longer has to judge "is this step done?" (its weakest skill per §11). Measured with the benchmark before adopting.

## 14. Decisions log

| Topic                 | Decision                                                                 | Section |
|-----------------------|--------------------------------------------------------------------------|---------|
| Test file format      | YAML                                                                     | §2      |
| Preconditions / auth  | Supported via `saveState` / `useState` (Playwright `storageState`)       | §2      |
| Assertions            | Only from step text; observed effects are suggestions only              | §6, §9  |
| Step failure          | Test setting `onStepFailure`, default `stop`; CLI override               | §2, §7  |
| Snapshot and names    | Playwright `ariaSnapshot({ mode: "ai" })`; full names via default-mode snapshot of the chosen element | §5, §8 |
| Healing, compiler     | Out of scope for now                                                     | §1      |
| Interface             | CLI first; then a local web app (`explorer ui`), not Electron: no runtime to ship, plain HTTP into the engine, testable as a web page | §12, §16 |
| Where pages may go    | The site's own host plus `allowedDomains`, and no plain http (`blockHttp`, on by default); enforced on the browser context for the AI, a person and the replay | §2 |
| Data-changing tests   | `setup` HTTP requests before exploring and before the replay (added during M1) | §2 |
| Ollama                | Native `/api/chat` with `num_ctx`, not its OpenAI-compatible endpoint (truncates to 2048 tokens) | §4 |
| Benchmark scoring     | By targeted element (`data-bench-id`), exact action match per step; reference model must score 100% | §11 |
| Human capture         | A decider behind the same seam as the model; picks in the live browser through an in-page overlay, chosen per run | §7 |
| AI asks for help      | `AssistedDecider`: one decision goes to the person in the browser when the model gives up, fails `maxFailuresInARow` times in a row, or replies `help`; one action, then the AI goes on; opt-in per run (forces a visible browser) | §7 |

## 15. Open questions

- **`aria-ref=` selector** is not in Playwright's typed API. If a future version drops it, fallback: resolve refs through `boxes` + `elementFromPoint`, or match the snapshot node to the DOM by role+name+position. Decide only if needed.
- **Saved state expiry:** sessions in a saved state file expire. Should `explore` detect a stale state (e.g. redirected to login on the first `goto`) and say so, or is a failing first step clear enough?

## 16. Web UI

`explorer ui` (or `npm run ui`) starts a small HTTP server in the engine's own process and opens the browser. Same repo, separate folders: the engine in `src/` stays a library; `src/server/` is a thin HTTP layer; the React frontend is `web/`, bundled by esbuild when the server starts.

```
browser (React)  ──HTTP + SSE──►  src/server/  ──function calls──►  explore() / createModel() / …
```

**Screens.** Sidebar (tests, new test, settings) · editor (name, site URL, steps, variables, on-failure setting) · chat (run history, live messages, model picker, Run/Stop).

**Chat messages** come straight from explorer events: `run-started`, `step-started`, `deciding` (typing indicator), `action` (plain-language description from the recorded action, Playwright locator, the model's reason, observed effect, screenshot, link to the exact prompt), `rejected` (what the model tried and why it was refused), `step-finished`, replay, and a closing summary with every action per step ("Copy as text"). Engine additions for this: `runId`, `signal` (stop), `screenshotDir`, `deciding` events, reasons and the trace action on events.

**Storage.**

| What | Where |
|---|---|
| Tests | `tests/*.yaml` (the normal test format; fields the UI doesn't edit are kept) |
| Variable values | `tests/.env` (copied from `.env.example` on first start) |
| Runs | `tests/.runs/<test>/<run>/`: `meta.json`, `events.jsonl` (the chat), `trace.json`, `decisions.jsonl`, `shots/*.jpg` |
| UI settings | `.explorer/ui.json` |
| API keys | `.explorer/secrets.env`, loaded into the process environment; the browser only learns `hasKey` |

**API.** `GET /api/state`, `GET /api/models` (asks every enabled provider: Ollama `/api/tags`, others `/models`), `POST /api/providers/check`, `PUT /api/settings`, `GET|POST /api/tests`, `GET|PUT|DELETE /api/tests/:id`, `GET|POST /api/tests/:id/runs`, `POST …/runs/:run/stop`, `GET …/runs/:run/events` (Server-Sent Events: past events, then live), `…/trace`, `…/shots/:file`, `…/decisions/:n`. One run at a time (409 otherwise).

**Security.** Listens on `127.0.0.1` only. Requests whose `Host` isn't `127.0.0.1:<port>`/`localhost:<port>` are refused (DNS rebinding). Every `/api` call needs a random per-session token that is embedded in the page (header, or `?token=` for SSE and images); other sites can't read the page, so they can't get it. Writes must be `application/json`. Ids are validated against path tricks. Screenshots stay on this computer; note that they show the page as rendered, so a secret typed into a field that doesn't mask it would be visible in them. Those sent to a vision model are different: secrets are masked on them first (§6, Screenshots).

**Models from an API link.** `POST /api/providers/connect {url, name?, apiKey?}` takes a pasted link (`localhost:1234`, `…/v1`, `…/v1/chat/completions`, LM Studio's `…/api/v0/…`, or `…/v1/models/<id>` which also preselects that model), normalises it to the OpenAI-compatible base (`src/llm/endpoint.ts`), falls back to `<origin>/v1` if the exact path doesn't answer, checks `/models`, and saves it as a provider (reusing one with the same endpoint). For LM Studio, its `/api/v0/models` adds which models are loaded (listed first) and hides embedding models. Endpoints typed in the settings are normalised the same way. The `auto` JSON strategy now steps down only when the server's 400 is about the format option, not e.g. a prompt longer than LM Studio's loaded context.

First full pass by a local model (2026-12-02): LM Studio `qwen/qwen3.5-9b` passed the Login example end to end (3/3 steps, no retries, replay passed, 40 s), where the 7B Ollama models overshoot step boundaries. Not yet measured on the benchmark.

**Import from Squash TM** (`src/squash/`). Read-only client for Squash TM's REST API (`<squash>/api/rest/latest`): `GET /test-cases/{id}` (and the test cases called from it), `GET /datasets/{id}`, `GET /projects?size=1` to check the connection. Bearer token or Basic auth; redirects aren't followed (Squash answers a refused login with a redirect to its login page) and a non-JSON answer means a wrong address. A pasted address is cut down to the context path (`…/squash`), and `/squash` is tried when the bare host doesn't answer. Rich text is flattened to one line per step. The readers accept the known field variants (`expected_result`/`expectedResult`, HAL `_embedded` lists, dataset value shapes) and name the fields found when nothing matches, because the JSON shapes couldn't be checked against a real server or published examples. API: `PUT /api/squash` (check, then save the connection), `POST /api/squash/preview {refs}` (nothing saved), `POST /api/squash/import {items:[{testCaseId, datasetId?}], baseURL}`. Imported tests carry `squash: {url, testCaseId, datasetId?}`; saving in the UI keeps it, duplicating drops it, and re-importing updates the linked test (refused if several tests claim the same test case). Next: send run results back to Squash TM as executions.

**Model choice.** Each run names a provider and a model id; the server builds the model with the provider's endpoint, Ollama context size or API key variable, and the shared behaviour settings (JSON strategy, temperature, max tokens, max actions per step, reason). The last choice is remembered.

