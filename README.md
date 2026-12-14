# Test Explorer

Turns plain-text test steps into a verified JSON action trace by exploring a live site once with an LLM and a real browser. See [DESIGN.md](DESIGN.md).

Status: **Milestones 1, 3, 4 and the web UI done; Milestone 2 in progress.** The full loop works, real models plug in (Ollama, LM Studio, llama.cpp, vLLM, Strata, hosted APIs), and a benchmark measures them. No local model passes a whole benchmark case yet: they pick the right next action most of the time but don't stop when a step is done. See the baseline in [DESIGN.md §11](DESIGN.md).

## Setup

```powershell
npm install
```

## Web UI (start here)

```powershell
npm run ui
```

This opens the Testing Assistant in your browser (`http://127.0.0.1:7357`), with the local fixture site on port 3000 for the example tests in `tests/`.

1. **New test** in the sidebar: write the steps in plain words, one per line. Use `{{NAME}}` for values; their values go in the Variables table (secret ones are masked) and are stored in `tests/.env`.
2. Pick a model at the bottom of the chat and press **Run**.
3. The assistant posts each step, every action it found (in plain words, with the Playwright locator, its reason, the effect and a screenshot), the attempts that didn't work and why, and finally the list of actions per step. **What the model saw** shows the exact prompt and answer for any decision.
4. Switch models and run again; every run stays in the run history at the top of the chat.
5. At the end of a run, **Download replay JSON** (under the list of actions) saves what was done as `<test>.replay.json`: the steps, the actions and their locators, with `{{NAME}}` in place of the values. Replay it with no model: `npm run explorer -- replay <file> --env tests/.env` (add `--headed` to watch). A run that didn't pass every step gives the steps that passed and the actions that worked in the one that didn't; its replay says so and doesn't save a login state.

**A model from an API link** (LM Studio or any OpenAI-compatible server, on this computer or another): in the chat's model list choose **+ Add an API link (LM Studio…)** and paste the address in any form (`localhost:1234`, `http://192.168.1.20:1234/v1`, a full `…/v1/chat/completions` link). It is tidied up, checked and saved as a provider; a model profile is made for the model you pick from it, in Settings → Model profiles. In LM Studio, start the server from the Developer tab or with `lms server start`.

**Import from Squash TM** (sidebar): connect once with Squash TM's address (any page of it, e.g. `https://squash.example.com/squash`) and an API token (or user name and password), then paste test case ids or links copied from Squash's address bar and press **Read from Squash TM**. Each test case's steps are shown before anything is saved:

- an action becomes a step; its expected result becomes a `Check: …` step (can be turned off);
- called test cases are inlined; keyword (BDD) and Gherkin test cases give their `Given/When/Then` lines; exploratory ones can't be imported;
- parameters `${name}` become variables `{{name}}`; pick a dataset to fill their values. Values in `tests/.env` are shared by all tests, so an existing different value is kept and reported, never overwritten;
- the prerequisite is shown, or added as the first step if you ask.

Squash TM doesn't know your site's address: give the site URL once. The test file records the Squash test case (`squash:`), so importing the same test case again updates that test's name, steps and variables and keeps its site URL. The token or password is stored in `.explorer/secrets.env`. A company HTTPS certificate needs `NODE_EXTRA_CA_CERTS=<ca.pem>` when starting the tool. So far the import has only been tested against a fake server built from the documented API; field names may differ between Squash TM versions, and an unknown shape is reported with the fields that were found.

**Settings** (sidebar) opens on **Appearance** (light, dark or the system's theme). **Model profiles** holds the profiles the run pickers offer (a model from a provider plus its own settings): **Add model profile** lists the models of your enabled providers; pick one and its server is asked what it can do (vision, reasoning, tools, JSON schema, context length). A new profile is also tested straight away with one real request (does it reason, does the server accept a JSON schema); if the model isn't loaded, you're asked first, since the test loads it. Test results are cached per model in `.explorer/capabilities.json`, so a model is loaded for this once; the ⟳ next to Capabilities checks again. Only what the server reports, or what that test sees, is shown: nothing is guessed from the model's name, and what can't be verified doesn't appear (nor do the settings that depend on it, such as reasoning). A capability the explorer needs and the model lacks (JSON schema) shows in red with "!". Each profile has its own settings (reasoning default/on/off, token limits, temperature, JSON output, asking for a reason; Ollama's context size); blank ones use **Model behavior**'s defaults. Settings follow from what a model can do where possible: a reasoning model starts with reasoning on, a vision model with screenshots always. **Send screenshots** (vision models only): *Always* sends a screenshot of the visible part of the page with every decision; *When it asks* lets the model ask for one when the page text isn't enough. Fields and text showing a variable's value or a password are greyed out on it first, and **What the model saw** shows the picture it got. **Duplicate** makes a second profile of the same model to compare settings. Runs are named after their profile and keep the settings they used. **AI providers**: turn providers on (Ollama, LM Studio, llama.cpp, vLLM, Strata, OpenAI, OpenRouter, Anthropic, or any OpenAI-compatible server), set endpoints and API keys, and press **Test** to see which models a server offers. Settings live in `.explorer/ui.json` (settings from before profiles get one profile for the last model run), API keys in `.explorer/secrets.env` (never sent back to the browser).

Options: `npm run explorer -- ui --workspace <dir> --port <n> --no-open` (`--fixture` starts the fixture site). The server only listens on `127.0.0.1` and every API call needs a per-session token embedded in the page.

The browser is set in `explorer.config.yaml` (`channel: chrome` uses the installed Chrome). To use Playwright's bundled Chromium instead, run `npx playwright install chromium` and remove that line. `channel: firefox` or `channel: webkit` uses Playwright's Firefox or WebKit. Playwright's browsers (Chromium, Firefox, WebKit) are downloaded automatically the first time they're needed. In the web UI, Settings → Browser lists what Playwright can drive on this computer and downloads a Playwright browser, with progress, as soon as you choose it.

## Choosing the model

Every `explore` and `probe` takes a model in one of these forms:

| Form | Example |
|------|---------|
| A provider preset, no config needed | `--provider ollama --model qwen2.5:7b` |
| Any OpenAI-compatible server | `--provider openai-compatible --endpoint http://gpu-box:8000/v1 --model my-model` |
| Claude, through Anthropic's API | `--provider anthropic --model claude-opus-5-5` |
| A named model from `explorer.config.yaml` | `--model qwen-7b` |
| The scripted fake (no LLM) | `--model scripted:bench/cases/login.decisions.json` |
| Nothing | uses `defaultModel` from the config |

Presets (default endpoint): `ollama` (localhost:11434, native API), `lmstudio` (localhost:1234), `llamacpp` (localhost:8080), `vllm` (localhost:8000), `strata` (127.0.0.1:8080; [Strata](https://github.com/Niko1221/Strata) needs a key only if you turned one on: `--api-key-env STRATA_API_KEY`), `openai`, `openrouter` (key from `OPENAI_API_KEY` / `OPENROUTER_API_KEY`), `anthropic` (Claude through Anthropic's own API; key from `ANTHROPIC_API_KEY`, or none after `ant auth login`; the system prompt is cached between requests unless you untick **Prompt caching** on the provider, or set `promptCaching: false` in the config).

`ollama` talks to Ollama's native API on purpose: Ollama's OpenAI-compatible endpoint silently cuts prompts to 2048 tokens, which is less than many page snapshots. Set the context with `--context-length` (default 8192).

Options that override the config: `--endpoint`, `--json auto|native-schema|json-mode|prompt-only`, `--api-key-env VAR`, `--temperature N|none`, `--max-tokens N`, `--timeout-ms N`, `--context-length N` (Ollama), `--reasoning on|off` (reasoning models; leave it out for the model's default). API keys are only ever read from environment variables (or a `.env` file), never from the command line or the config.

Check what a server supports before exploring:

```powershell
npm run explorer -- probe --provider ollama --model qwen2.5:7b
```

## Try it on the fixture site

```powershell
npm run site
```

In a second terminal:

```powershell
npm run explorer -- explore bench/cases/login.yaml --model scripted:bench/cases/login.decisions.json
npm run explorer -- explore bench/cases/profile.yaml --model scripted:bench/cases/profile.decisions.json
npm run explorer -- explore bench/cases/users.yaml --model scripted:bench/cases/users.decisions.json
npm run explorer -- replay bench/cases/users.trace.json
npm run explorer -- explore bench/cases/login.yaml --provider ollama --model qwen2.5:7b --out runs/login.qwen.trace.json
```

Add `--headed` to watch the browser. `login` saves the session to `.auth/alice.json`; `profile` and `users` start from it.

Outputs: the trace (`bench/cases/<name>.trace.json` by default) and `runs/<run-id>/decisions.jsonl` (every prompt and answer, secrets redacted). The `*.trace.json` files in `bench/cases` are sample outputs, not goldens.

## Benchmark

Eight graded cases in `bench/suite/` (forms, placeholder-only inputs, native and custom dropdowns, a modal, slow content, table rows, a large catalog), each with golden actions. The benchmark starts its own fixture site.

```powershell
npm run explorer -- bench --mode decisions --provider ollama --model qwen2.5:7b,mistral:latest
```

```powershell
npm run explorer -- bench --mode e2e --provider ollama --model qwen2.5:7b,mistral:latest
```

- `decisions` (seconds): re-asks 63 recorded decision points offline. Use it to compare models and prompt changes quickly; key columns: *next action right* and *stops correctly*. It picks up changes to the system prompt (`prompts/*.md`), the message layout (`buildMessages`) and `--require-reason`. The snapshot text and the "already done" lines are frozen when recorded: after changing how snapshots or history lines are rendered, run `bench record` first.
- `e2e` (minutes): full explorations, scored step by step against the goldens, plus the replay.
- Options: `--models name1,name2` (config names, or `reference`), `--cases login,users`, `--runs N`, `--prompts v1,v2` (files in `prompts/`), `--require-reason true|false`.
- `--models reference` runs the golden-driven reference model; it must pass every case (the tests check this).
- After changing the fixture pages or the snapshot code: `npm run explorer -- bench record` re-records the decision points.

Each run writes `bench/results/<timestamp>-<mode>/report.md` (summary, per-case matrix, every failure with its reason) and `results.json`.

`bench/suite/` is the benchmark; `bench/cases/` holds the small CLI examples (login → profile/users with a saved login state).

## Tests

```powershell
npm test
npm run typecheck
```

The tests start their own fixture site and fake model servers; no real LLM is needed. They include the reference model passing every benchmark case.
