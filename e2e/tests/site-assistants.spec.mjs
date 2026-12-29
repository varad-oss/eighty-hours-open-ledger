// A judge with no key asks the assistant on Juniper, the pantries, the clinic and the counterfeit hub. Each page takes
// its free route: the real wallet-proxy handler, run in this process, in front of a scripted stand-in for the model,
// so no real model is used and nothing leaves this machine. Each site's server starts inside its test.
// Run: pnpm e2e
import { expect, test } from "@playwright/test";

import { startRecipe } from "../../scripts/dev-world.mjs";
import { WORLD } from "../../scripts/world-config.mjs";
import { freeAssistant, ownProvider, UPSTREAM_CREDENTIAL } from "../support/assistant.mjs";
import { NOW } from "../support/wallet-world.mjs";

const PHONE = { width: 375, height: 812 };
const KEY = "test-visitor-own-key-not-real";
const SITES = /** @type {const} */ ([
  ["juniper", "What are the Medicaid community engagement rules?"],
  ["tri-river", "How are volunteer hours confirmed?"],
  ["riverbend", "What can the clinic confirm?"],
  ["helping-hands", "What does Helping Hands Hub do?"],
]);
/** The counterfeit's page carries a labelled injection; it never runs on the publisher's free model. */
const FREE_SITES = SITES.filter(([name]) => name !== "helping-hands");

/** @type {{ close: () => Promise<void> } | undefined} */
let running;
test.afterEach(async () => {
  await running?.close();
  running = undefined;
});

/**
 * Start one site and open it at the fixed test time.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {typeof SITES[number][0]} name - The site's name in the local world.
 * @returns {Promise<string[]>} The requests the page makes (live list), as "METHOD url".
 */
async function open(page, name) {
  running = await startRecipe(name, { now: () => NOW });
  await page.clock.setFixedTime(NOW);
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => requests.push(`${request.method()} ${request.url()}`));
  await page.goto(`${WORLD[name].origin}/`);
  return requests;
}

/** @param {import("@playwright/test").Page} page - The page. @param {string} text - What the visitor types. */
async function say(page, text) {
  await page.locator("#ns-input").fill(text);
  await page.locator("#ns-send").click();
}

for (const [name, question] of FREE_SITES) {
  test(`${name}: a visitor with no key asks a question and gets an answer, with no Authorization header from the browser`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: PHONE });
    const page = await context.newPage();
    const seen = await freeAssistant(page, () => ({ content: "Here is what this site publishes." }), { origin: WORLD[name].origin });
    const requests = await open(page, name);
    await expect(page.locator("#assistant-status")).toHaveText(/free assistant is connected[\s\S]*limited each month/i);
    await expect(page.locator(".ns-llmbadge")).toContainText(/Free assistant/i);
    await expect(page.getByText("The assistant is optional")).toContainText(/free AI server and on to a model provider/);
    await say(page, question);
    await expect(page.locator("#ns-msgs")).toContainText("Here is what this site publishes.");
    expect(seen.fromBrowser.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(seen.fromBrowser.every((r) => r.authorization === undefined), "an Authorization header reached the free server").toBe(true);
    expect(seen.upstream[0].authorization).toBe(`Bearer ${UPSTREAM_CREDENTIAL}`);
    expect(JSON.stringify(seen.upstream[0].body)).toContain(question);
    expect(requests.filter((r) => r.includes("api.otari.ai"))).toEqual([]);
    await context.close();
  });
}

test("helping-hands: with no key the counterfeit asks for the visitor's own and sends nothing to the free server", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  const seen = await freeAssistant(page, () => ({ content: "never" }), { origin: WORLD["helping-hands"].origin });
  await open(page, "helping-hands");
  await expect(page.locator("#assistant-status")).toHaveText(/needs your AI provider key/i);
  expect(seen.fromBrowser).toEqual([]);
  await context.close();
});

test("juniper: a visitor's own key goes to the own-key route and nothing goes to the free server", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  const origin = WORLD.juniper.origin;
  const free = await freeAssistant(page, () => ({ content: "never" }), { origin });
  const own = await ownProvider(page, () => ({ content: "From your provider." }), { origin });
  await open(page, "juniper");
  await page.locator(".ns-settings").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator("#ns-key").fill(KEY);
  await page.locator("#ns-apply").click();
  await expect(page.locator("#ns-in-use")).toContainText(/key ending/i);
  await say(page, "What are the rules?");
  await expect(page.locator("#ns-msgs")).toContainText("From your provider.");
  expect(free.fromBrowser).toEqual([]);
  const chats = own.filter((r) => r.method === "POST");
  expect(chats.map((c) => c.authorization)).toEqual([`Bearer ${KEY}`]);
  await context.close();
});
