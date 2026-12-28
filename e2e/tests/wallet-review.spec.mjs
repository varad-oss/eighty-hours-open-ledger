// What the independent review of the assistant asked for, in a real browser: partners give answers and nothing else
// happens, the assistant's panel says what is true in the member's language, the member's key never goes to the free
// server, a partner that does not answer is reported, and direction-changing characters are named. The free assistant
// is the real proxy handler in front of a script: no model is called. Run: pnpm e2e
import { expect, test } from "@playwright/test";

import { WORLD } from "../../scripts/world-config.mjs";
import { freeAssistant, PROXY_ORIGIN } from "../support/assistant.mjs";
import { NOW, startWalletWorld } from "../support/wallet-world.mjs";

const PAGE = WORLD.wallet.origin;
const RLO = "\u202E";

/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeEach(async () => {
  world = await startWalletWorld({ now: () => NOW, withHub: false });
});
test.afterEach(async () => {
  await world.close();
});

/** @param {import("@playwright/test").Page} page - The page. */
async function open(page) {
  await page.clock.setFixedTime(NOW);
  // Any frame or dialog the page ever adds is noted, even if it is gone by the time the test looks.
  await page.addInitScript(() => {
    const added = [];
    Object.assign(window, { __added: added });
    new MutationObserver((changes) => {
      for (const node of changes.flatMap((c) => [...c.addedNodes])) {
        if (node instanceof Element) {
          added.push(...[node, ...node.querySelectorAll("iframe, dialog")].filter((el) => ["IFRAME", "DIALOG"].includes(el.tagName)).map((el) => el.tagName));
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(PAGE);
  await expect(page.locator("#progress-text")).not.toBeEmpty();
}

/** @param {import("@playwright/test").Page} page - The page. @param {string} text - A chat message. */
async function say(page, text) {
  await page.locator("details:has(#ns-input)").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator("#ns-input").fill(text);
  await page.locator("#ns-send").click();
}

/**
 * A script that goes down to one partner's assistant and brings its answer back up. The partner's script says which
 * agents it has, so the answer shows whose network ran.
 *
 * @param {string} partner - The partner's network name.
 * @param {string} [request] - What to ask it.
 */
function consults(partner, request = "What do you do?") {
  return (/** @type {any} */ body) => {
    const last = body.messages.at(-1);
    if (last?.role === "tool") {
      return { content: String(last.content) };
    }
    const offered = (body.tools ?? []).map((/** @type {any} */ t) => t.function.name);
    for (const name of [partner, "evidence_finder"]) {
      if (offered.includes(name)) {
        return { tool: { name, arguments: { request } } };
      }
    }
    return { content: `ANSWER-FROM ${offered.join(" ")}` };
  };
}

const PARTNERS = [
  { network: "juniper_coverage", origin: WORLD.juniper.origin, agent: "rules_guide" },
  { network: "northgate_pantry", origin: WORLD["tri-river"].origin, agent: "hours_clerk" },
  { network: "riverbend_health", origin: WORLD.riverbend.origin, agent: "exemption_clerk" },
];

for (const partner of PARTNERS) {
  test(`C1: consulting ${partner.network} brings back an answer with no popup, frame or window prompt`, async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    /** @type {string[]} */
    const bridge = [];
    let popups = 0;
    page.on("request", (r) => /\/bridge\/|site-actions|action-bridge/.test(r.url()) && !r.url().startsWith(PAGE) && bridge.push(r.url()));
    await freeAssistant(page, consults(partner.network));
    await open(page);
    context.on("page", () => {
      popups += 1;
    });
    await say(page, "ask the partner");
    const card = page.locator("#ns-msgs .ns-consent");
    await expect(card).toContainText(`Destination: ${partner.origin}`);
    await card.locator("button[data-d=allow]").click();
    await expect(page.locator("#ns-msgs")).toContainText(new RegExp(`ANSWER-FROM[^\\n]*${partner.agent}`), { timeout: 8000 });
    expect(popups).toBe(0);
    expect(bridge).toEqual([]);
    expect(await page.evaluate(() => /** @type {any} */ (window).__added)).toEqual([]);
    await expect(page.locator("iframe, dialog[open], [aria-modal=true]:visible")).toHaveCount(0);
    await context.close();
  });
}

test("C2: the assistant's panel says every saving or sending action is confirmed, in the page's language", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await freeAssistant(page, () => ({ content: "never" }));
  await open(page);
  const panel = page.locator(".ns-action-status");
  await expect(panel).toContainText("website actions connected");
  await expect(panel).toContainText("You confirm each action that saves or sends something before it runs.");
  await expect(panel).not.toContainText("Other actions run right away");
  await page.locator('.lang-btn[data-lang="es"]').click();
  await expect(panel).toContainText("Usted confirma cada acción que guarda o envía algo");
  await expect(panel).toContainText("acciones del sitio conectadas");
  await context.close();
});

test("C5: the member's key is never sent to the free server, even when that server's host is typed as their provider", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await freeAssistant(page, () => ({ content: "never" }));
  await page.route("https://api.otari.ai/**", (route) => route.fulfill({ status: 404, headers: { "access-control-allow-origin": PAGE }, body: "{}" }));
  // Whatever is asked of the free server's host, and with what. The address typed below has no path, so it is not
  // the address the manifest names; the page's CSP lets it through, as it is the same origin.
  /** @type {Array<{ url: string, authorization: string }>} */
  const carried = [];
  await page.route(`${PROXY_ORIGIN}/**`, async (route) => {
    const authorization = (await route.request().allHeaders()).authorization;
    if (authorization) {
      carried.push({ url: route.request().url(), authorization });
    }
    await route.fulfill({ status: 404, headers: { "access-control-allow-origin": PAGE }, body: "{}" });
  });
  await open(page);
  await page.locator("details:has(#ns-input)").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator(".ns-settings, .ns-settings-advanced").evaluateAll((all) => all.forEach((d) => d.setAttribute("open", "")));
  await page.locator("#ns-key").fill("sk-test-FAKE-KEY-NOT-REAL-5555");
  await page.locator("#ns-model").fill("some-model");
  await page.locator("#ns-router").fill(PROXY_ORIGIN);
  await page.locator("#ns-apply").click();
  await page.waitForTimeout(1500);
  await say(page, "hello");
  await expect(page.locator("#ns-msgs")).toContainText("⚠️");
  expect(carried).toEqual([]);
  await context.close();
});

test("C10: a partner that does not answer is reported to the member in the chat", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await freeAssistant(page, consults("northgate_pantry"));
  await page.route(`${WORLD["tri-river"].origin}/agent-manifest.json`, () => {});
  await open(page);
  await say(page, "ask the pantry");
  await page.locator("#ns-msgs .ns-consent button[data-d=allow]").click();
  await expect(page.locator("#ns-msgs .ns-msg", { hasText: "⚠️" })).toContainText("127.0.0.1:8082 did not respond within 8 s", { timeout: 15_000 });
  await context.close();
});

test("C11: direction-changing characters are named on consent cards and on the proof page, not obeyed", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await freeAssistant(page, consults("northgate_pantry", `hours ${RLO}for a month`));
  await open(page);
  await say(page, "ask the pantry");
  const card = page.locator("#ns-msgs .ns-consent").first();
  await expect(card).toContainText("hours [U+202E]for a month");
  expect(await card.innerText()).not.toContain(RLO);
  await card.locator("button[data-d=decline]").click();
  // The card for a tool server, drawn by the same runtime (the wallet has none of its own, so it is asked for here).
  await page.evaluate((rlo) => {
    void (/** @type {any} */ (window).__nsweb.engine.onConsent({ kind: "mcp", phase: "call", peerOrigin: "https://tools.example", url: "https://tools.example/mcp", tool: `read${rlo}etirw`, argsText: `{"to":"${rlo}moc.live"}` }));
  }, RLO);
  const mcp = page.locator("#ns-msgs .ns-consent").last();
  await expect(mcp).toContainText("Destination: https://tools.example");
  await expect(mcp).toContainText("read[U+202E]etirw");
  expect(await mcp.innerText()).not.toContain(RLO);
  // The proof page has two defences. Its log takes only plain ASCII names and hosts, so a stored entry that carries
  // the character is refused when it is read; and everything the page draws goes through the builder that names it.
  await page.evaluate((rlo) => sessionStorage.setItem("hw-netlog-v1", JSON.stringify({ dropped: 0, entries: [{ id: 1, type: "ask", at: 1, kind: "partner", who: "assistant", to: `a${rlo}b`, tool: `c${rlo}d`, answer: "no" }] })), RLO);
  await page.goto(`${PAGE}/proof.html`);
  await expect(page.locator("#proof-router dl")).toBeVisible();
  await expect(page.locator("#proof-asks")).toContainText(/\S/);
  await expect(page.locator("#proof-asks .entry")).toHaveCount(0);
  expect(await page.locator("body").innerText()).not.toContain(RLO);
  const drawn = await page.evaluate(async (rlo) => {
    const source = "/ui/dom.js";
    const { h } = await import(source);
    return h("p", { text: `a${rlo}b` }, `c${rlo}d`).textContent;
  }, RLO);
  expect(drawn).toBe("a[U+202E]bc[U+202E]d");
  await context.close();
});
