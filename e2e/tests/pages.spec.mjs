// Every page, in both languages where it has two, from a small phone to a wide desktop: nothing scrolls sideways, there is
// one main heading, no page script fails, every control has a name and is big enough to press, and no long dashes are left.
import { expect, test } from "@playwright/test";

import { NOW, startWalletWorld } from "../support/wallet-world.mjs";

const WALLET = "http://localhost:8080";
const JUNIPER = "http://127.0.0.1:8081";
const TRI_RIVER = "http://127.0.0.1:8082";
const RIVERBEND = "http://127.0.0.1:8083";
const PAGES = [
  ...["/", "/rights.html", "/proof.html"].map((path) => WALLET + path),
  ...["", "#/statements", "#/diary", "#/report", "#/letters", "#/exemptions", "#/ask", "#/data"].map((hash) => `${WALLET}/app.html${hash}`),
  ...["/", "/rules.html", "/organizations.html", "/desk.html", "/verify.html", "/stress.html"].map((path) => JUNIPER + path),
  ...["/", "/coordinators.html", "/northgate/", "/riverside/"].map((path) => TRI_RIVER + path),
  `${RIVERBEND}/`,
  "http://127.0.0.1:8085/",
];

/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeAll(async () => {
  world = await startWalletWorld({ now: () => NOW, withHub: true });
});
test.afterAll(async () => {
  await world?.close();
});

/** What a page gets wrong, read in the page. @returns {string[]} */
function faults() {
  const out = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) out.push(`scrolls sideways: ${root.scrollWidth} in ${root.clientWidth}`);
  const shown = (/** @type {Element} */ el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const h1 = [...document.querySelectorAll("h1")].filter(shown).length;
  if (h1 !== 1) out.push(`${h1} main headings`);
  const dash = /** @type {HTMLElement} */ (document.body).innerText.match(/.{0,30}[\u2013\u2014].{0,30}/);
  if (dash) out.push(`long dash: ${dash[0]}`);
  for (const el of document.querySelectorAll("button, summary, input:not([type=hidden]), select, textarea, a.btn")) {
    if (!shown(el)) continue;
    const box = el.getBoundingClientRect();
    const labels = /** @type {HTMLInputElement} */ (el).labels;
    const name = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.textContent?.trim() || labels?.[0]?.textContent?.trim();
    if (!name) out.push(`no name: ${el.outerHTML.slice(0, 90)}`);
    // WCAG 2.2, 2.5.8: 24 by 24 CSS pixels.
    if (box.width < 24 || box.height < 24) {
      const label = labels?.[0]?.getBoundingClientRect();
      if (!label || label.height < 24) out.push(`small target ${Math.round(box.width)}x${Math.round(box.height)}: ${name}`);
    }
  }
  return out;
}

for (const locale of ["en-US", "es-US"]) {
  test.describe(locale, () => {
    test.use({ locale });
    for (const width of [360, 768, 1280, 1920]) {
      test(`every page at ${width} px`, async ({ page }, info) => {
        test.skip(info.project.name !== "chromium", "sizes are set here, so one engine is enough");
        test.setTimeout(60_000);
        await page.clock.setFixedTime(NOW);
        await page.setViewportSize({ width, height: 900 });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        for (const url of PAGES) {
          await page.goto("about:blank");
          await page.goto(url);
          if (url.includes("/app.html")) await page.locator("body[data-ready]").waitFor();
          await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          expect.soft(await page.evaluate(faults), url).toEqual([]);
        }
        expect(errors).toEqual([]);
      });
    }
  });
}
