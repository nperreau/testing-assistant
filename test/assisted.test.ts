/**
 * The AI asking a person for help: a scripted model that gives up, keeps failing or asks, and a
 * scripted person who then does the next action, against the local fixture site.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startSite, type RunningSite } from "../bench/site/server.ts";
import { replySchema, type Decision } from "../src/agent/actions.schema.ts";
import { AiDecider } from "../src/agent/ai-decider.ts";
import { AssistedDecider } from "../src/agent/assisted-decider.ts";
import { explore, type ExploreEvent } from "../src/agent/explore.ts";
import { buildMessages, HELP_NOTE } from "../src/agent/prompt.ts";
import { loadConfig } from "../src/config.ts";
import { HumanDecider, type CaptureChannel, type CaptureTools, type HumanTurn } from "../src/human/decider.ts";
import { refAtPoint } from "../src/human/tags.ts";
import { ScriptedModel } from "../src/llm/backends/scripted.ts";
import type { DecisionLogEntry } from "../src/llm/log.ts";
import type { DecisionModel, DecisionRequest } from "../src/llm/types.ts";
import { loadTest } from "../src/testfile.ts";
import { TraceSchema } from "../src/trace/trace.schema.ts";

const CASES = join(import.meta.dirname, "..", "bench", "cases");
const channel = loadConfig().browser.channel;

let site: RunningSite;
let tmp: string;
beforeAll(async () => {
  site = await startSite();
  tmp = mkdtempSync(join(tmpdir(), "explorer-assisted-"));
});
afterAll(async () => site?.close());

type Move = (turn: HumanTurn, tools: CaptureTools) => Promise<Decision> | Decision;

/** A person following a plan per step; `turns` keeps every turn they were shown. */
class ScriptedPerson implements CaptureChannel {
  readonly turns: HumanTurn[] = [];
  private readonly cursor = new Map<string, number>();
  constructor(private readonly plan: Record<string, Move[]>) {}

  async ask(turn: HumanTurn, tools: CaptureTools): Promise<Decision> {
    this.turns.push(turn);
    const i = this.cursor.get(turn.stepId) ?? 0;
    this.cursor.set(turn.stepId, i + 1);
    const move = this.plan[turn.stepId]?.[i];
    if (!move) throw new Error(`no move ${i} planned for ${turn.stepId}; shown: ${JSON.stringify(turn)}`);
    return move(turn, tools);
  }
}

/** Points at the element (by position, as a person does) and takes the action offered first, with `edit` applied. */
const take =
  (loc: (page: Page) => Locator, edit: Partial<Record<string, unknown>> = {}): Move =>
  async (_t, tools) => {
    const b = await loc(tools.page).boundingBox();
    if (!b) throw new Error("element has no box");
    const ref = await refAtPoint(tools.page, b.x + b.width / 2, b.y + b.height / 2);
    const c = ref && tools.choices(ref);
    if (!c) throw new Error("nothing to pick there");
    return { ...c.choices[0]!.decision, ...edit } as Decision;
  };

/** The scripted model, keeping the prompts it was sent. */
class Spy implements DecisionModel {
  readonly prompts: string[] = [];
  readonly id: string;
  constructor(private readonly inner: ScriptedModel) {
    this.id = inner.id;
  }
  decide(req: DecisionRequest) {
    this.prompts.push(req.messages.at(-1)!.content);
    return this.inner.decide(req);
  }
}

const EMAIL = (p: Page) => p.getByLabel("Email");
const SIGN_IN = (p: Page) => p.getByRole("button", { name: "Sign in" });
const fill = (name: string, value: string) => ({ action: "fill", target: { role: "textbox", name }, value });
const click = (name: string) => ({ action: "click", target: { role: "button", name } });

async function run(s2: object[], person: ScriptedPerson, extra: { maxFailuresInARow?: number; maxActionsPerStep?: number } = {}) {
  const decisions = join(tmp, `d-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(decisions, JSON.stringify({ steps: { s1: [{ action: "goto", url: "/login" }, { action: "done" }], s2, s3: [{ action: "done" }] } }));
  const model = new Spy(new ScriptedModel(decisions));
  const events: ExploreEvent[] = [];
  const r = await explore({
    test: loadTest(join(CASES, "login.yaml"), { baseURL: site.url, saveStatePath: join(tmp, "state.json") }),
    decider: new AssistedDecider(new AiDecider(model), new HumanDecider(person)),
    channel,
    runsDir: join(tmp, "runs"),
    assertTimeout: 500,
    ...extra,
    onEvent: (e) => events.push(e),
  });
  TraceSchema.parse(r.trace);
  const log = readFileSync(r.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as DecisionLogEntry);
  return { ...r, events, model, log };
}

describe("the reply schema", () => {
  test('"help" is a reply only when a person can be asked', () => {
    const ask = { action: "help", question: "Which button saves?" };
    expect(replySchema({ reasoned: false }).safeParse(ask).success).toBe(false);
    expect(replySchema({ reasoned: false, help: true }).safeParse(ask).success).toBe(true);
    expect(replySchema({ reasoned: true, help: true, screenshot: true }).safeParse({ action: "screenshot", reason: "icons" }).success).toBe(true);
    // Small models may leave the question out: still a request for help.
    expect(replySchema({ reasoned: false, help: true }).safeParse({ action: "help" }).success).toBe(true);
  });

  test("the prompt offers it only then", () => {
    const state = { url: "http://x/", title: "", stepText: "Save", variables: [], done: [], snapshot: "- button [ref=e1]" };
    expect(buildMessages({ system: "", ...state })[1]!.content).not.toContain('"help"');
    expect(buildMessages({ system: "", ...state, help: true })[1]!.content).toContain(HELP_NOTE);
  });
});

describe("explorer with an AI that asks for help", () => {
  test("the AI gives up: the person does the next action (again after a failed one), then the AI goes on", async () => {
    const person = new ScriptedPerson({
      s2: [() => ({ action: "assert", kind: "url", expected: "/nowhere" }), take(SIGN_IN)],
    });
    const r = await run(
      [fill("Email", "{{EMAIL}}"), fill("Password", "{{PASSWORD}}"), { action: "fail", reason: "no sign-in button here" }, { action: "done" }],
      person,
    );
    expect(r.trace.status).toBe("complete");
    expect(r.trace.replay).toEqual({ passed: true });
    expect(r.trace.meta).toMatchObject({ decider: "ai", assisted: true });
    expect(r.stats.helpRequests).toBe(1);

    // The person's action is marked as theirs; the AI's aren't.
    const s2 = r.trace.steps[1]!.actions;
    expect(s2.map((a) => [a.type, a.decidedBy])).toEqual([["fill", undefined], ["fill", undefined], ["click", "human"]]);

    // They were told why, and kept the turn after their first action failed.
    expect(person.turns[0]!.help).toEqual({ trigger: "gave-up", message: "no sign-in button here" });
    expect(person.turns[1]!.lastError).toBeTruthy();
    expect(person.turns[1]!.help?.trigger).toBe("gave-up");
    expect(r.events.filter((e) => e.type === "help-requested")).toMatchObject([{ stepId: "s2", trigger: "gave-up", message: "no sign-in button here" }]);
    expect(r.events.find((e) => e.type === "action" && e.trace.type === "click")).toMatchObject({ by: "human" });
    expect(r.events.find((e) => e.type === "rejected")).toMatchObject({ by: "human" });

    // Still one decision-log line per decision; the handed one has the AI's call and the person's pick.
    expect(r.log).toHaveLength(r.stats.decisions);
    const handed = r.log.find((l) => l.help);
    expect(handed).toMatchObject({ decidedBy: "human", help: { trigger: "gave-up", aiReply: { action: "fail" } }, decision: { action: "assert" } });
    expect(handed!.messages.length).toBeGreaterThan(0);
  });

  test("the AI asks: the person is shown its question; the prompt offered it", async () => {
    const person = new ScriptedPerson({ s2: [take(EMAIL, { value: "{{EMAIL}}" })] });
    const r = await run(
      [{ action: "help", question: "Which field takes the email?" }, fill("Password", "{{PASSWORD}}"), click("Sign in"), { action: "done" }],
      person,
    );
    expect(r.trace.status).toBe("complete");
    expect(person.turns).toHaveLength(1);
    expect(person.turns[0]!.help).toEqual({ trigger: "asked", message: "Which field takes the email?" });
    expect(r.trace.steps[1]!.actions[0]).toMatchObject({ type: "fill", value: "{{EMAIL}}", decidedBy: "human" });
    expect(r.model.prompts.every((p) => p.includes(HELP_NOTE))).toBe(true);
  });

  test("the AI keeps failing: instead of failing the step, the person gets the next decision", async () => {
    const person = new ScriptedPerson({ s2: [take(EMAIL, { value: "{{EMAIL}}" })] });
    const r = await run(
      [click("Nope"), click("Nope either"), fill("Password", "{{PASSWORD}}"), click("Sign in"), { action: "done" }],
      person,
      { maxFailuresInARow: 2 },
    );
    expect(r.trace.status).toBe("complete");
    expect(person.turns[0]!.help).toMatchObject({ trigger: "stuck" });
    expect(person.turns[0]!.help!.message).toMatch(/^2 attempts in a row didn't work/);
    // No model call for that decision: its log line is the person's alone.
    expect(r.log).toHaveLength(r.stats.decisions);
    expect(r.log.find((l) => l.help)).toMatchObject({ decidedBy: "human", messages: [], help: { trigger: "stuck" } });
  });

  test("stuck on its last allowed turn: the person still gets theirs", async () => {
    const person = new ScriptedPerson({ s2: [() => ({ action: "fail", reason: "the site is down" })] });
    const r = await run([click("Nope"), click("Nope either")], person, { maxFailuresInARow: 2, maxActionsPerStep: 2 });
    expect(person.turns).toHaveLength(1);
    expect(person.turns[0]!.help?.trigger).toBe("stuck");
    expect(r.trace.steps[1]).toMatchObject({ status: "failed", failure: "gave up: the site is down" });
  });
});
