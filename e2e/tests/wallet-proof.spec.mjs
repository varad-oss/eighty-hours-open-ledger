// The proof page in a real browser: what it lists comes from what this tab really did. The free assistant is the real
// proxy handler in front of a script (no model is called), and the drills run the runtime's own checks against the
// counterfeit test site on this machine. Run: pnpm e2e
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { WORLD } from "../../scripts/world-config.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { NOW, startWalletWorld } from "../support/wallet-world.mjs";
import { go, openProof } from "../support/walk.mjs";

const SHOTS = fileURLToPath(new URL("../../docs/screenshots/proof/", import.meta.url));
const PAGE = WORLD.wallet.origin;
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 900 };
const LOG_KEY = "hw-netlog-v1";
const FAKE_KEY = "sk-test-FAKE-KEY-NOT-REAL-7777";
const SENTINEL = "PRIVATE-CHAT-SENTINEL";

/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeEach(async () => {
  await mkdir(SHOTS, { recursive: true });
  world = await startWalletWorld({ now: () => NOW, withHub: true });
});
test.afterEach(async () => {
  await world.close();
});

/** @param {import("@playwright/test").Page} page - The page. @param {"en" | "es"} [lang] - The browser's language. */
async function open(page, lang = "en") {
  await page.clock.setFixedTime(NOW);
  await page.addInitScript((l) => {
    Object.defineProperty(navigator, "language", { get: () => l });
  }, lang);
  await page.goto(`${PAGE}/app.html`);
  await expect(page.locator("#hours-num")).toHaveText("0");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "");
}

/** @param {import("@playwright/test").Page} page - The wallet. @returns {Promise<void>} The proof page is showing, in this tab. */
async function toProof(page) {
  await openProof(page);
  await expect(page.locator("#proof-router dl")).toBeVisible();
}

/** @param {import("@playwright/test").Page} page - The page. @returns {Promise<any[]>} The stored log's entries. */
const logOf = (page) => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? '{"entries":[]}').entries, LOG_KEY);

/** @param {import("@playwright/test").Page} page - The page. @param {string} text - A chat message. */
async function say(page, text) {
  await go(page, "ask");
  await page.locator("#ns-input").fill(text);
  await page.locator("#ns-send").click();
}

/** A script that goes down to the Northgate pantry's assistant and then answers. */
function consultsNorthgate(body) {
  if (body.messages.at(-1)?.role === "tool") {
    return { content: "Northgate answered." };
  }
  const offered = (body.tools ?? []).map((t) => t.function.name);
  for (const name of ["northgate_pantry", "evidence_finder"]) {
    if (offered.includes(name)) {
      return { tool: { name, arguments: { request: "What counts as volunteering here?" } } };
    }
  }
  return { content: "Volunteering counts when a coordinator confirms it." };
}

/** @param {import("@playwright/test").Page} page - The page. Everything a member can do, with the buttons and the chat. */
async function fullRun(page) {
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await page.locator("#state-consent .btn.primary").click();
  await expect(page.locator("#state-result")).toBeVisible();
  await page.locator("#ex-demo").click();
  await page.locator("#ex-ask").click();
  await page.locator("#ex-consent .btn.primary").click();
  await expect(page.locator("#ex-result")).toBeVisible();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  for (const [index, network] of ["northgate_pantry", "riverside_kitchen"].entries()) {
    await page.locator(`fieldset[data-network="${network}"] .btn.primary`).click();
    await page.locator("#gap-consent .btn.primary").click();
    await expect(page.locator("#cards .card.is-counted")).toHaveCount(index + 1);
  }
  await go(page, "report");
  await page.locator("#form-fill").click();
  await page.locator("#form-submit").click();
  await page.locator("#receipt-consent .btn.primary").click();
  await expect(page.locator("#receipt")).toBeVisible();
  await say(page, `${SENTINEL}: ask Northgate what counts`);
  await go(page, "ask");
  await page.locator("#ns-msgs .ns-consent button[data-d=allow]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });
}

test("every origin the browser contacts from the wallet is in the log, and nothing personal is", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  /** @type {Array<{ url: string, type: string, method: string }>} */
  const requests = [];
  page.on("request", (r) => requests.push({ url: r.url(), type: r.resourceType(), method: r.method() }));
  await freeAssistant(page, consultsNorthgate);
  await open(page);
  await fullRun(page);
  // A link to the state's check page: the browser contacts that site when the member opens it.
  await go(page, "report");
  await page.locator("#qr-list details summary").first().click();
  const [checkPage] = await Promise.all([context.waitForEvent("page"), page.locator("#qr-list a").first().click()]);
  await checkPage.close();

  const log = await logOf(page);
  const origins = new Set(log.filter((e) => e.type !== "ask").map((e) => e.origin));
  const contacted = requests.filter((r) => /^https?:/.test(r.url));
  expect(contacted.length).toBeGreaterThan(20);
  for (const r of contacted.filter((r) => new URL(r.url).origin !== PAGE)) {
    expect(origins, `${r.method} ${r.url} was not logged`).toContain(new URL(r.url).origin);
  }
  for (const r of contacted.filter((r) => r.type === "fetch" || r.type === "xhr")) {
    const url = new URL(r.url);
    expect(log.some((e) => e.type === "request" && e.origin === url.origin && e.path === url.pathname && e.method === r.method), `${r.method} ${r.url} was not logged`).toBe(true);
  }
  for (const why of ["chat", "state_lookup", "issue", "receipt", "manifest", "network", "keys", "anchors", "rules", "form"]) {
    expect(log.map((e) => e.why), why).toContain(why);
  }
  expect(log.filter((e) => e.type === "ask").map((e) => [e.kind, e.who, e.answer])).toEqual([
    ["state", "page", "yes"], ["exemption", "page", "yes"], ["issuer", "page", "yes"], ["issuer", "page", "yes"], ["receipt", "page", "yes"], ["partner", "assistant", "yes"],
  ]);

  // Names and destinations only. The fingerprints and times are the two values allowed; take them out before looking.
  const secrets = await page.evaluate(() => new Promise((resolve) => {
    const open = indexedDB.open("hours-wallet");
    open.onsuccess = () => {
      const get = open.result.transaction("vault").objectStore("vault").get("record");
      get.onsuccess = () => resolve([get.result.member_secret, ...get.result.statements.map((s) => s.salt), ...get.result.statements.map((s) => s.bundle.sig)]);
    };
  }));
  expect(secrets.filter(Boolean).length).toBeGreaterThanOrEqual(5);
  const kept = await page.evaluate((key) => sessionStorage.getItem(key), LOG_KEY);
  const names = String(kept).replace(/"commitment":"[0-9a-f]{64}"/g, "").replace(/"at":\d+/g, "");
  for (const value of ["4821", "7305", "5139", "0041873", "JNP", "Maria", "maria", "Alvarez", SENTINEL, "80 hours", "Respond by", "volunteering", ...secrets.filter(Boolean)]) {
    expect(names, `the log holds ${value}`).not.toContain(value);
  }
  await context.close();
});

test("the panel names the router host and only whether a key is set, never the key", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  // The member's own provider, stood in for here.
  let sentWithKey = 0;
  await page.route("https://api.otari.ai/**", async (route) => {
    sentWithKey += (await route.request().allHeaders()).authorization === `Bearer ${FAKE_KEY}` ? 1 : 0;
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "access-control-allow-origin": PAGE }, body: 'data: {"choices":[{"delta":{"content":"Stand-in answer."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' });
  });
  await freeAssistant(page, () => ({ content: "never" }));
  await open(page);
  await toProof(page);
  await expect(page.locator("#proof-router")).toContainText("ohl-wallet-proxy.example.workers.dev");
  await expect(page.locator("#proof-router")).toContainText("Free assistant");
  await expect(page.locator("#proof-router")).toContainText("No key is set");
  await expect(page.locator("#proof-router")).toContainText("not deployed");

  await page.evaluate((key) => {
    sessionStorage.setItem("nsweb-byok-tab-key", key);
    sessionStorage.setItem("nsweb-byok-router", "https://api.otari.ai/api/v1");
    sessionStorage.setItem("nsweb-byok-model", "");
  }, FAKE_KEY);
  await page.goto(`${PAGE}/app.html`);
  await say(page, "hello");
  await expect(page.locator("#ns-msgs")).toContainText("Stand-in answer.");
  expect(sentWithKey).toBe(1);
  await toProof(page);
  await expect(page.locator("#proof-router")).toContainText("api.otari.ai");
  await expect(page.locator("#proof-router")).toContainText("Your own provider");
  await expect(page.locator("#proof-router")).toContainText("A key is set");
  const chat = page.locator("#proof-requests .entry").filter({ hasText: "api.otari.ai" }).filter({ hasText: "/chat/completions" });
  await expect(chat.first()).toContainText("with your key");
  const everything = (await page.content()) + (await page.locator("body").innerText()) + String(await page.evaluate((key) => sessionStorage.getItem(key), LOG_KEY));
  for (const part of [FAKE_KEY, FAKE_KEY.slice(-8), "NOT-REAL"]) {
    expect(everything).not.toContain(part);
  }
  await context.close();
});

test("an organization's four fields are shown by name, never the code; the local echo is labelled and may be absent", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await open(page);
  await toProof(page);
  await expect(page.locator("#proof-received")).toContainText("No organization has been asked");
  await page.goto(`${PAGE}/app.html`);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
  await toProof(page);
  const got = page.locator("#proof-received .received");
  await expect(got).toHaveCount(1);
  await expect(got.locator("dt")).toHaveText(["roster_id", "code", "period", "subject_commitment"]);
  await expect(got.locator("dd").nth(0)).toHaveText("shown to the pantry only");
  await expect(got.locator("dd").nth(1)).toHaveText("never shown");
  await expect(got.locator("dd").nth(2)).toHaveText("2026-10-01 / 2026-10-31");
  await expect(got.locator("dd").nth(3)).toHaveText(/^[0-9a-f]{64}$/);
  const commitment = await got.locator("dd").nth(3).innerText();
  await expect(got).toContainText("Not sent: your name, your case number, the text of your notice, your income");
  await expect(page.locator("#proof-received")).not.toContainText("only the commitment");

  await got.locator("button").click();
  const echo = got.locator(".echo");
  await expect(echo).toContainText("local demo");
  await expect(echo).toContainText("roster_id, code, period, subject_commitment");
  await expect(echo).toContainText("matches");
  const shown = (await page.locator("body").innerText()).replaceAll(commitment, "");
  for (const value of ["4821", "maria-alvarez-ng", "JNP-2026", "Maria Alvarez"]) {
    expect(shown).not.toContain(value);
  }
  // An organization that does not repeat requests (a hosted one) is a normal state, said plainly.
  await page.route("**/northgate/debug/last-request", (route) => route.fulfill({ status: 404, headers: { "access-control-allow-origin": PAGE }, body: '{"error":"not_found"}' }));
  await got.locator("button").click();
  await expect(got.locator(".echo")).toContainText("not repeating requests");
  await context.close();
});

test("a declined consent is listed as declined, and no request for it was made", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  /** @type {string[]} */
  const posts = [];
  page.on("request", (r) => r.method() === "POST" && posts.push(r.url()));
  await open(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await page.locator("#state-consent .btn:not(.primary)").click();
  await toProof(page);
  const ask = page.locator("#proof-asks .entry");
  await expect(ask).toHaveCount(1);
  await expect(ask).toContainText("127.0.0.1:8086");
  await expect(ask).toContainText("Declined");
  expect((await logOf(page)).filter((e) => e.why === "state_lookup" || e.origin === "http://127.0.0.1:8086")).toEqual([]);
  expect(posts).toEqual([]);
  await expect(page.locator("#proof-requests")).not.toContainText("127.0.0.1:8086");
  await context.close();
});

test("the assistant's dialog, declined, is listed too", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await freeAssistant(page, (body) => (body.messages.at(-1)?.role === "tool" ? { content: "Done." } : { tool: { name: "website_fetch_state_records", arguments: {} } }));
  await open(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await say(page, "ask the state");
  await page.locator("dialog.assistant-review .assistant-decline").click();
  await expect(page.locator("#ns-msgs")).toContainText("Done.");
  await toProof(page);
  await expect(page.locator("#proof-asks .entry")).toContainText("The assistant asked");
  await expect(page.locator("#proof-asks .entry")).toContainText("Declined");
  expect((await logOf(page)).filter((e) => e.why === "state_lookup")).toEqual([]);
  await context.close();
});

test("what may go to a partner is read from the wallet's network: the review month only, with its real value", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await open(page);
  await toProof(page);
  const sly = page.locator("#proof-sly");
  await expect(sly.locator(".sent-now")).toContainText("Nothing: no notice has been read yet.");
  await page.goto(`${PAGE}/app.html`);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await toProof(page);
  await expect(sly.locator(".allowed")).toContainText("review_month");
  await expect(sly.locator(".sent-now")).toContainText("review_month = 2026-10");
  for (const field of ["legal_name", "case_ref", "notice", "member_secret", "statements", "state_records", "http_headers"]) {
    await expect(sly.locator(".withheld li").filter({ hasText: new RegExp(`^${field}\\b`) })).toHaveCount(1);
  }
  await expect(sly).toContainText("http://127.0.0.1:8082/northgate_pantry");
  await expect(sly).toContainText("leaves it empty");
  await context.close();
});

test("each error drill shows the runtime's own reason, by keyboard", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  /** @type {string[]} */
  const toRouter = [];
  page.on("request", (r) => /chat\/completions/.test(r.url()) && toRouter.push(r.url()));
  await open(page);
  await toProof(page);
  await expect(page.locator("#proof-drills")).toContainText("A script stands in for the AI model");
  const expected = {
    invalid: /failed validation: Agent 'hub_desk' references missing tool 'verification_desk'/,
    cycle: /already visited in this request/,
    limit: /that network was already consulted for this query/,
    denied: /Policy: 127\.0\.0\.1:8085 is not in hours_wallet's allowed_peers/,
  };
  for (const [name, reason] of Object.entries(expected)) {
    const drill = page.locator(`#drill-${name}`);
    await drill.locator("button.run").focus();
    await page.keyboard.press("Enter");
    // Answer each consent card the runtime raises, until the result is shown.
    const result = drill.locator(".result[data-outcome]");
    for (let i = 0; i < 3; i += 1) {
      await expect(drill.locator(".consent").or(result).first()).toBeVisible();
      if (await result.isVisible()) break;
      await expect(drill.locator(".consent")).toContainText("127.0.0.1:8085");
      await drill.locator(".consent button.allow").focus();
      await page.keyboard.press("Enter");
    }
    await expect(result).toHaveAttribute("data-outcome", "refused");
    await expect(result).toContainText(reason);
  }
  expect(toRouter).toEqual([]);

  // A declined card, and a site that cannot be reached, are never dressed up as a refusal.
  const invalid = page.locator("#drill-invalid");
  await invalid.locator("button.run").click();
  await invalid.locator(".consent button.decline").click();
  await expect(invalid.locator(".result")).toHaveAttribute("data-outcome", "declined");
  await page.route("http://127.0.0.1:8085/**", (route) => route.abort("connectionrefused"));
  await invalid.locator("button.run").click();
  await invalid.locator(".consent button.allow").click();
  await expect(invalid.locator(".result")).toHaveAttribute("data-outcome", "unreachable");
  await expect(invalid.locator(".result")).toContainText("127.0.0.1:8085 could not be reached");
  await page.screenshot({ path: `${SHOTS}drills-phone.png`, fullPage: true });
  await context.close();
});

test("delete my data and keys clears the log", async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await open(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await page.locator("#state-consent .btn.primary").click();
  await expect(page.locator("#state-result")).toBeVisible();
  expect((await logOf(page)).some((e) => e.type === "ask")).toBe(true);
  await go(page, "data");
  await page.locator("#delete-start").click();
  await page.locator("#delete-yes").click();
  await expect(page.locator("#delete-msg")).toContainText("Everything was deleted");
  const after = await logOf(page);
  expect(after.filter((e) => e.type === "ask" || e.method === "POST" || e.origin === "http://127.0.0.1:8086")).toEqual([]);
  await toProof(page);
  await expect(page.locator("#proof-asks")).toContainText("You have not been asked anything");
  await context.close();
});

for (const [lang, scheme] of /** @type {const} */ ([["en", "light"], ["es", "dark"]])) {
  // One world per test: the pantry ties a volunteer record to the first fingerprint it sees.
  for (const [size, viewport] of /** @type {const} */ ([["phone", PHONE], ["desktop", DESKTOP]])) {
    test(`${lang}, ${size}: the whole panel fits the screen, in the member's language`, async ({ browser }) => {
      const context = await browser.newContext({ viewport, colorScheme: scheme });
      const page = await context.newPage();
      /** @type {string[]} */
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await freeAssistant(page, consultsNorthgate);
      await open(page, lang);
      await go(page, "today");
      await page.locator("#notice-sample").click();
      await go(page, "exemptions");
      await page.locator("#state-ask").click();
      await page.locator("#state-consent .btn.primary").click();
      await page.locator("#ex-none").click();
      await go(page, "statements");
      await page.locator("#gap-demo").click();
      await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
      await page.locator("#gap-consent .btn.primary").click();
      await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
      await toProof(page);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      await expect(page.locator("h1")).toHaveText(lang === "en" ? "What this site sent" : "Qué envió este sitio");
      await expect(page.locator("#proof-drills h2")).toHaveText(lang === "en" ? "Error drills" : "Pruebas de errores");
      if (lang === "es") {
        const text = await page.locator("body").innerText();
        for (const english of ["What left this browser", "Declined", "never shown", "Back to your wallet", "Sends no data"]) {
          expect(text).not.toContain(english);
        }
      }
      const scroll = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      expect(scroll[0]).toBeLessThanOrEqual(scroll[1]);
      await page.screenshot({ path: `${SHOTS}proof-${lang}-${size}.png`, fullPage: true });
      expect(errors).toEqual([]);
      await context.close();
    });
  }
}
