import { describe, expect, test } from "vitest";
import { buildMessages, TRANSLATE_NOTE } from "../src/agent/prompt.ts";

describe("buildMessages", () => {
  const input = { system: "sys", url: "https://x/", title: "T", stepText: 'Click "Ouvrir Formulation"', variables: [], done: [], snapshot: "- button \"OPEN FORMULATION\" [ref=e1]" };

  test("the translate note sits right under the current step", () => {
    const user = buildMessages({ ...input, translate: true })[1]!.content;
    expect(user).toContain(`Current step: Click "Ouvrir Formulation"\n${TRANSLATE_NOTE}\nAlready done for this step:`);
  });

  test("no note when translating is off", () => {
    expect(buildMessages({ ...input, translate: false })[1]!.content).not.toContain(TRANSLATE_NOTE);
    expect(buildMessages(input)[1]!.content).not.toContain(TRANSLATE_NOTE);
  });
});
