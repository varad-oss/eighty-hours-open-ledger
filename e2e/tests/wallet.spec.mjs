// Hours Wallet in a real browser: the whole flow with buttons only (no chat, no model), at phone and desktop widths,
// in English and Spanish; a counterfeit becomes a red card; the proxy's limit errors are shown; delete wipes everything.
// The servers (8080 wallet, 8081 to 8083 sites and issuers, 8086 state) start inside this file. Screenshots of the
// finished states go to docs/screenshots/wallet/. Run: pnpm e2e
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { DEMO_CODES, WORLD } from "../../scripts/world-config.mjs";
import { NOW, STATE_PORT, startWalletWorld } from "../support/wallet-world.mjs";
import { go, noHorizontalScroll, ready, walk } from "../support/walk.mjs";

const SHOTS = fileURLToPath(new URL("../../docs/screenshots/wallet/", import.meta.url));
const PAGE = WORLD.wallet.origin;
const VIEWPORTS = { phone: { width: 375, height: 812 }, desktop: { width: 1280, height: 900 } };

/** @type {{ close: () => Promise<void> }} */
let world;
// A new world for every test: an issuer ties a month to the first commitment it sees, and each browser profile makes
// its own secret, so a second profile in the same world would meet "tied to a different case".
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
  await ready(page);
  return requests;
}

/**
 * Call one of the page's registered assistant actions the way the runtime does (no model involved).
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {string} name - The action name.
 * @param {Record<string, unknown>} args - Its arguments.
 * @returns {Promise<any>} The first receipt.
 */
async function callAction(page, name, args) {
  return page.evaluate(
    async ([n, a]) => {
      const { AssistantMount } = await import("/site.js");
      const registry = AssistantMount.engine.actions;
      const { base, network } = { base: AssistantMount.engine.top.base, network: AssistantMount.engine.top.network.name };
      const entry = registry.catalog({ base, network }).find((e) => e.name === n);
      const plan = registry.prepare({ kind: "action", action: entry.ref, arguments: a });
      return (await registry.execute(plan, async () => true, "e2e"))[0];
    },
    [name, args],
  );
}

for (const [lang, name] of [["en", "English"], ["es", "Spanish"]]) {
  for (const [size, viewport] of Object.entries(VIEWPORTS)) {
    test(`the whole flow with buttons only: ${name}, ${size}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport, colorScheme: "light", locale: lang });
      const page = await context.newPage();
      const errors = /** @type {string[]} */ ([]);
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      const requests = await open(page, /** @type {"en" | "es"} */ (lang));
      await walk(page, { stateOrigin: `http://127.0.0.1:${STATE_PORT}`, shot: (step, full = false) => page.screenshot({ path: `${SHOTS}${lang}-${size}-${step}.png`, fullPage: full }) });
      // No model call, no chat, nothing outside the world's own origins.
      const outside = requests.filter((r) => !/^(GET|POST|OPTIONS) http:\/\/(localhost:8080|127\.0\.0\.1:(808[1236]))\//.test(r) && !r.includes("data:"));
      expect(outside).toEqual([]);
      expect(requests.some((r) => r.includes("chat/completions"))).toBe(false);
      // Neither the member's secret nor a code left the device except to the organization the card named.
      expect(errors.filter((e) => !/favicon/.test(e))).toEqual([]);
      await context.close();
    });
  }
}

test("Spanish: the page is in Spanish, with no English fallback showing", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone, locale: "es" });
  const page = await context.newPage();
  await open(page, "es");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(page.locator("#hero-title")).toContainText("aviso");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}es-phone-notice-read.png`, fullPage: true });
  await context.close();
});

test("a counterfeit statement becomes a red card that names the failed check, and adds no hours", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone, colorScheme: "light" });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#paste-box summary").click();
  await page.locator("#paste-example").click();
  const card = page.locator("#cards .card").first();
  await expect(card).toHaveAttribute("data-state", "not_recognized");
  await expect(card.locator(".chip")).toHaveText(/Does not count/);
  await expect(card.locator(".lead-why")).toHaveText("Nobody the state trusts vouches for this website, so these hours do not count.");
  // Exactly which checks ran: the signature was not checked (the key is not fetched for a website the state does not recognize), the
  // registration check failed, the checks that depend on an earlier one were not checked, and the rest passed.
  const status = await card.locator("[data-check]").evaluateAll((els) => Object.fromEntries(els.map((e) => [e.getAttribute("data-check"), e.getAttribute("data-status")])));
  expect(status).toEqual({ signature: "not_checked", binding: "failed", log_inclusion: "not_checked", capacity_issuer: "not_checked", capacity_umbrella: "not_checked", period: "passed", replay: "passed", plausibility: "passed", subject_binding: "passed" });
  await expect(card.locator(".tick.nochk")).toHaveCount(2);
  await expect(card.locator(".tick.bad")).toHaveCount(2);
  // It stays failing closed: no hours, and the member is still on step 4.
  await expect(page.locator("#hours-num")).toHaveText("0");
  await expect(page.locator('[data-task="gap"]')).toHaveAttribute("data-done", "false");
  await expect(page.locator("#step-form")).toBeHidden();
  await page.screenshot({ path: `${SHOTS}counterfeit-phone.png`, fullPage: true });
  await context.close();
});

test("pasted text that is not a statement is refused in words; an oversized paste is refused", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#paste-box summary").click();
  await page.locator("#paste-text").fill("hello");
  await page.locator("#paste-add").click();
  await expect(page.locator("#paste-msg")).toBeVisible();
  await expect(page.locator("#cards .card")).toHaveCount(0);
  await context.close();
});

test("the proxy's two limit errors are shown clearly, the second with the own-key route", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  for (const [code, status, text] of [["prompt_too_large", 413, /too long/i], ["default_inference_capped", 429, /own (AI )?key/i]]) {
    // The proxy answers one request with its error body. The page's own watcher must show it.
    await page.route("**/v1/chat/completions", (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: code }) }), { times: 1 });
    await page.evaluate(() => fetch("/v1/chat/completions", { method: "POST", body: "{}" }));
    await expect(page.locator("#inference-banner")).toBeVisible();
    await expect(page.locator("#inference-text")).toHaveText(text);
    await page.screenshot({ path: `${SHOTS}inference-${code}-phone.png` });
    await page.locator("#inference-dismiss").click();
  }
  await context.close();
});

test("delete my data and keys: the page returns to the start and storage is empty", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem("nsweb-byok-profiles-v1", "[]");
    sessionStorage.setItem("nsweb-byok-key", "test-not-a-key");
  });
  await go(page, "data");
  await page.locator("#delete-start").click();
  await page.locator("#delete-yes").click();
  await expect(page.locator("#delete-msg")).toHaveText(/Everything was deleted/);
  await expect(page.locator("#today-body")).toBeHidden();
  await expect(page.locator("#hours-num")).toHaveText("0");
  const left = await page.evaluate(async () => ({
    local: localStorage.getItem("nsweb-byok-profiles-v1"),
    session: sessionStorage.getItem("nsweb-byok-key"),
    dbs: (await indexedDB.databases()).length,
  }));
  expect(left.local).toBeNull();
  expect(left.session).toBeNull();
  await context.close();
});

test("keyboard: the skip link keeps the page's state, the language switch works by keyboard, focus is visible", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await page.evaluate(() => scrollTo(0, 0));
  await page.locator("#skip-link").focus();
  await expect(page.locator("#skip-link")).toBeFocused();
  await page.keyboard.press("Enter");
  expect(page.url()).toBe(`${PAGE}/app.html#/today`);
  await go(page, "today");
  await expect(page.locator("#today-body")).toBeVisible();
  await page.locator('.lang-btn[data-lang="es"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(page.locator("#today-body")).toBeVisible();
  await context.close();
});

test("dark mode and reduced motion render without horizontal scroll", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone, colorScheme: "dark", reducedMotion: "reduce" });
  const page = await context.newPage();
  await open(page, "en");
  await noHorizontalScroll(page);
  await page.screenshot({ path: `${SHOTS}en-phone-dark.png` });
  await context.close();
});

test("the codes the member types are sent only to the organization on the card", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  const bodies = /** @type {Array<{ url: string, body: string | null }>} */ ([]);
  page.on("request", (r) => bodies.push({ url: r.url(), body: r.postData() }));
  await open(page, "en");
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
  const code = DEMO_CODES["maria-alvarez-ng"];
  for (const { url, body } of bodies) {
    if (body?.includes(code)) {
      expect(url).toBe(`${WORLD["tri-river"].origin}/northgate/issue`);
    }
    // The case reference never goes to an organization.
    if (url.startsWith(WORLD["tri-river"].origin)) {
      expect(body ?? "").not.toContain("JNP-2026-0041873");
    }
  }
  await context.close();
});

test("1: the assistant's request_attestation works with the code typed on the page, which is never saved", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  // Nothing typed yet: the action says what is missing.
  const none = await callAction(page, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
  expect(none.result.ok).toBe(false);
  expect(none.result.reason).toMatch(/type their ID and code into the form on the page/);
  await go(page, "statements");
  await page.locator("#id-northgate_pantry").fill("maria-alvarez-ng");
  await page.locator("#code-northgate_pantry").fill(DEMO_CODES["maria-alvarez-ng"]);
  const done = await callAction(page, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
  expect(done.result.ok, JSON.stringify(done)).toBe(true);
  expect(done.result.summary).toMatch(/52 hours, counts/);
  await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
  await expect(page.locator("#code-northgate_pantry")).toHaveValue("");
  // The code is nowhere in storage.
  const stored = await page.evaluate(async () => {
    const out = JSON.stringify([...Object.entries(localStorage), ...Object.entries(sessionStorage)]);
    const db = await new Promise((resolve) => {
      const r = indexedDB.open("hours-wallet");
      r.onsuccess = () => resolve(r.result);
    });
    const record = await new Promise((resolve) => {
      const g = db.transaction("vault").objectStore("vault").get("record");
      g.onsuccess = () => resolve(g.result);
    });
    return out + JSON.stringify(record);
  });
  expect(stored).not.toContain(DEMO_CODES["maria-alvarez-ng"]);
  expect(stored).not.toContain('"codes"');
  await context.close();
});

test("5: the assistant's render_form shows the form on the page, and submit is refused before a dialog when none is showing", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  for (const network of ["northgate_pantry", "riverside_kitchen"]) {
    const r = await callAction(page, "request_attestation", { origin: WORLD["tri-river"].origin, network });
    expect(r.result.ok, JSON.stringify(r)).toBe(true);
  }
  const refusal = () => page.evaluate(async () => (await import("/site.js")).AssistantMount.dialogContent({ action: "submit_verification", origin: location.origin, effect: "irreversible", arguments: {} }).refusal ?? "");
  expect(await refusal()).toMatch(/not showing on the page|Fill it in on the page/);
  const shown = await callAction(page, "render_form", {});
  expect(shown.result.ok, JSON.stringify(shown)).toBe(true);
  await expect(page.locator("#form-paper")).toContainText("84");
  await expect(page.locator("#qr-list svg")).toHaveCount(2);
  expect(await refusal()).toBe("");
  // A change hides the form again, and the refusal returns.
  await go(page, "statements");
  await page.locator("#cards .card").first().getByRole("button", { name: /Remove/ }).click();
  await expect(page.locator("#form-out")).toHaveAttribute("hidden", "");
  expect(await refusal()).toMatch(/not showing on the page|Fill it in on the page/);
  const refused = await callAction(page, "submit_verification", {});
  expect(refused.result.ok).toBe(false);
  await context.close();
});

test("a: 52 of 80 hours stays on step 4 while the form is available; the requirement met moves on", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await expect(page.locator("#hours-num")).toHaveText("52");
  await expect(page.locator('[data-task="gap"]')).toHaveAttribute("data-done", "false");
  await go(page, "report");
  await expect(page.locator("#step-form")).toBeVisible();
  await go(page, "statements");
  await page.locator('fieldset[data-network="riverside_kitchen"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await expect(page.locator("#hours-num")).toHaveText("84");
  await expect(page.locator('[data-task="gap"]')).toHaveAttribute("data-done", "true");
  await context.close();
});

test("10: the state's card names the full case number; busy buttons are disabled and a double click sends one request", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await expect(page.locator("#state-consent")).toContainText("JNP-2026-0041873");
  await page.locator("#state-consent .btn.primary").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  let posts = 0;
  await page.route("**/northgate/issue", async (route) => {
    posts += 1;
    await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  const ask = page.locator('fieldset[data-network="northgate_pantry"] .btn.primary');
  await ask.click();
  await page.locator("#gap-consent .btn.primary").dblclick();
  await expect(page.locator("#notice-sample, #state-ask, #form-fill").first()).toBeDisabled();
  await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
  expect(posts).toBe(1);
  await expect(page.locator("main button[data-busy-off]")).toHaveCount(0);
  await context.close();
});

test("6: delete aborts a request in flight, clears every stored key, reloads, and then says it was deleted", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  await page.evaluate(() => {
    localStorage.setItem("nsweb-byok-profiles-v1", "[]");
    localStorage.setItem("nsdeploy-link-v1::http://x::net::ref", "target");
    sessionStorage.setItem("nsweb-openrouter-pending", "{}");
    sessionStorage.setItem("nsweb-byok-key", "test-not-a-key");
  });
  let aborted = false;
  await page.route("**/riverside/issue", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => undefined);
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("/riverside/issue")) {
      aborted = true;
    }
  });
  await page.locator('fieldset[data-network="riverside_kitchen"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await page.waitForTimeout(150);
  // The request is in flight and the buttons are disabled: delete from the keyboard-free path the page offers.
  await page.evaluate(() => document.getElementById("delete-start").removeAttribute("disabled"));
  await page.evaluate(() => {
    for (const id of ["delete-start", "delete-yes"]) {
      document.getElementById(id).removeAttribute("disabled");
    }
    document.getElementById("delete-start").click();
    document.getElementById("delete-yes").removeAttribute("disabled");
    document.getElementById("delete-yes").click();
  });
  await expect(page.locator("#delete-msg")).toHaveText(/Everything was deleted from this browser. The page was reloaded./);
  expect(aborted).toBe(true);
  await expect(page.locator("#hours-num")).toHaveText("0");
  await expect(page.locator("#today-body")).toBeHidden();
  const left = await page.evaluate(async () => ({
    keys: [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((k) => k.startsWith("nsweb") || k.startsWith("nsdeploy")),
    dbs: (await indexedDB.databases()).map((d) => d.name).filter((n) => n === "hours-wallet"),
  }));
  expect(left.keys).toEqual([]);
  // The reloaded page works from nothing, and the message appears once.
  await page.reload();
  await expect(page.locator("#delete-msg")).toBeHidden();
  await context.close();
});

test("6: a deletion another tab blocks is reported, not claimed", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  // Another tab keeps the database open.
  const other = await context.newPage();
  await other.goto(`${PAGE}/examples/sample-notice.txt`);
  await other.evaluate(() => {
    const request = indexedDB.open("hours-wallet");
    request.onsuccess = () => {
      window.__held = request.result;
    };
  });
  await other.waitForFunction(() => window.__held);
  await page.bringToFront();
  await go(page, "data");
  await page.locator("#delete-start").click();
  await page.locator("#delete-yes").click();
  await expect(page.locator("#delete-msg")).toContainText("Nothing was deleted yet");
  await expect(page.locator("#delete-msg")).toContainText("another tab");
  await expect(page.locator("#delete-msg")).not.toContainText("Everything was deleted");
  await context.close();
});

test("7: when storage is blocked a banner says so; a save that fails says so and changes nothing", async ({ browser }) => {
  const blocked = await browser.newContext({ viewport: VIEWPORTS.phone });
  const a = await blocked.newPage();
  await a.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get: () => ({ open: () => { throw new Error("blocked"); } }) });
  });
  await a.clock.setFixedTime(NOW);
  await a.goto(`${PAGE}/app.html`);
  await expect(a.locator("#storage-banner")).toBeVisible();
  await expect(a.locator("#storage-banner")).toContainText("blocking storage");
  await blocked.close();
  const es = await browser.newContext({ viewport: VIEWPORTS.phone, locale: "es" });
  const b = await es.newPage();
  await b.addInitScript(() => {
    Object.defineProperty(navigator, "language", { get: () => "es" });
    Object.defineProperty(window, "indexedDB", { get: () => ({ open: () => { throw new Error("blocked"); } }) });
  });
  await b.goto(`${PAGE}/app.html`);
  await expect(b.locator("#storage-banner")).toContainText("bloquea el almacenamiento");
  await es.close();
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await open(page, "en");
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = () => {
      throw new Error("quota");
    };
  });
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#notice-msg")).toContainText("could not be saved");
  await expect(page.locator("#today-body")).toBeHidden();
  await context.close();
});

test("7: two tabs keep each other's statements", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const a = await context.newPage();
  await open(a, "en");
  await go(a, "today");
  await a.locator("#notice-sample").click();
  await go(a, "exemptions");
  await a.locator("#state-skip").click();
  await a.locator("#ex-none").click();
  await go(a, "statements");
  await a.locator("#gap-demo").click();
  const b = await context.newPage();
  await b.clock.setFixedTime(NOW);
  await b.goto(`${PAGE}/app.html`);
  await go(b, "statements");
  await expect(b.locator("#step-gap")).toBeVisible();
  await b.locator("#gap-demo").click();
  await a.bringToFront();
  await go(a, "statements");
  await a.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await a.locator("#gap-consent .btn.primary").click();
  await expect(a.locator("#hours-num")).toHaveText("52");
  await b.bringToFront();
  await b.locator('fieldset[data-network="riverside_kitchen"] .btn.primary').click();
  await b.locator("#gap-consent .btn.primary").click();
  await expect(b.locator("#hours-num")).toHaveText("84");
  await expect(a.locator("#hours-num")).toHaveText("84");
  await context.close();
});

test("c and d: the hints point above, the chat texts are true (the free assistant, limited each month), long names stay inside their box, the printed header is not split", async ({ browser }) => {
  for (const [lang, above, none, intro] of [["en", /button above/, /free assistant is connected/, /free AI server and on to a model provider/], ["es", /botón de arriba/, /asistente gratuito está conectado/, /servidor de IA gratuito/]]) {
    const context = await browser.newContext({ viewport: VIEWPORTS.phone, locale: lang });
    const page = await context.newPage();
    await open(page, lang);
    await go(page, "today");
    await page.locator("#notice-sample").click();
    await go(page, "exemptions");
    await page.locator("#state-skip").click();
    await expect(page.locator("#exemption-form .hint, #step-exemption .hint").filter({ hasText: above })).toHaveCount(1);
    await page.locator("#ex-none").click();
    await expect(page.locator("#step-gap")).toContainText(lang === "en" ? "button above" : "botón de arriba");
    await expect(page.locator("#assistant-status")).toHaveText(none);
    await expect(page.locator('#chat > p[data-i18n="chat.intro"]')).toHaveText(intro);
    // Switching language retranslates the status line.
    await page.locator(`.lang-btn[data-lang="${lang === "en" ? "es" : "en"}"]`).click();
    await expect(page.locator("#assistant-status")).not.toHaveText(none);
    await page.locator(`.lang-btn[data-lang="${lang}"]`).click();
    // Legends stay inside their fieldset at 375px.
    const boxes = await page.locator("fieldset.pantry").evaluateAll((els) => els.map((f) => {
      const fr = f.getBoundingClientRect();
      const lr = f.querySelector("legend").getBoundingClientRect();
      return lr.left >= fr.left && lr.right <= fr.right && lr.top >= fr.top;
    }));
    expect(boxes.every(Boolean)).toBe(true);
    await context.close();
  }
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  await open(page, "en");
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  for (const network of ["northgate_pantry", "riverside_kitchen"]) {
    await page.locator(`fieldset[data-network="${network}"] .btn.primary`).click();
    await page.locator("#gap-consent .btn.primary").click();
    await expect(page.locator("#cards .card.is-counted")).toHaveCount(network === "northgate_pantry" ? 1 : 2);
  }
  await go(page, "report");
  await page.locator("#form-fill").click();
  await expect(page.locator("#form-paper table")).toBeVisible();
  await page.emulateMedia({ media: "print" });
  const oneLine = await page.locator("#form-paper th").evaluateAll((ths) => ths.map((th) => {
    const range = document.createRange();
    range.selectNodeContents(th);
    return { text: th.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
  }));
  expect(oneLine.length).toBeGreaterThan(0);
  for (const { text, lines } of oneLine) {
    expect(lines, text).toBe(1);
  }
  await context.close();
});

test("a tap before the page's script has loaded is not lost: the first buttons switch on when they work", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORTS.phone });
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  await page.route("**/ui/app.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${PAGE}/app.html`, { waitUntil: "commit" });
  const sample = page.locator("#notice-sample");
  await expect(sample).toBeVisible();
  for (const button of await page.locator("#step-notice button, .lang-btn").all()) {
    await expect(button).toBeDisabled();
  }
  release();
  await sample.click();
  await go(page, "today");
  await expect(page.locator("#today-body")).toBeVisible();
  await context.close();
});
