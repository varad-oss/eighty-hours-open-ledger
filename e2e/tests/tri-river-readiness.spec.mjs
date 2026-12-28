// A partner consult returns something only that partner knows: the Northgate pantry's own network asks its own
// organization, over MCP, whether October's roster is posted. The member agrees to the partner, then to the call,
// whose tool and arguments are on the card. The model is a script; the cards, the fetches and the servers are real.
import { expect, test } from "@playwright/test";

import { script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { excerpt, openWallet, peerWorld, say } from "../support/peers.mjs";

const peers = peerWorld(test);
const PATH = "/northgate/.well-known/mcp";
const asked = () => peers.log.filter((r) => r.site === "tri-river" && r.path === PATH && r.method === "POST").map((r) => JSON.parse(r.body));
const plan = () =>
  script({
    navigator: { calls: [{ name: "evidence_finder" }], answer: "Northgate answered." },
    evidence_finder: { calls: [{ name: "northgate_pantry", arguments: { request: "Can a statement for 2026-10 be requested yet?" } }], answer: "Northgate answered." },
    volunteer_desk: { calls: [{ name: "mcp_statement_readiness", arguments: { period: "2026-10" } }], answer: "The roster for 2026-10 is posted." },
  });

/** @param {import("@playwright/test").Page} page @param {any} model @returns {Promise<import("@playwright/test").Locator>} The card for the MCP call, after the partner was allowed. */
async function reachTheCall(page, model) {
  await freeAssistant(page, model.decide);
  await openWallet(page);
  await say(page, "Can I get my October statement from Northgate yet?");
  const cards = page.locator("#ns-msgs .ns-consent");
  await expect(cards).toContainText("127.0.0.1:8082");
  await cards.locator("button[data-d=allow]").click();
  const call = cards.filter({ hasText: "statement_readiness" });
  await expect(call).toBeVisible({ timeout: 20_000 });
  return call;
}

test("the pantry's network asks its own organization whether the month is posted, after a card that shows the call", async ({ page }, info) => {
  const model = plan();
  const card = await reachTheCall(page, model);
  await expect(card).toContainText("2026-10");
  expect(asked().filter((m) => m.method === "tools/call"), "nothing is called while the card is open").toEqual([]);
  await photo(page, info, "tri-river-readiness-card");
  await card.locator("button[data-d=allow]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });

  const calls = asked().filter((m) => m.method === "tools/call");
  expect(calls.map((m) => m.params)).toEqual([{ name: "statement_readiness", arguments: { period: "2026-10" } }]);
  // What came back is what only the pantry knows, and it reached the pantry's own desk.
  const reply = model.turns.filter((t) => t.agent === "volunteer_desk").at(-1)?.results.join("") ?? "";
  expect(reply).toContain('"roster_closed":true');
  expect(reply).toContain("Dana Whitcomb");
  await evidence(info, "tri-river-readiness-peer-log", { peerServers: excerpt(peers.log) });
});

test("saying no to the call sends the pantry nothing more, and the answer still arrives", async ({ page }) => {
  const model = plan();
  const card = await reachTheCall(page, model);
  await card.locator("button[data-d=decline]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });
  expect(asked().filter((m) => m.method === "tools/call")).toEqual([]);
});
