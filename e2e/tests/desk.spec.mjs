// From the member's form to one total: the wallet's "See it as a caseworker" link, the caseworker desk that opens it, and
// the coordinator's sign-in sheet. Real issuers, anchors and verifier; no model is involved.
import { expect, test } from "@playwright/test";

import { DEMO_IDENTITY } from "../../sites/hours-wallet/config.js";
import { NOW, startWalletWorld } from "../support/wallet-world.mjs";
import { go, noHorizontalScroll } from "../support/walk.mjs";

const COORDINATORS = "http://127.0.0.1:8082/coordinators.html";
/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeAll(async () => {
  world = await startWalletWorld({ now: () => NOW, withHub: false });
});
test.afterAll(async () => {
  await world?.close();
});

/** @param {import("@playwright/test").Page} page @returns {Promise<string>} The desk link on a filled form with two statements. */
async function deskLink(page) {
  await page.clock.setFixedTime(NOW);
  await page.goto("http://localhost:8080/app.html");
  await page.locator("body[data-ready]").waitFor();
  await page.locator("#notice-sample").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  for (const [i, network] of ["northgate_pantry", "riverside_kitchen"].entries()) {
    await page.locator(`fieldset[data-network="${network}"] .btn.primary`).click();
    await page.locator("#gap-consent .consent .btn.primary").click();
    await expect(page.locator(".card.is-counted")).toHaveCount(i + 1);
  }
  await go(page, "report");
  await page.locator("#form-fill").click();
  await expect(page.locator("#form-out")).toBeVisible();
  return (await page.locator("#form-desk").getAttribute("href")) ?? "";
}

test("a caseworker opens the member's codes, sees one total and counts it once", async ({ page }) => {
  const href = await deskLink(page);
  expect(href).toMatch(/^http:\/\/127\.0\.0\.1:8081\/desk\.html#[\w-]+\.[\w-]+$/);
  await page.goto(href);
  await expect(page.locator("#codes-found")).toHaveText("2 codes found.");
  await expect(page.locator("#no-report")).toBeHidden();
  expect(new URL(page.url()).hash, "the codes leave the address bar").toBe("");
  await page.locator("#check").click();
  await expect(page.locator("#form-error")).toBeVisible();

  await page.locator("#case-ref").fill("JNP-2026-0000001");
  await page.locator("#check").click();
  await expect(page.locator("#total")).toHaveText("Nothing is confirmed");
  await expect(page.locator("#count")).toBeDisabled();

  await page.locator("#case-ref").fill(DEMO_IDENTITY.caseRef);
  await page.locator("#check").click();
  await expect(page.locator("#total")).toHaveText("84 hours confirmed for October 2026");
  await expect(page.locator("#results > li")).toHaveCount(2);
  await page.locator("#count").click();
  await expect(page.locator("#count-out li")).toHaveCount(2);
  await expect(page.locator("#count-out")).toContainText("84 hours counted here");
  await noHorizontalScroll(page);
  await page.locator("#clear").click();
  await expect(page.locator("#case-ref")).toHaveValue("");
  await expect(page.locator("#codes")).toHaveValue("");
});

test("a coordinator adds up a sheet, fixes a line, and nothing leaves the page", async ({ page }) => {
  await page.goto(COORDINATORS);
  await page.locator("#sheet").waitFor();
  /** @type {string[]} */
  const sent = [];
  page.on("request", (r) => sent.push(r.url()));
  await page.locator("#sample").click();
  await expect(page.locator("#state")).toHaveText("4 lines to fix");
  await expect(page.locator("#people-rows tr", { hasText: "Teresa Quill" })).toContainText("12 hours");
  await page.locator("#sheet").fill("Ana Bell, 2026-10-03, 8:30 am, 12:30 pm");
  await expect(page.locator("#fixes li")).toHaveCount(0);
  await expect(page.locator("#people-rows tr")).toHaveCount(1);
  await expect(page.locator("#people-rows tr")).toContainText("4 hours");
  await noHorizontalScroll(page);
  expect(sent).toEqual([]);
});

test("someone who opens the desk with no report is told where to make one", async ({ page }) => {
  await page.goto("http://127.0.0.1:8081/desk.html");
  await expect(page.locator("#no-report")).toBeVisible();
  await page.locator("#no-report a").click();
  await expect(page).toHaveURL("http://localhost:8080/app.html");
  await expect(page.locator("#notice-sample")).toBeVisible();
});
