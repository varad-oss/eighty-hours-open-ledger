// The wallet's local world with every other site's incoming requests written down: what the peers' own servers were
// sent, which is stronger than what the browser says it sent.
import { expect } from "@playwright/test";

import { WORLD } from "../../scripts/world-config.mjs";
import { NOW, startWalletWorld } from "./wallet-world.mjs";
import { ready } from "./walk.mjs";

/** @typedef {import("../../scripts/dev-world.mjs").SeenRequest & { site: string }} PeerRequest */

/**
 * Start the world around a test.
 *
 * @param {import("@playwright/test").TestType<any, any>} test - The spec's `test`.
 * @param {{ withHub?: boolean }} [options] - Start the counterfeit too.
 * @returns {{ log: PeerRequest[], codes: Record<string, string> }} What the peers were sent since the last start, and that world's codes.
 */
export function peerWorld(test, { withHub = false } = {}) {
  /** @type {{ log: PeerRequest[], codes: Record<string, string> }} */
  const seen = { log: [], codes: {} };
  /** @type {Awaited<ReturnType<typeof startWalletWorld>>} */
  let world;
  test.beforeEach(async () => {
    world = await startWalletWorld({ now: () => NOW, withHub, onPeer: (site, request) => seen.log.push(Object.assign(request, { site })) });
    seen.codes = world.codes;
    // What starting the world itself sent (the counterfeit's log is filled at start) is not the member's traffic.
    seen.log.length = 0;
  });
  test.afterEach(async () => {
    await world.close();
  });
  return seen;
}

/** @param {PeerRequest[]} log @returns {Array<Record<string, unknown>>} One line per request, without the browser's own noise. */
export const excerpt = (log) =>
  log.map((r) => ({
    site: r.site,
    method: r.method,
    path: r.path,
    ...(r.headers.origin ? { origin: r.headers.origin } : {}),
    ...(r.headers.authorization ? { authorization: r.headers.authorization } : {}),
    ...(r.body ? { body: parsed(r.body) } : {}),
  }));

const parsed = (/** @type {string} */ body) => {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
};

/** @param {import("@playwright/test").Page} page @param {"en" | "es"} [lang] Opens the wallet at the fixed test time. */
export async function openWallet(page, lang = "en") {
  await page.clock.setFixedTime(NOW);
  await page.addInitScript((l) => {
    Object.defineProperty(navigator, "language", { get: () => l });
  }, lang);
  await page.goto(WORLD.wallet.origin);
  await ready(page);
}

/** @param {import("@playwright/test").Page} page @param {string} text Types a message into the chat and sends it. */
export async function say(page, text) {
  await page.locator("details:has(#ns-input)").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  // Under load (seen once in WebKit) the first click can land before the chat is listening; the text then stays in
  // the box, as it would for a member, and a second click sends it. The message must still appear exactly once.
  await expect(async () => {
    if ((await page.locator("#ns-input").inputValue()) !== text) await page.locator("#ns-input").fill(text);
    await page.locator("#ns-send").click();
    await expect(page.locator("#ns-msgs")).toContainText(text, { timeout: 2000 });
  }).toPass({ timeout: 10000 });
  await expect(page.locator("#ns-msgs .ns-msg.user").filter({ hasText: text })).toHaveCount(1);
}

/** @param {import("@playwright/test").Page} page @param {string} key The member saves their own (made-up) key; the page reloads with it. */
export async function useOwnKey(page, key) {
  await page.locator("details:has(#ns-input)").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator(".ns-settings").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator("#ns-key").fill(key);
  await page.locator("#ns-apply").click();
  await expect(page.locator("#ns-in-use")).toContainText(/key ending/i);
}
