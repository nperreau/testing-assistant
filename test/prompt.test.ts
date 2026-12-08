import { describe, expect, test } from "vitest";
import { buildMessages, siteLine, TRANSLATE_NOTE } from "../src/agent/prompt.ts";

describe("buildMessages", () => {
  const input = { system: "sys", url: "https://x/", title: "T", stepText: 'Click "Ouvrir Formulation"', variables: [], done: [], snapshot: "- button \"OPEN FORMULATION\" [ref=e1]" };

  test("the translate note sits right under the current step", () => {
    const user = buildMessages({ ...input, translate: true })[1]!.content;
    expect(user).toContain(`Current step: Click "Ouvrir Formulation"\n${TRANSLATE_NOTE}\nAlready done for this step:`);
  });

  test("the site is shown with what a path means on it, and a blank page is called one", () => {
    const user = buildMessages({ ...input, url: "about:blank", site: "https://cesamseedc/" })[1]!.content;
    expect(user).toMatch(/^URL: about:blank \(an empty page: no site is open yet\)\nSite: https:\/\/cesamseedc\/ /);
    expect(user).toContain('"/login" opens https://cesamseedc/login');
    // A path with a leading slash leaves the site's folder: the example shows it as it really is.
    expect(siteLine("https://host/app")).toContain('"/login" opens https://host/login');
    expect(buildMessages(input)[1]!.content).not.toContain("Site:");
  });

  test("no note when translating is off", () => {
    expect(buildMessages({ ...input, translate: false })[1]!.content).not.toContain(TRANSLATE_NOTE);
    expect(buildMessages(input)[1]!.content).not.toContain(TRANSLATE_NOTE);
  });
});
