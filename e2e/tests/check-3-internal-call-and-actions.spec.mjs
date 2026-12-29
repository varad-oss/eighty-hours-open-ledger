// §6 check 3: an agent calls another agent of its own network, and a capability that is grounded in the page: the
// assistant's site action, which asks first and then calls the state's MCP server. The model is a script; the runtime,
// the dialog, the action and the server are real.
import { expect, test } from "@playwright/test";

import { script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { excerpt, openWallet, peerWorld, say } from "../support/peers.mjs";
import { go } from "../support/walk.mjs";

const peers = peerWorld(test);

test("navigator calls rules_explainer, then the page's own action asks the member and calls the state's MCP server", async ({ page }, info) => {
  const model = script({
    navigator: { calls: [{ name: "rules_explainer" }, { name: "website_fetch_state_records", arguments: {} }], answer: "I asked the state what it already has." },
    rules_explainer: { answer: "The page checks each statement with code, on this device." },
  });
  await freeAssistant(page, model.decide);
  await openWallet(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await say(page, "How is a statement checked, and what does the state already have?");

  const dialog = page.locator("dialog.assistant-review");
  await expect(dialog).toBeVisible();
  expect(peers.log.filter((r) => r.site === "juniper-state"), "nothing reaches the state before the member says yes").toEqual([]);
  await photo(page, info, "check-3-action-asks-first");
  await dialog.locator("button").first().click();
  await expect(page.locator("#ns-msgs")).toContainText("I asked the state what it already has.");

  const agents = model.turns.map((t) => t.agent);
  expect(agents).toEqual(["navigator", "rules_explainer", "navigator", "navigator"]);
  // The internal agent's words came back to the caller, and so did the action's result.
  expect(model.turns[2].results.join(" ")).toContain("The page checks each statement with code");
  expect(model.turns[3].results).toHaveLength(2);
  const posts = peers.log.filter((r) => r.site === "juniper-state" && r.method === "POST");
  const calls = posts.map((r) => JSON.parse(r.body)).filter((b) => b.method === "tools/call");
  expect(calls.map((b) => b.params)).toEqual([{ name: "state_records_lookup", arguments: { case_ref: "JNP-2026-0041873" } }]);
  await photo(page, info, "check-3-answer");
  await evidence(info, "check-3-calls", {
    agentTurns: model.turns.map((t) => ({ agent: t.agent, asked: t.said })),
    stateServerReceived: excerpt(posts),
  });
});
