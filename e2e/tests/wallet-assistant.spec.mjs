// The Hours Wallet's assistant in a real browser, on the page's own free route (runtime patch 0004) and with every
// write asking first (patch 0001). The free assistant's server is the real wallet-proxy handler, run in this process
// and put in front of a scripted stand-in for the model's provider, so no real model is used, and nothing leaves this
// machine. The servers (8080 wallet, 8081 to 8083 sites and issuers, 8086 state) start inside this file.
// Run: pnpm e2e
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { WORLD } from "../../scripts/world-config.mjs";
import { asksFor, freeAssistant, PROXY_ORIGIN, UPSTREAM_CREDENTIAL } from "../support/assistant.mjs";
import { NOW, startWalletWorld } from "../support/wallet-world.mjs";
import { go } from "../support/walk.mjs";

const SHOTS = fileURLToPath(new URL("../../docs/screenshots/wallet/", import.meta.url));
const PAGE = WORLD.wallet.origin;
const PHONE = { width: 375, height: 812 };

/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeEach(async () => {
  await mkdir(SHOTS, { recursive: true });
  world = await startWalletWorld({ now: () => NOW, withHub: false });
});
test.afterEach(async () => {
  await world.close();
});

/**
 * @param {import("@playwright/test").Page} page - The page.
 * @param {"en" | "es"} lang - The language to start in.
 * @returns {Promise<string[]>} The requests the page makes (live list), as "METHOD url".
 */
async function open(page, lang) {
  await page.clock.setFixedTime(NOW);
  /** @type {string[]} */
  const requests = [];
  page.on("request", (request) => requests.push(`${request.method()} ${request.url()}`));
  await page.addInitScript((l) => {
    try {
      localStorage.clear();
      Object.defineProperty(navigator, "language", { get: () => l });
    } catch {
      // Storage is blocked on some pages: nothing to clear.
    }
  }, lang);
  await page.goto(`${PAGE}/app.html`);
  await expect(page.locator("#hours-num")).toHaveText("0");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "");
  return requests;
}

/** @param {import("@playwright/test").Page} page - The page. @returns {Promise<void>} The member is at step 4 with the demo codes typed. */
async function toGap(page) {
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
}

/** @param {import("@playwright/test").Page} page - The page. @returns {Promise<void>} The chat is open (it sits in a "Ask a question (optional)" drawer). */
async function openChat(page) {
  await go(page, "ask");
}

/** @param {import("@playwright/test").Page} page - The page. @param {string} text - What the member types in the chat. @returns {Promise<void>} */
async function say(page, text) {
  await openChat(page);
  await go(page, "ask");
  await page.locator("#ns-input").fill(text);
  await page.locator("#ns-send").click();
}

/**
 * @param {import("@playwright/test").Locator} card - A dialog or card with a dl.
 * @returns {Promise<Record<string, string>>} Its terms and what they say.
 */
async function facts(card) {
  const terms = await card.locator("dt").allTextContents();
  const values = await card.locator("dd").allTextContents();
  return Object.fromEntries(terms.map((term, index) => [term, values[index]]));
}

const DIALOG = "dialog.assistant-review";
/** @param {string[]} requests - The request log. @returns {number} How many POSTs went to the Northgate pantry. */
const asked = (requests) => requests.filter((r) => r.startsWith("POST ") && r.includes("127.0.0.1:8082")).length;

test("the free assistant needs no key: no key badge, a true status and intro in both languages, and the key option stays", async ({ browser }) => {
  for (const [lang, status, intro] of /** @type {const} */ ([["en", /free assistant is connected[\s\S]*limited each month/i, /free AI server and on to a model provider/], ["es", /asistente gratuito está conectado[\s\S]*límite cada mes/i, /servidor de IA gratuito/]])) {
    const context = await browser.newContext({ viewport: PHONE, locale: lang });
    const page = await context.newPage();
    await open(page, lang);
    await expect(page.locator("#assistant-status")).toHaveText(status);
    await expect(page.locator("#chat")).toContainText(intro);
    // The first chat message is in the member's language and warns as the intro does.
    await expect(page.locator("#ns-msgs .ns-msg.bot").first()).toContainText(lang === "en" ? /do not type a code or your whole notice/ : /no escriba un código ni su aviso completo/);
    await expect(page.locator(".ns-llmbadge")).not.toContainText(/API key required/i);
    await expect(page.locator(".ns-llmbadge")).toContainText(/Free assistant|Asistente gratuito/i);
    await expect(page.locator("#ns-in-use")).toContainText(/free assistant/i);
    // The member's own key is still an option, and it goes to the own-key route, never to the free server.
    await expect(page.locator("#ns-router")).toHaveValue("https://api.otari.ai/api/v1");
    await page.screenshot({ path: `${SHOTS}assistant-free-${lang}-phone.png`, fullPage: true });
    await context.close();
  }
});

test("a chat answer comes back through the free server with no key from the browser, and the server's own credential is used upstream", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  const seen = await freeAssistant(page, () => ({ content: "The notice asks for 80 hours." }));
  await open(page, "en");
  await say(page, "What does my notice ask?");
  await expect(page.locator("#ns-msgs")).toContainText("The notice asks for 80 hours.");
  expect(seen.fromBrowser.filter((r) => r.method === "POST")).toHaveLength(1);
  expect(seen.fromBrowser.every((r) => r.authorization === undefined)).toBe(true);
  expect(seen.upstream[0].authorization).toBe(`Bearer ${UPSTREAM_CREDENTIAL}`);
  expect(seen.upstream[0].body.model).toBe("alibaba/qwen3.8-flash");
  await context.close();
});

for (const lang of /** @type {const} */ (["en", "es"])) {
  test(`${lang}: the assistant asks for a statement: the dialog says what the page's own button says, nothing is sent until Send, Escape and Cancel send nothing`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: PHONE, locale: lang });
    const page = await context.newPage();
    await freeAssistant(page, asksFor("website_request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" }));
    const requests = await open(page, lang);
    await toGap(page);
    const before = asked(requests);

    // The page's own button asks first, in a card. Read what it says, then cancel it.
    await go(page, "statements");
    await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
    const card = page.locator("#gap-consent .consent");
    await expect(card).toBeVisible();
    const buttonFacts = await facts(card);
    await card.locator(".btn").nth(1).click();
    expect(Object.keys(buttonFacts)).toHaveLength(3);

    // The assistant asks for the same thing. The dialog opens, in the page's language, with the same three facts.
    await say(page, lang === "en" ? "Please ask Northgate for my statement." : "Pida a Northgate mi constancia.");
    const dialog = page.locator(DIALOG);
    await expect(dialog).toBeVisible();
    await expect(page.locator(`${DIALOG} h2`)).toHaveText(lang === "en" ? "Ask this organization for a signed statement?" : /constancia firmada/);
    expect(await facts(dialog)).toEqual(buttonFacts);
    expect(asked(requests), "nothing is sent while the dialog is open").toBe(before);
    await page.screenshot({ path: `${SHOTS}assistant-dialog-${lang}-phone.png` });

    // Escape cancels. Nothing was sent, focus is back in the chat, and the model is told it was declined.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(asked(requests)).toBe(before);
    await expect(page.locator("#agent-app :focus")).toHaveCount(1);
    await expect(page.locator("#ns-msgs")).toContainText("Done.");

    // Cancel does the same.
    await say(page, "Try again.");
    await expect(dialog).toBeVisible();
    await dialog.locator(".assistant-decline").click();
    await expect(dialog).toHaveCount(0);
    expect(asked(requests)).toBe(before);
    await expect(page.locator("#cards .card")).toHaveCount(0);
    await expect(page.locator("#agent-app :focus")).toHaveCount(1);

    // Send: only now does the request go, and the card appears on the page.
    await say(page, "Once more, please.");
    await expect(dialog).toBeVisible();
    expect(asked(requests)).toBe(before);
    await dialog.locator("button").first().click();
    await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
    expect(asked(requests)).toBeGreaterThan(before);
    // Looked at after the turn has ended and the page has checked the new statement, not while either still runs:
    // the page's own busy state must not switch off the chat's button and drop focus to the top of the page.
    await expect(page.locator("#ns-send")).toHaveText(lang === "en" ? "Send" : "Enviar");
    await expect(page.locator(".ns-arole").first()).toHaveText(lang === "en" ? "your assistant" : "su asistente");
    await expect(page.locator("body.is-busy")).toHaveCount(0);
    await expect(page.locator("#agent-app :focus")).toHaveCount(1);
    await context.close();
  });
}

test("the receipt request counts only the statements that count: one good statement and a counterfeit say (1) on the page's card and in the assistant's dialog", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await freeAssistant(page, asksFor("website_submit_verification", {}));
  await open(page, "en");
  await toGap(page);
  await go(page, "statements");
  await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
  await page.locator("#paste-box summary").click();
  await page.locator("#paste-example").click();
  await expect(page.locator('#cards .card[data-state="not_recognized"]')).toHaveCount(1);
  await expect(page.locator("#cards .card")).toHaveCount(2);
  await go(page, "report");
  await page.locator("#form-fill").scrollIntoViewIfNeeded();
  await page.locator("#form-fill").click();
  await expect(page.locator("#form-paper")).not.toBeEmpty();
  // The page's own button asks first. Its card counts one fingerprint, for the one statement that counts.
  await page.locator("#form-submit").click();
  const card = page.locator("#receipt-consent .consent");
  await expect(card).toBeVisible();
  const cardFacts = await facts(card);
  expect(cardFacts.Sends).toMatch(/\(1\)/);
  await card.locator(".btn").nth(1).click();
  // The assistant's dialog says the same.
  await say(page, "Please send the receipt request.");
  const dialog = page.locator(DIALOG);
  await expect(dialog).toBeVisible();
  const dialogFacts = await facts(dialog);
  expect(dialogFacts.Sends).toMatch(/\(1\)/);
  expect(dialogFacts).toEqual(cardFacts);
  await page.keyboard.press("Escape");
  await expect(page.locator("#receipt")).toBeHidden();
  await context.close();
});

test("the assistant saving the member's name opens a dialog that says it saves on this device and sends nothing, and nothing is saved on Cancel", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await freeAssistant(page, asksFor("website_vault_write", { field: "legal_name", value: "Maria Alvarez" }));
  const requests = await open(page, "en");
  await say(page, "My name is Maria Alvarez. Please save it.");
  const dialog = page.locator(DIALOG);
  await expect(dialog).toBeVisible();
  await expect(page.locator(`${DIALOG} h2`)).toHaveText("Save this on this device?");
  const shown = await facts(dialog);
  expect(shown.To).toMatch(/This device only/);
  expect(shown.Sends).toMatch(/Nothing/);
  expect(shown.Saves).toMatch(/Maria Alvarez/);
  const outside = requests.length;
  await dialog.locator(".assistant-decline").click();
  await expect(dialog).toHaveCount(0);
  const savedName = () => page.evaluate(async () => (await (await import("/session.js")).getSession()).wallet.vault.get("legal_name") ?? null);
  expect(await savedName(), "declined: nothing saved").toBeNull();
  expect(requests.slice(outside).filter((r) => !r.includes(PROXY_ORIGIN))).toEqual([]);
  await say(page, "Please save it.");
  await expect(dialog).toBeVisible();
  await dialog.locator("button").first().click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#ns-msgs")).toContainText("Done.");
  expect(await savedName(), "confirmed: saved on this device").toBe("Maria Alvarez");
  await context.close();
});

test("a consent card for a tool call shows the full address, the tool and the exact arguments, and offers no Always allow", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await open(page, "en");
  await openChat(page);
  const answer = page.evaluate(async () => {
    const { AssistantMount } = await import("/site.js");
    return AssistantMount.engine.requestConsent({
      kind: "mcp", phase: "call", peerLabel: "Destination service", peerOrigin: "mcp.example.org",
      url: "https://mcp.example.org/v2/mcp", tool: "save_note", argsText: JSON.stringify({ note: "hello", id: 7 }), noRemember: true,
      requestText: "hello", est: { totalTokens: 0, costText: null },
    });
  });
  const card = page.locator("#ns-msgs .ns-consent").last();
  await expect(card).toBeVisible();
  await expect(card).toContainText("https://mcp.example.org/v2/mcp");
  await expect(card).toContainText("save_note");
  await expect(card).toContainText('{"note":"hello","id":7}');
  await expect(card.getByRole("button", { name: /Always allow/ })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Allow", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Decline" }).click();
  expect(await answer).toBe("decline");
  await context.close();
});

test("when the free server cannot be reached the page says so, in the banner and in the chat, and the rest of the page still works", async ({ browser }) => {
  for (const [lang, banner, chat] of /** @type {const} */ ([["en", /could not be reached/i, /free assistant could not be reached/i], ["es", /No se pudo llegar al servidor/i, /free assistant could not be reached/i]])) {
    const context = await browser.newContext({ viewport: PHONE, locale: lang });
    const page = await context.newPage();
    await freeAssistant(page, () => ({ content: "never" }), { down: true });
    await open(page, lang);
    await say(page, "hello");
    await expect(page.locator("#inference-banner")).toBeVisible();
    await expect(page.locator("#inference-text")).toHaveText(banner);
    await expect(page.locator("#ns-msgs")).toContainText(chat);
    await go(page, "today");
    await page.locator("#notice-sample").click();
    await expect(page.locator("#today-body")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}assistant-unreachable-${lang}-phone.png` });
    await context.close();
  }
});

test("when the free assistant reaches its monthly limit the banner and the chat both say so, and point to the member's own key", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await freeAssistant(page, () => ({ content: "never" }), { env: { MONTHLY_CAP_TOKENS: "10" } });
  await open(page, "en");
  await say(page, "hello");
  await expect(page.locator("#inference-text")).toHaveText(/monthly limit/i);
  await expect(page.locator("#ns-msgs")).toContainText(/monthly limit[\s\S]*own AI key/i);
  await context.close();
});

test("when this connection's daily budget is used up the banner and the chat say today, not the month, and point to the member's own key", async ({ browser }) => {
  for (const [lang, banner] of /** @type {const} */ ([["en", /today's limit for your connection[\s\S]*your own AI key/i], ["es", /límite de hoy para su conexión[\s\S]*clave de IA/i]])) {
    const context = await browser.newContext({ viewport: PHONE, locale: lang });
    const page = await context.newPage();
    await open(page, lang);
    const seen = await freeAssistant(page, () => ({ content: "never" }), { env: { IP_DAILY_CAP_TOKENS: "10" } });
    await say(page, "Can you help?");
    await expect(page.locator("#inference-text")).toHaveText(banner);
    await expect(page.locator("#ns-msgs")).toContainText(/today's limit for your connection[\s\S]*your own AI key/i);
    expect(seen.upstream).toEqual([]);
    await context.close();
  }
});

test("a member's own key goes to the own-key route and never to the free server", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  const seen = await freeAssistant(page, () => ({ content: "never" }));
  /** @type {Array<{ method: string, url: string, authorization: string | undefined }>} */
  const own = [];
  const cors = { "access-control-allow-origin": PAGE, "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" };
  await page.route("https://api.otari.ai/**", async (route) => {
    const request = route.request();
    own.push({ method: request.method(), url: request.url(), authorization: (await request.allHeaders()).authorization });
    if (request.method() !== "POST") {
      await route.fulfill({ status: request.method() === "OPTIONS" ? 204 : 404, headers: cors, body: "" });
      return;
    }
    const chunk = { model: "alibaba/qwen3.8-flash", choices: [{ delta: { content: "From the member's own provider." }, finish_reason: "stop" }] };
    await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` });
  });
  await open(page, "en");
  // The member opens the settings, pastes a key (a made-up one) and saves: the page reloads with it.
  await openChat(page);
  await page.locator(".ns-settings").first().evaluate((el) => { /** @type {HTMLDetailsElement} */ (el).open = true; });
  await go(page, "ask");
  await page.locator("#ns-key").fill("member-own-test-credential-1234");
  await page.locator("#ns-apply").click();
  await expect(page.locator("#ns-in-use")).toContainText(/key ending/i);
  await say(page, "hello");
  await expect(page.locator("#ns-msgs")).toContainText("From the member's own provider.");
  const chats = own.filter((r) => r.method === "POST" && r.url.endsWith("/chat/completions"));
  expect(chats).toHaveLength(1);
  expect(chats[0].authorization).toBe("Bearer member-own-test-credential-1234");
  // The free server saw nothing at all after the key was saved, and never a credential.
  expect(seen.fromBrowser.filter((r) => r.method === "POST")).toHaveLength(0);
  expect(seen.fromBrowser.every((r) => r.authorization === undefined)).toBe(true);
  await context.close();
});
