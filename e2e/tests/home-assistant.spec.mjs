// The assistant on the home page: it loads without slowing the first screen, a ready question gets an answer with no key,
// asking a pantry's own assistant waits for a yes, and what belongs in the wallet is not done here.
import { expect, test } from "@playwright/test";

import { WORLD } from "../../scripts/world-config.mjs";
import { asksFor, freeAssistant } from "../support/assistant.mjs";
import { NOW, startWalletWorld } from "../support/wallet-world.mjs";

const HOME = `${WORLD.wallet.origin}/`;
/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeAll(async () => {
  world = await startWalletWorld({ now: () => NOW });
});
test.afterAll(async () => {
  await world?.close();
});

for (const width of [1280, 390]) {
  test(`a ready question is answered with no key, in both languages, and nothing moves (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    /** @type {string[]} */
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const seen = await freeAssistant(page, () => ({ content: "The rule asks for 80 hours a month." }));
    await page.goto(HOME);
    await page.locator(".ai").scrollIntoViewIfNeeded();
    await expect(page.locator("#assistant-status")).toHaveText(/free assistant is connected/);
    const before = await page.locator(".others").evaluate((el) => el.getBoundingClientRect().top + scrollY);
    await page.getByRole("button", { name: "What does the 80-hour rule ask for?" }).click();
    await expect(page.locator("#ns-msgs")).toContainText("The rule asks for 80 hours a month.");
    expect(seen.fromBrowser.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(seen.fromBrowser.every((r) => r.authorization === undefined)).toBe(true);
    expect(JSON.stringify(seen.upstream[0].body.messages)).toContain("What does the 80-hour rule ask for?");
    expect(Math.abs((await page.locator(".others").evaluate((el) => el.getBoundingClientRect().top + scrollY)) - before)).toBeLessThan(40);

    await page.getByRole("button", { name: "Español" }).click();
    await expect(page.locator("#assistant-status")).toHaveText(/asistente gratuito está conectado/);
    await expect(page.locator("#ns-send")).toHaveText("Enviar");
    // A long conversation scrolls, so the keyboard can reach it.
    await expect(page.getByRole("log", { name: "Conversación" })).toHaveAttribute("tabindex", "0");
    await expect(page.getByRole("button", { name: "¿Qué pide la regla de las 80 horas?" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("the form is made in the wallet: here the assistant is told where to send the visitor", async ({ page }) => {
  const seen = await freeAssistant(page, asksFor("website_render_form", {}));
  await page.goto(HOME);
  await page.locator(".ai").scrollIntoViewIfNeeded();
  await page.locator("#ns-input").fill("Fill in my form");
  await page.locator("#ns-send").click();
  await expect(page.locator("#ns-msgs")).toContainText("Done.");
  expect(JSON.stringify(seen.upstream.at(-1)?.body.messages)).toContain("press Open the wallet");
});

test("the first screen does not load the assistant", async ({ page }) => {
  /** @type {string[]} */
  const early = [];
  page.on("request", (request) => early.push(request.url()));
  await page.goto(HOME);
  await page.waitForTimeout(1500);
  expect(early.filter((url) => url.includes("/runtime/"))).toEqual([]);
});

test("opening the home page and its assistant contacts no other site before the visitor acts", async ({ page }) => {
  /** @type {string[]} */
  const elsewhere = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== WORLD.wallet.origin) {
      elsewhere.push(request.url());
    }
  });
  await page.goto(HOME);
  await page.locator(".ai").scrollIntoViewIfNeeded();
  await expect(page.locator("#ns-input")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(elsewhere).toEqual([]);
});

test("asked about the state's file with no notice read, the assistant is told the box is in the wallet", async ({ page }) => {
  const seen = await freeAssistant(page, asksFor("website_vault_read", {}));
  await page.goto(HOME);
  await page.locator(".ai").scrollIntoViewIfNeeded();
  await page.locator("#ns-input").fill("What does the state have on file about me?");
  await page.locator("#ns-send").click();
  await expect(page.locator("#ns-msgs")).toContainText("Done.");
  const told = JSON.stringify(seen.upstream.at(-1)?.body.messages);
  expect(told).toContain("has no notice box");
  expect(told).toContain("Start with your notice");
});

test("the demonstration's three points of view are one press apart, in both directions", async ({ page }) => {
  const as = page.getByRole("navigation", { name: "View as" });
  await page.goto(HOME);
  await as.getByRole("link", { name: "Caseworker" }).click();
  await expect(page).toHaveURL(/desk/);
  await expect(as.locator("[aria-current]")).toHaveText("Caseworker");
  await as.getByRole("link", { name: "Charity" }).click();
  await expect(page).toHaveURL(/coordinators/);
  await expect(as.locator("[aria-current]")).toHaveText("Charity");
  await as.getByRole("link", { name: "Volunteer" }).click();
  await expect(page).toHaveURL(/app/);
  await expect(as.locator("[aria-current]")).toHaveText("Volunteer");
});
