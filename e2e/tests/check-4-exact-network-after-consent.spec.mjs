// §6 check 4: one exact named network is loaded from a second origin, and only after the member says yes. The wallet
// (localhost:8080) asks the Northgate pantry's network on the Tri-River origin (127.0.0.1:8082), which itself has two
// agents. The model is a script; the cards, the fetches and the servers are real. The member's notice has been read, so
// there is private data here that must not travel. The pantry's clerk may list its own organization's MCP tool, on the
// origin just allowed; calling the tool takes a second card, which is declined here (tri-river-readiness.spec allows it).
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { agentOf, script } from "../support/agents.mjs";
import { freeAssistant } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { excerpt, openWallet, peerWorld, say } from "../support/peers.mjs";
import { go } from "../support/walk.mjs";

const peers = peerWorld(test);
const MCP = "/northgate/.well-known/mcp";
/** Everything posted to any peer's server: where, and what JSON-RPC it was, without the request's own number. */
const posted = () =>
  peers.log
    .filter((r) => r.method !== "GET" && r.method !== "OPTIONS")
    .map((r) => {
      const { id: _id, ...body } = JSON.parse(r.body);
      return { site: r.site, path: r.path, body };
    });
/** The only three posts there may be: the start of the pantry's own MCP server and the list of its tools. */
const LISTING = [
  { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "neuro-san-web", title: "neuro-san-web MCP client", version: "0.1.0" } } },
  { method: "notifications/initialized", params: {} },
  { method: "tools/list", params: {} },
].map((body) => ({ site: "tri-river", path: MCP, body: { jsonrpc: "2.0", ...body } }));
const PUBLISHED = JSON.parse(await readFile(new URL("../../sites/tri-river-food/northgate_pantry.network.json", import.meta.url), "utf8"));
const fetched = (/** @type {string} */ file) => peers.log.filter((r) => r.site === "tri-river" && r.path === file);

test("northgate_pantry is fetched from the Tri-River origin after the consent card, runs its two agents, and nothing else is loaded", async ({ page }, info) => {
  const model = script({
    navigator: { calls: [{ name: "evidence_finder" }], answer: "Northgate answered." },
    evidence_finder: { calls: [{ name: "northgate_pantry", arguments: { request: "How are volunteer hours confirmed?" } }], answer: "Northgate says a coordinator confirms hours." },
    volunteer_desk: { calls: [{ name: "hours_clerk" }, { name: "mcp_statement_readiness", arguments: { period: "2026-10" } }], answer: "A coordinator confirms your hours." },
    hours_clerk: { answer: "Sign in and out; a coordinator confirms." },
  });
  const free = await freeAssistant(page, model.decide);
  await openWallet(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await expect(page.locator("#today-body")).toBeVisible();
  await say(page, "How does Northgate confirm volunteer hours?");

  const card = page.locator("#ns-msgs .ns-consent");
  await expect(card).toBeVisible();
  await expect(card).toContainText("127.0.0.1:8082");
  // At phone width too, each button's word stays on one line (a word broken in half is not a choice anyone can read).
  const lines = await card.locator(".ns-consent-actions button").evaluateAll((buttons) =>
    buttons.map((b) => {
      const range = document.createRange();
      range.selectNodeContents(b);
      return [b.textContent, range.getClientRects().length];
    }),
  );
  expect(lines).toEqual(lines.map(([label]) => [label, 1]));
  expect(peers.log.filter((r) => r.site === "tri-river"), "nothing is asked of the pantry's origin while the card is open").toEqual([]);
  const beforeConsent = excerpt(peers.log);
  await photo(page, info, "check-4-consent-card");
  await card.locator("button[data-d=allow]").click();
  // The desk asks to call the tool: a second card shows it, and until a yes nothing but the listing has been posted.
  const call = card.filter({ hasText: "statement_readiness" });
  await expect(call).toBeVisible({ timeout: 20_000 });
  expect(posted()).toEqual(LISTING);
  await call.locator("button[data-d=decline]").click();
  await expect(page.locator("#ns-msgs")).toContainText("Northgate answered.", { timeout: 20_000 });

  expect(fetched("/northgate_pantry.network.json").length).toBeGreaterThan(0);
  expect(fetched("/northgate_pantry.network.json")[0].headers.origin).toBe("http://localhost:8080");
  expect(fetched("/riverside_kitchen.network.json")).toEqual([]);
  // No tools/call without a yes, and nothing about the member in what was posted: not in the bodies, not in the headers.
  expect(posted()).toEqual(LISTING);
  for (const request of peers.log.filter((r) => r.method === "POST")) {
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers.cookie).toBeUndefined();
    expect(JSON.stringify([request.headers, request.body])).not.toMatch(/JNP-|0041873|2026-10|volunteer hours|review_month/i);
  }
  // The network that ran is the published one: the pantry's agents were given its own published instructions.
  expect(model.turns.map((t) => t.agent)).toEqual(["navigator", "evidence_finder", "volunteer_desk", "hours_clerk", "volunteer_desk", "volunteer_desk", "evidence_finder", "navigator"]);
  for (const name of ["volunteer_desk", "hours_clerk"]) {
    const published = PUBLISHED.tools.find((t) => t.name === name).instructions;
    const line = published.split("\n").find((l) => l.length > 60 && !l.includes("{"));
    const sent = free.upstream.map((u) => u.body).find((b) => agentOf(b) === name);
    expect(sent.messages[0].content, name).toContain(line);
  }
  await photo(page, info, "check-4-answer");
  await evidence(info, "check-4-peer-log", {
    askedOnTheCard: "http://127.0.0.1:8082 (northgate_pantry)",
    peerServersBeforeConsent: beforeConsent,
    peerServersInAll: excerpt(peers.log),
    agentsThatRan: model.turns.map((t) => t.agent),
  });
});
