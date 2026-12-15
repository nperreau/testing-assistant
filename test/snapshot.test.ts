import { readFileSync } from "node:fs";
import { describe as d, expect, test } from "vitest";
import { ancestors, indexByRef, parseAriaSnapshot, parseHead, placeFrameBoxes, renderSnapshot, renderSnapshotWithInfo, walk, type Snapshot } from "../src/browser/snapshot.ts";
import { Redactor } from "../src/redact.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

function snap(name: string): Snapshot {
  const roots = parseAriaSnapshot(fixture(name));
  return { url: "http://x", title: "t", roots, byRef: indexByRef(roots) };
}

d("parseHead", () => {
  test("role, name, attributes", () => {
    expect(parseHead('heading "Sign in" [level=1] [ref=e3] [box=1,2,3,4]')).toEqual({
      role: "heading",
      name: "Sign in",
      attrs: { level: "1", ref: "e3", box: "1,2,3,4" },
    });
  });
  test("flags and escaped quotes", () => {
    expect(parseHead('button "Say \\"hi\\"" [disabled] [ref=f2e7]')).toEqual({
      role: "button",
      name: 'Say "hi"',
      attrs: { disabled: "true", ref: "f2e7" },
    });
  });
  test("no name", () => {
    expect(parseHead("paragraph [ref=e9]")).toEqual({ role: "paragraph", name: undefined, attrs: { ref: "e9" } });
  });
});

d("parseAriaSnapshot", () => {
  test("login page: refs, values, boxes, props", () => {
    const s = snap("login.ai.yaml");
    const email = s.byRef.get("e6")!;
    expect(email).toMatchObject({ role: "textbox", name: "Email", value: "alice@example.com" });
    expect(email.box).toEqual({ x: 320, y: 119, w: 177, h: 21 });
    expect(email.attrs).toEqual({});
    expect(s.byRef.get("e8")!.attrs).toEqual({ active: "true" });
    expect(s.byRef.get("e12")!.props).toEqual({ "/url": "/forgot" });
    expect(ancestors(s.byRef.get("e10")!).map((a) => a.role)).toEqual(["paragraph", "form", "main"]);
  });

  test("users page: frame-prefixed refs and unnamed rows", () => {
    const s = snap("users.ai.yaml");
    const bobDelete = s.byRef.get("f2e28")!;
    expect(bobDelete).toMatchObject({ role: "button", name: "Delete" });
    const row = ancestors(bobDelete).find((a) => a.role === "row")!;
    expect(row.name).toBeUndefined();
    expect(row.children[0]).toMatchObject({ role: "cell", name: "Bob" });
  });

  test("status with text value", () => {
    const s = snap("profile.ai.yaml");
    expect(s.byRef.get("f3e10")).toMatchObject({ role: "status", value: "Profile saved" });
  });
});

d("renderSnapshot", () => {
  test("compact drops boxes, urls, cursor and unnamed generic wrappers", () => {
    const out = renderSnapshot(snap("users.ai.yaml"), { compact: true, maxTokens: 10_000 });
    expect(out).not.toContain("box=");
    expect(out).not.toContain("/url");
    expect(out).not.toContain("cursor");
    expect(out.split("\n")[0]).toBe('- navigation "Main" [ref=f2e2]');
    expect(out).toContain('    - cell "Bob" [ref=f2e24]');
  });

  test("cuts to budget with a note", () => {
    const out = renderSnapshot(snap("users.ai.yaml"), { compact: true, maxTokens: 50 });
    expect(out.length).toBeLessThan(300);
    expect(out).toMatch(/# … \d+ more lines not shown$/);
  });

  test("viewport trimming keeps ancestors of visible nodes", () => {
    const s = snap("login.ai.yaml");
    const out = renderSnapshot(s, { compact: true, maxTokens: 60, viewport: { width: 1280, height: 150 } });
    expect(out).toContain("Only elements in the visible part");
    expect(out).toContain('textbox "Email"');
    expect(out).not.toContain("Forgot password");
  });

  test("text runs (no box) of an off-screen paragraph don't keep it", () => {
    const roots = parseAriaSnapshot(`
- main [ref=e1] [box=0,0,1280,3000]:
  - paragraph [ref=e2] [box=0,10,1280,20]:
    - text: On screen
  - paragraph [ref=e3] [box=0,2000,1280,20]:
    - text: Far below
    - link "More" [ref=e4] [box=0,2000,40,20]
`);
    const s = { url: "http://x", title: "t", roots, byRef: indexByRef(roots) };
    const out = renderSnapshot(s, { compact: true, maxTokens: 20, viewport: { width: 1280, height: 720 } });
    expect(out).toContain("On screen");
    expect(out).not.toContain("Far below");
  });

  test("iframe contents are moved onto the page, nested iframes too", () => {
    const roots = parseAriaSnapshot(`
- iframe [ref=e1] [box=700,150,300,200]:
  - button "Outer" [ref=f1e1] [box=10,10,100,30]
  - iframe [ref=f1e2] [box=20,50,200,100]:
    - button "Inner" [ref=f2e1] [box=5,5,50,20]
- iframe [ref=e2]:
  - button "Nowhere" [ref=f3e1] [box=0,0,10,10]
`);
    placeFrameBoxes(roots, new Map([["e1", { x: 2, y: 3 }], ["f1e2", { x: 1, y: 1 }]]));
    const byRef = indexByRef(roots);
    expect(byRef.get("e1")!.box).toEqual({ x: 700, y: 150, w: 300, h: 200 });
    expect(byRef.get("f1e1")!.box).toEqual({ x: 712, y: 163, w: 100, h: 30 });
    expect(byRef.get("f1e2")!.box).toEqual({ x: 722, y: 203, w: 200, h: 100 });
    expect(byRef.get("f2e1")!.box).toEqual({ x: 728, y: 209, w: 50, h: 20 });
    // An iframe without a box: where its contents are is unknown.
    expect(byRef.get("f3e1")!.box).toBeUndefined();
  });

  test("iframe contents count as visible only where the iframe shows them", () => {
    const roots = parseAriaSnapshot(`
- main [ref=e1] [box=0,0,1280,3000]:
  - paragraph [ref=e2] [box=0,10,1280,20]:
    - text: On screen
  - iframe [ref=e3] [box=0,100,600,300]:
    - button "In view" [ref=f1e1] [box=10,10,80,20]
    - button "Scrolled away in the iframe" [ref=f1e2] [box=10,500,80,20]
  - iframe [ref=e4] [box=0,2000,600,300]:
    - button "Far below" [ref=f2e1] [box=10,10,80,20]
`);
    placeFrameBoxes(roots, new Map());
    const s = { url: "http://x", title: "t", roots, byRef: indexByRef(roots) };
    const out = renderSnapshot(s, { compact: true, maxTokens: 30, viewport: { width: 1280, height: 720 } });
    expect(out).toContain("Only elements in the visible part");
    expect(out).toContain('button "In view"');
    expect(out).not.toContain("Scrolled away");
    expect(out).not.toContain("Far below");
  });

  test("reports what the model did not get", () => {
    const all = renderSnapshotWithInfo(snap("users.ai.yaml"), { compact: true, maxTokens: 10_000 });
    expect(all.info).toEqual({ totalLines: all.text.split("\n").length, offscreenLines: 0, cutLines: 0 });
    const cut = renderSnapshotWithInfo(snap("users.ai.yaml"), { compact: true, maxTokens: 50 });
    expect(cut.info.totalLines).toBe(all.info.totalLines);
    expect(cut.info.cutLines).toBeGreaterThan(0);
    expect(cut.text).toContain(`# … ${cut.info.cutLines} more lines not shown`);
  });
});

d("dialogs", () => {
  const page = (modal: boolean) => {
    const roots = parseAriaSnapshot(`
- main [ref=e1]:
  - button "Behind" [ref=e2]
- dialog "Cookies"${modal ? " [modal]" : ""} [ref=e3]:
  - button "Accept" [ref=e4]
`);
    return { url: "http://x", title: "t", roots, byRef: indexByRef(roots) };
  };

  test("a non-modal dialog (cookie banner) does not hide the page", () => {
    const out = renderSnapshot(page(false), { compact: true, maxTokens: 10_000 });
    expect(out).toContain('button "Behind"');
    expect(out).toContain('button "Accept"');
    expect(out).not.toContain("modal dialog is open");
  });

  test("a modal dialog shows only the dialog", () => {
    const out = renderSnapshot(page(true), { compact: true, maxTokens: 10_000 });
    expect(out).not.toContain('button "Behind"');
    expect(out).toContain('dialog "Cookies" [modal] [ref=e3]');
    expect(out).toContain("modal dialog is open");
  });
});

d("redaction", () => {
  test("variable values become placeholders, JSON-escaped too", () => {
    const r = new Redactor({ PASSWORD: 'hun"ter2', EMAIL: "alice@example.com" });
    expect(r.redact("typed alice@example.com / hun\"ter2")).toBe("typed {{EMAIL}} / {{PASSWORD}}");
    expect(r.redactDeep({ v: 'hun"ter2' })).toEqual({ v: "{{PASSWORD}}" });
  });

  test("snapshot values are redacted", () => {
    const s = snap("login.ai.yaml");
    const r = new Redactor({ PASSWORD: "hunter2" });
    for (const n of walk(s.roots)) if (n.value) n.value = r.redact(n.value);
    const out = renderSnapshot(s, { compact: true, maxTokens: 10_000 });
    expect(out).not.toContain("hunter2");
    expect(out).toContain('textbox "Password" [focused] [ref=e8]: {{PASSWORD}}');
  });
});

d("states the model can't misread", () => {
  const render = (yaml: string) => {
    const roots = parseAriaSnapshot(yaml);
    return renderSnapshot({ url: "http://x", title: "t", roots, byRef: indexByRef(roots) }, { compact: true, maxTokens: 10_000 });
  };
  test("focus is [focused], not Playwright's [active] (models took it for 'on')", () => {
    const out = render('- checkbox "Email notifications" [active] [ref=e10]');
    expect(out).toContain('checkbox "Email notifications" [focused] [unchecked] [ref=e10]');
    expect(out).not.toContain("[active]");
  });
  test("a box with no [checked] says [unchecked]; ticked and mixed ones are left as they are", () => {
    const out = render(
      ['- checkbox "A" [checked] [ref=e1]', '- checkbox "B" [checked=mixed] [ref=e2]', '- radio "C" [ref=e3]', '- switch "D" [ref=e4]', '- button "E" [ref=e5]'].join("\n"),
    );
    expect(out).toContain('checkbox "A" [checked] [ref=e1]');
    expect(out).toContain('checkbox "B" [checked=mixed] [ref=e2]');
    expect(out).toContain('radio "C" [unchecked] [ref=e3]');
    expect(out).toContain('switch "D" [unchecked] [ref=e4]');
    expect(out).toContain('button "E" [ref=e5]');
  });
});
