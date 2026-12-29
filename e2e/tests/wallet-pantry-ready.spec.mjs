// Step 4's button: "is this month ready?" asked of each pantry's own published assistant. The model is a script; the
// page, the runtime, the pantry's published network, its MCP server and the wallet-proxy handler are the real ones.
import { expect, test } from "@playwright/test";

import { script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { photo } from "../support/evidence.mjs";
import { openWallet, peerWorld } from "../support/peers.mjs";
import { go, noHorizontalScroll } from "../support/walk.mjs";

const peers = peerWorld(test);
const pantry = () => peers.log.filter((r) => r.site === "tri-river");
const calls = () => pantry().filter((r) => r.method === "POST" && r.path.endsWith("/.well-known/mcp")).map((r) => ({ path: r.path, ...JSON.parse(r.body) })).filter((m) => m.method === "tools/call");
const honest = (answer = "Yes, October 2026 is posted.") => script({ volunteer_desk: { calls: [{ name: "mcp_statement_readiness", arguments: { period: "2026-10" } }], answer } });

/** @param {import("@playwright/test").Page} page The member reaches step 4 with buttons. */
async function toGap(page) {
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await expect(page.locator("#step-gap")).toBeVisible();
}

/** @param {import("@playwright/test").Page} page @param {string} network Ask, and say yes to the one card. */
async function ask(page, network) {
  await go(page, "statements");
  await page.locator(`#ready-${network}`).click();
  await page.locator(`#ready-consent-${network} .btn.primary`).click();
}

test("two pantries, one yes each: each answers from its own records, and the trail shows how", async ({ page }, info) => {
  const model = honest();
  await freeAssistant(page, model.decide);
  await openWallet(page);
  await toGap(page);
  await go(page, "statements");
  await page.locator("#ready-northgate_pantry").click();
  await expect(page.locator("#ready-consent-northgate_pantry .consent")).toContainText("127.0.0.1:8082");
  expect(pantry(), "nothing is asked of the pantry while the card is open").toEqual([]);
  await photo(page, info, "pantry-ready-card");
  await page.locator("#ready-consent-northgate_pantry .btn.primary").click();
  await ask(page, "riverside_kitchen");

  const north = page.locator("#ready-out-northgate_pantry");
  const south = page.locator("#ready-out-riverside_kitchen");
  await expect(north.locator(".ok-line")).toHaveCount(2, { timeout: 20_000 });
  await expect(south.locator(".ok-line")).toHaveCount(1, { timeout: 20_000 });
  await expect(south.locator(".msg")).toContainText("November 2026 is not posted yet");
  await expect(south.locator(".msg")).toContainText("Luis Ferreira, 555-0177");
  await expect(north.locator(".trail li")).toHaveCount(5);
  await expect(page.locator("#ns-msgs .ns-consent"), "no second card in the chat").toHaveCount(0);
  await noHorizontalScroll(page);
  await photo(page, info, "pantry-ready-answers");

  expect(calls().map((m) => [m.path, m.params]).sort()).toEqual([
    ["/northgate/.well-known/mcp", { name: "statement_readiness", arguments: { period: "2026-10" } }],
    ["/riverside/.well-known/mcp", { name: "statement_readiness", arguments: { period: "2026-10" } }],
  ]);
  expect(model.turns.map((t) => t.agent), "two model calls for each pantry").toEqual(Array(4).fill("volunteer_desk"));
  expect(JSON.stringify(pantry().map((r) => [r.path, r.body]))).not.toMatch(/maria|JNP-|0041873/i);
});

test("a model that says yes without checking gets no verdict, and its words are shown as its words", async ({ page }) => {
  await freeAssistant(page, () => ({ content: "Yes! <b>All posted</b>." }));
  await openWallet(page);
  await toGap(page);
  await ask(page, "northgate_pantry");
  const out = page.locator("#ready-out-northgate_pantry");
  await expect(out.locator(".msg")).toContainText("without checking", { timeout: 20_000 });
  await expect(out.locator(".ok-line")).toHaveCount(0);
  await expect(out.locator("blockquote")).toHaveText("Yes! <b>All posted</b>.");
  expect(calls()).toEqual([]);
});

test("a no sends nothing; a free server that is down is said plainly, and the statement can still be asked for", async ({ page }) => {
  await freeAssistant(page, () => ({ content: "" }), { down: true });
  await openWallet(page);
  await toGap(page);
  await go(page, "statements");
  await page.locator("#ready-northgate_pantry").click();
  await page.locator("#ready-consent-northgate_pantry .btn").nth(1).click();
  await expect(page.locator("#ready-northgate_pantry")).toBeFocused();
  expect(pantry()).toEqual([]);
  await ask(page, "northgate_pantry");
  await expect(page.locator("#ready-out-northgate_pantry .msg")).toContainText("could not answer now", { timeout: 30_000 });
  await page.locator("#gap-demo").click();
  await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  await expect(page.locator("#cards .card.is-counted")).toHaveCount(1);
});

test("in Spanish, the page's lines are Spanish and the assistant is asked to answer in Spanish", async ({ page }) => {
  const model = honest("Sí, octubre está publicado.");
  const free = await freeAssistant(page, model.decide);
  await openWallet(page, "es");
  await toGap(page);
  await ask(page, "riverside_kitchen");
  await expect(page.locator("#ready-out-riverside_kitchen .msg")).toContainText("Todavía no está publicado noviembre de 2026", { timeout: 20_000 });
  expect(free.upstream[0].body.messages.at(-1).content).toContain("Answer in Spanish");
});
