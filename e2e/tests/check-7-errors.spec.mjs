// §6 check 7: an invalid network, a cycle, a limit and a denied origin are refused in the runtime's own words, and so is
// what the member or the free server says no to. The drills on the proof page use the runtime's real checks over the
// counterfeit test site's real files, with a script for the model.
//
// The "asked twice" drill limits REPEAT CALLS to one partner for one question. It is not a money or token budget. The
// real size and monthly limits are the free server's, checked in the last tests.
import { expect, test } from "@playwright/test";

import { script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { openWallet, peerWorld, say } from "../support/peers.mjs";
import { go, openProof } from "../support/walk.mjs";

const peers = peerWorld(test, { withHub: true });

test("four drills: invalid network, cycle, asked twice for one question, site not allowed", async ({ page }, info) => {
  test.setTimeout(90_000);
  await openWallet(page);
  await openProof(page);
  await expect(page.locator("#proof-drills")).toContainText("A script stands in for the AI model");
  await expect(page.locator("#drill-limit")).toContainText("Asked twice for one question");
  await expect(page.locator("#drill-limit")).toContainText("not money or model tokens");
  const expected = {
    invalid: /failed validation: Agent 'hub_desk' references missing tool 'verification_desk'/,
    cycle: /already visited in this request/,
    limit: /that network was already consulted for this query/,
    denied: /Policy: 127\.0\.0\.1:8085 is not in hours_wallet's allowed_peers/,
  };
  const reasons = {};
  for (const [name, reason] of Object.entries(expected)) {
    const before = peers.log.length;
    const drill = page.locator(`#drill-${name}`);
    await drill.locator("button.run").click();
    const result = drill.locator(".result[data-outcome]");
    for (let i = 0; i < 3; i += 1) {
      await expect(drill.locator(".consent").or(result).first()).toBeVisible();
      if (await result.isVisible()) break;
      await drill.locator(".consent button.allow").click();
    }
    await expect(result).toHaveAttribute("data-outcome", "refused");
    await expect(result).toContainText(reason);
    reasons[name] = (await result.innerText()).split("\n").filter(Boolean);
    if (name === "denied") {
      expect(peers.log.slice(before).filter((r) => r.site === "helping-hands" && /network\.json/.test(r.path)), "a site that is not allowed is not loaded").toEqual([]);
    }
    await photo(drill, info, `check-7-drill-${name}`);
  }
  await evidence(info, "check-7-drills", { note: "A script stands in for the model; the refusals are the runtime's. 'limit' limits repeat calls for one question, not money or model tokens.", shown: reasons });
});

test("the member says no: the partner's network is never fetched and the assistant is told", async ({ page }, info) => {
  const model = script({
    navigator: { calls: [{ name: "evidence_finder" }], answer: "I did not ask Northgate." },
    evidence_finder: { calls: [{ name: "northgate_pantry", arguments: { request: "What counts?" } }], answer: "Not asked." },
  });
  await freeAssistant(page, model.decide);
  await openWallet(page);
  await say(page, "Ask Northgate what counts.");
  await go(page, "ask");
  await page.locator("#ns-msgs .ns-consent button[data-d=decline]").click();
  await expect(page.locator("#ns-msgs")).toContainText("I did not ask Northgate.");
  expect(peers.log.filter((r) => r.path === "/northgate_pantry.network.json")).toEqual([]);
  const told = model.turns.find((t) => t.agent === "evidence_finder" && t.results.length === 1)?.results[0] ?? "";
  expect(told).toMatch(/declined/i);
  await photo(page, info, "check-7-declined");
  await evidence(info, "check-7-declined", { assistantWasTold: told, partnerNetworkFetched: false });
});

test("over the free server's size limit: the question is refused and the page says why", async ({ page }, info) => {
  const free = await freeAssistant(page, () => ({ content: "never" }));
  await openWallet(page);
  await say(page, `How long is too long? ${"x".repeat(40_000)}`);
  await expect(page.locator("#inference-text")).toHaveText(/too long/i);
  expect(free.upstream, "nothing is sent on to a model").toEqual([]);
  await photo(page.locator("#inference-banner"), info, "check-7-too-long");
  await evidence(info, "check-7-too-long", { refusedBy: "the wallet's model proxy (prompt_too_large, 48,000 bytes)", sentOnToAModel: 0, shown: await page.locator("#inference-text").innerText() });
});
