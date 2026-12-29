// Review Focus 5: someone on a phone with no key when the free assistant has used up its month. The page must say so,
// show how to bring a key of one's own, and everything that needs no model (the vault, the rules, the statements, the
// form, the state's receipt) must still work. The real proxy handler refuses, with a cap of 10 tokens.
import { expect, test } from "@playwright/test";

import { freeAssistant, ownProvider } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { openWallet, peerWorld, say, useOwnKey } from "../support/peers.mjs";
import { STATE_PORT } from "../support/wallet-world.mjs";
import { go, walk } from "../support/walk.mjs";

peerWorld(test);

test.use({ viewport: { width: 375, height: 812 } });

test("capped: the own-key path is shown, the whole flow still works without a model, and a key of one's own brings the chat back", async ({ page }, info) => {
  const free = await freeAssistant(page, () => ({ content: "never" }), { env: { MONTHLY_CAP_TOKENS: "10" } });
  const own = await ownProvider(page, () => ({ content: "Back again, on your own key." }));
  await openWallet(page);
  await say(page, "Can you help?");
  await expect(page.locator("#inference-text")).toHaveText(/monthly limit[\s\S]*your own AI key[\s\S]*Everything else on this page works without it/i);
  await expect(page.locator("#ns-msgs")).toContainText(/monthly limit[\s\S]*own AI key/i);
  expect(free.upstream).toEqual([]);
  const banner = await page.locator("#inference-text").innerText();
  await photo(page.locator("#inference-banner"), info, "rf5-capped-banner");
  await photo(page.locator("#ns-msgs"), info, "rf5-capped-chat");
  await page.locator(".ns-settings").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await go(page, "ask");
  await expect(page.locator("#ns-key")).toBeVisible();
  await photo(page.locator(".ns-settings").first(), info, "rf5-own-key-settings");
  await page.locator("#inference-dismiss").click();

  await go(page, "today");
  await walk(page, { stateOrigin: `http://127.0.0.1:${STATE_PORT}` });
  await expect(page.locator("#hours-num")).toHaveText("84");
  await photo(page.locator("#receipt"), info, "rf5-receipt-without-a-model");

  await useOwnKey(page, "member-own-test-credential-not-real-9012");
  await expect(page.locator("#hours-num"), "the vault kept the statements").toHaveText("84");
  await say(page, "Are you back?");
  await expect(page.locator("#ns-msgs")).toContainText("Back again, on your own key.");
  expect(own.filter((r) => r.method === "POST")).toHaveLength(1);
  await evidence(info, "rf5-capped", { banner, freeServerSentToAModel: 0, hoursCountedWithoutAModel: 84, receiptShownWithoutAModel: true, chatWorksWithOwnKey: true });
});
