import { expect, test } from "vitest";
import { launchBrowser } from "../src/browser/launch.ts";
import { refLocator } from "../src/browser/refs.ts";
import { takeSnapshot, walk } from "../src/browser/snapshot.ts";
import { loadConfig } from "../src/config.ts";
import { Redactor } from "../src/redact.ts";

const srcdoc = (html: string) => html.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

test("boxes inside iframes are where the elements are on the page, nested iframes too", async () => {
  const inner = `<body style="margin:0"><button style="position:absolute;left:4px;top:6px;width:90px;height:24px">Inner</button></body>`;
  const outer =
    `<body style="margin:0"><button style="position:absolute;left:10px;top:10px;width:100px;height:30px">Outer</button>` +
    `<iframe srcdoc="${srcdoc(inner)}" style="position:absolute;left:30px;top:60px;width:200px;height:100px;border:3px solid;padding:2px"></iframe></body>`;
  const { browser } = await launchBrowser({ channel: loadConfig().browser.channel });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
    await page.setContent(
      `<body style="margin:0"><button>Top</button>` +
        `<iframe srcdoc="${srcdoc(outer)}" style="position:absolute;left:400px;top:150px;width:400px;height:300px;border:5px solid;padding:7px"></iframe></body>`,
    );
    await page.frameLocator("iframe").frameLocator("iframe").getByRole("button", { name: "Inner" }).waitFor();
    const snap = await takeSnapshot(page, new Redactor());
    const buttons = [...walk(snap.roots)].filter((n) => n.role === "button");
    expect(buttons.map((b) => b.name)).toEqual(["Top", "Outer", "Inner"]);
    for (const b of buttons) {
      const real = (await refLocator(page, b.ref!).boundingBox())!;
      expect(b.box!.x, b.name).toBeCloseTo(real.x, 0);
      expect(b.box!.y, b.name).toBeCloseTo(real.y, 0);
    }
    // Outer: 400 + 5 border + 7 padding + 10 = 422.
    expect(buttons[1]!.box).toMatchObject({ x: 422, y: 172 });
  } finally {
    await browser.close();
  }
});
