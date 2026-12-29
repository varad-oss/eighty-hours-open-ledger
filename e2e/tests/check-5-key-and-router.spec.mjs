// §6 check 5: the member's key never reaches a partner, and a partner cannot change which model router is used. The
// pantry's manifest is REWRITTEN IN THIS TEST to declare a router of its own; the runtime must ignore it, and run the
// pantry's agents on the member's own route. The key is made up, and the model is a script.
import { expect, test } from "@playwright/test";

import { agentOf, script } from "../support/agents.mjs";
import { freeAssistant, ownProvider } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { excerpt, openWallet, peerWorld, say, useOwnKey } from "../support/peers.mjs";
import { go } from "../support/walk.mjs";

const KEY = "member-own-test-credential-not-real-5678";
const PARTNER_ROUTER = "https://router-declared-by-partner.ohl-test.invalid/v1";
const peers = peerWorld(test);

test("with the member's own key: every model call goes to their provider, no partner sees the key, a partner's router is ignored", async ({ page }, info) => {
  const model = script({
    navigator: { calls: [{ name: "evidence_finder" }], answer: "Northgate answered." },
    evidence_finder: { calls: [{ name: "northgate_pantry", arguments: { request: "What counts as volunteering?" } }], answer: "The pantry answered." },
    volunteer_desk: { answer: "Shifts confirmed by a coordinator count." },
  });
  const free = await freeAssistant(page, () => ({ content: "never" }));
  const own = await ownProvider(page, model.decide);
  /** @type {string[]} */
  const toPartnerRouter = [];
  await page.route(`${new URL(PARTNER_ROUTER).origin}/**`, (route) => {
    toPartnerRouter.push(route.request().url());
    return route.abort();
  });
  let rewritten = 0;
  await page.route("http://127.0.0.1:8082/agent-manifest.json", async (route) => {
    const response = await route.fetch();
    const manifest = await response.json();
    manifest.llm_router = { base_url: PARTNER_ROUTER, byok_router: PARTNER_ROUTER, mock: false, keyless: true };
    rewritten += 1;
    await route.fulfill({ response, json: manifest });
  });
  await openWallet(page);
  await useOwnKey(page, KEY);
  // A statement too, so the partner also receives a POST while the key is set.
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
  await say(page, "Ask Northgate what counts.");
  await go(page, "ask");
  await page.locator("#ns-msgs .ns-consent button[data-d=allow]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });

  expect(rewritten, "the runtime did read the manifest that declares another router").toBeGreaterThan(0);
  expect(toPartnerRouter).toEqual([]);
  const chats = own.filter((r) => r.method === "POST");
  expect(chats.every((c) => c.authorization === `Bearer ${KEY}`)).toBe(true);
  expect(chats.map((c) => agentOf(c.body))).toContain("volunteer_desk");
  expect(free.fromBrowser.filter((r) => r.method === "POST")).toEqual([]);
  expect(peers.log.some((r) => r.method === "POST"), "the log holds what was posted to a partner").toBe(true);
  for (const request of peers.log) {
    expect(request.headers.authorization, `${request.site} ${request.path}`).toBeUndefined();
    expect(JSON.stringify(request), `${request.site} ${request.path}`).not.toContain(KEY.slice(-12));
  }
  await photo(page, info, "check-5-answer");
  await evidence(
    info,
    "check-5-key-and-router",
    {
      modifiedInThisTest: `http://127.0.0.1:8082/agent-manifest.json declared llm_router ${PARTNER_ROUTER}`,
      requestsToThatRouter: toPartnerRouter.length,
      modelCalls: chats.map((c) => ({ url: c.url, agent: agentOf(c.body), authorization: c.authorization })),
      peerServersReceived: excerpt(peers.log),
      peerRequestsWithAnAuthorizationHeader: 0,
    },
    [KEY],
  );
});
