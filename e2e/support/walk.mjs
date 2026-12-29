// Hours Wallet's whole flow with buttons only (no chat, no model), shared by the browser tests.
import { expect } from "@playwright/test";

/** @param {import("@playwright/test").Page} page - The page. @returns {Promise<void>} */
export async function noHorizontalScroll(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * Open one of the wallet's destinations by its address, as a bookmark would.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {string} route - Its name: today, statements, diary, exemptions, report, letters, ask or data.
 * @returns {Promise<void>} Resolves once it is shown.
 */
export async function go(page, route) {
  await page.evaluate((r) => {
    location.hash = `#/${r}`;
  }, route);
  await expect(page.locator(`[data-view="${route}"]`)).toBeVisible();
}

/**
 * Open "What this site sent" from the wallet's "Your data" page, in the same tab.
 *
 * @param {import("@playwright/test").Page} page - The wallet.
 * @returns {Promise<void>} Resolves once the proof page is asked for.
 */
export async function openProof(page) {
  await go(page, "data");
  await page.locator('[data-view="data"] a[href="proof.html"]').click();
}

/**
 * Go to a destination the way a member does: with the navigation that shows at this width.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {string} route - Its name.
 * @returns {Promise<void>} Resolves once it is shown, with its heading focused.
 */
async function tap(page, route) {
  await page.locator(`nav a[data-route="${route}"]:visible`).click();
  await expect(page.locator(`[data-view="${route}"] h1`)).toBeFocused();
}

/** @param {import("@playwright/test").Page} page - The page. @returns {Promise<void>} Resolves once the page is ready. */
export async function ready(page) {
  await expect(page.locator("#hours-num")).toHaveText("0");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "");
}

/**
 * The whole flow, with buttons only: the sample notice, the state's records (after a card), two statements (each after
 * a card), the filled form and the state's receipt.
 *
 * @param {import("@playwright/test").Page} page - The page, ready.
 * @param {{ stateOrigin: string, shot?: (name: string, full?: boolean) => Promise<unknown> }} options - Where the state
 *   is, and how to take the screenshots.
 */
export async function walk(page, { stateOrigin, shot = async () => undefined }) {
  const asked = () => page.evaluate((origin) => performance.getEntriesByType("resource").filter((e) => e.name.startsWith(origin)).length, stateOrigin);
  await shot("0-start");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await noHorizontalScroll(page);
  await shot("1-notice");
  // The state: a card says what is sent where, and nothing goes before Send.
  const before = await asked();
  await page.locator("#next-go").click();
  await expect(page.locator("#state-h")).toBeFocused();
  await page.locator("#state-ask").click();
  await expect(page.locator("#state-consent .consent")).toBeVisible();
  expect(await asked()).toBe(before);
  await shot("2-consent");
  await page.locator("#state-consent .btn.primary").click();
  await expect(page.locator("#step-exemption")).toBeVisible();
  await page.locator("#ex-none").click();
  await tap(page, "statements");
  await expect(page.locator("#step-gap")).toBeVisible();
  await page.locator("#gap-demo").click();
  for (const network of ["northgate_pantry", "riverside_kitchen"]) {
    await page.locator(`fieldset[data-network="${network}"] .btn.primary`).click();
    await page.locator("#gap-consent .btn.primary").click();
    await expect(page.locator(`#cards .card.is-counted`)).toHaveCount(network === "northgate_pantry" ? 1 : 2);
  }
  await expect(page.locator("#hours-num")).toHaveText("84");
  await noHorizontalScroll(page);
  await shot("3-cards", true);
  await tap(page, "report");
  await page.locator("#form-fill").scrollIntoViewIfNeeded();
  await page.locator("#form-fill").click();
  await expect(page.locator("#form-paper")).toContainText("84");
  await expect(page.locator("#qr-list svg, #qr-list img")).toHaveCount(2);
  await noHorizontalScroll(page);
  await shot("4-form", true);
  await page.locator("#form-submit").click();
  await page.locator("#receipt-consent .btn.primary").click();
  await expect(page.locator("#receipt")).toBeVisible();
  await shot("5-receipt", true);
}
