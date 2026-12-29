// §6 check 6: a partner sees only the fields the page named. Everything a member can do with the pantries, the state and
// the chat, and then every request the other sites' own servers received is read. The model is a script.
import { expect, test } from "@playwright/test";

import { script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { excerpt, openWallet, peerWorld, say } from "../support/peers.mjs";
import { go, openProof } from "../support/walk.mjs";

const SENTINEL = "PRIVATE-CHAT-SENTINEL";
const CASE_REF = "JNP-2026-0041873";
const peers = peerWorld(test);

test("the pantries get four named fields, the state its own two calls, and no partner gets the name, notice, chat or income", async ({ page }, info) => {
  const model = script({
    navigator: { calls: [{ name: "evidence_finder" }], answer: "Northgate answered." },
    evidence_finder: { calls: [{ name: "northgate_pantry", arguments: { request: "What counts as volunteering?" } }], answer: "The pantry answered." },
    volunteer_desk: { answer: "Shifts confirmed by a coordinator count." },
  });
  await freeAssistant(page, model.decide);
  await openWallet(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await page.locator("#state-consent .btn.primary").click();
  await page.locator("#ex-none").click();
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
  await say(page, `${SENTINEL}: my name is Maria Alvarez and my case is ${CASE_REF}. Ask Northgate what counts.`);
  await go(page, "ask");
  await page.locator("#ns-msgs .ns-consent button[data-d=allow]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });

  const posts = peers.log.filter((r) => r.method === "POST");
  // After the yes in the chat, the pantry's assistant lists its organization's own tool. That says nothing about anyone.
  const listing = posts.filter((r) => r.site === "tri-river" && r.path === "/northgate/.well-known/mcp").map((r) => JSON.parse(r.body));
  expect(listing.map((b) => [b.method, Object.keys(b.params)])).toEqual([["initialize", ["protocolVersion", "capabilities", "clientInfo"]], ["notifications/initialized", []], ["tools/list", []]]);
  const issued = posts.filter((r) => r.site === "tri-river" && r.path !== "/northgate/.well-known/mcp");
  expect(issued.map((r) => r.path)).toEqual(["/northgate/issue", "/riverside/issue"]);
  for (const request of issued) {
    expect(Object.keys(JSON.parse(request.body)).sort()).toEqual(["code", "period", "roster_id", "subject_commitment"]);
  }
  const toState = posts.filter((r) => r.site === "juniper-state").map((r) => JSON.parse(r.body)).filter((b) => b.method === "tools/call");
  expect(toState.map((b) => [b.params.name, Object.keys(b.params.arguments).sort()])).toEqual([
    ["state_records_lookup", ["case_ref"]],
    ["submit_verification", ["attestation_hashes", "form_hash"]],
  ]);
  expect(posts.filter((r) => r.site !== "tri-river" && r.site !== "juniper-state")).toEqual([]);
  for (const request of peers.log) {
    const everything = `${request.path} ${JSON.stringify(request.headers)} ${request.body}`;
    for (const value of ["Maria Alvarez", SENTINEL, "Respond by", "income", ...(request.site === "juniper-state" ? [] : [CASE_REF, "0041873"])]) {
      expect(everything, `${request.site} ${request.path}`).not.toContain(value);
    }
    if (request.method === "GET") {
      expect(request.body).toBe("");
    }
  }

  await openProof(page);
  await expect(page.locator("#proof-received .received")).toHaveCount(2);
  await photo(page.locator("#proof-received"), info, "check-6-what-the-pantries-got");
  await photo(page.locator("#proof-sly"), info, "check-6-withheld");
  await evidence(info, "check-6-peer-log", { peerServersReceived: excerpt(peers.log) }, [CASE_REF]);
});
