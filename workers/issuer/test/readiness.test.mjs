// The public MCP tool `statement_readiness`: what only the organization knows (whether a month's roster is
// posted and who to call), and nothing about any volunteer.
import { test } from "node:test";
import assert from "node:assert/strict";

import { makeHandler } from "./helpers/setup.mjs";

const PATH = "/.well-known/mcp";

/**
 * @param {unknown} message - A JSON-RPC message, or a string sent as is.
 * @param {{ method?: string }} [opts] - The HTTP method.
 * @returns {Request} A request to the MCP endpoint, from a wallet origin the issue route does not list.
 */
function rpc(message, { method = "POST" } = {}) {
  return new Request(`https://northgate.tri-river.example${PATH}`, {
    method,
    headers: { origin: "https://any-assistant.example", "content-type": "application/json" },
    ...(method === "POST" ? { body: typeof message === "string" ? message : JSON.stringify(message) } : {}),
  });
}

const call = (/** @type {unknown} */ args, name = "statement_readiness") => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const payload = async (/** @type {Response} */ res) => JSON.parse((await res.json()).result.content[0].text);

test("initialize, the initialized notification and tools/list describe one read tool", async () => {
  const { handler } = await makeHandler();
  const init = await handler(rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  assert.equal(init.headers.get("mcp-session-id"), null);
  assert.equal((await init.json()).result.protocolVersion, "2025-06-18");
  const note = await handler(rpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
  assert.equal(note.status, 202);
  const { tools } = (await (await handler(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).json()).result;
  assert.deepEqual(tools.map((/** @type {any} */ t) => t.name), ["statement_readiness"]);
  assert.deepEqual(tools[0].inputSchema.required, ["period"]);
  assert.equal(tools[0].inputSchema.additionalProperties, false);
});

test("a posted month and a month not posted give different answers, with the coordinator to call", async () => {
  const { handler } = await makeHandler();
  const posted = await payload(await handler(rpc(call({ period: "2026-11" }))));
  assert.deepEqual(posted, {
    period: "2026-11",
    roster_closed: true,
    statements_from: "2026-12-01",
    next_month: { period: "2026-12", roster_closed: false },
    coordinator: { name: "Pat Example", phone: "555-0100" },
    how_to_get_code: "Ask the coordinator for your volunteer ID and code, then request the statement in Hours Wallet.",
    note: "2026-11 is posted: statements for it can be requested now. The next month, 2026-12, is not posted yet.",
  });
  const open = await payload(await handler(rpc(call({ period: "2026-12" }))));
  assert.equal(open.roster_closed, false);
  assert.equal(open.statements_from, "2027-01-01");
  assert.match(open.note, /not posted/);
  assert.deepEqual(open.next_month, { period: "2027-01", roster_closed: false }, "the month after December is in the next year");
  assert.deepEqual((await payload(await handler(rpc(call({ period: "2026-10" }))))).next_month, { period: "2026-11", roster_closed: true });
});

test("the answer holds nothing about any volunteer, whatever is asked", async () => {
  const { handler, issuer, storage } = await makeHandler();
  for (const period of ["2026-09", "2026-10", "2026-11", "2026-12"]) {
    const text = await (await handler(rpc(call({ period })))).text();
    for (const [rosterId, code] of Object.entries(issuer.codes)) {
      assert.ok(!text.includes(rosterId) && !text.includes(String(code)), `${period}: ${rosterId}`);
    }
    assert.doesNotMatch(text, /food_bank|hours_by_period|"hours"/);
  }
  assert.equal((await storage.getLeafHashes()).length, 0, "reading writes nothing");
});

test("anything else is refused with a fixed message that does not echo the input", async () => {
  const { handler } = await makeHandler();
  const bad = [
    call({ period: "October" }),
    call({ period: "2026-13" }),
    call({}),
    call({ period: "2026-10", roster_id: "NG-0001" }),
    call({ period: "2026-10" }, "issue_statement<script>"),
  ];
  for (const message of bad) {
    const text = await (await handler(rpc(message))).text();
    assert.equal(JSON.parse(text).error.code, -32602, text);
    assert.doesNotMatch(text, /October|NG-0001|script/);
  }
  assert.equal((await (await handler(rpc({ jsonrpc: "2.0", id: 3, method: "resources/list" }))).json()).error.code, -32601);
  assert.equal((await handler(rpc("{not json"))).status, 400);
  assert.equal((await handler(rpc([call({ period: "2026-10" })]))).status, 400);
  assert.equal((await handler(rpc("x".repeat(5000)))).status, 413);
  assert.equal((await handler(rpc(null, { method: "GET" }))).status, 405);
  const preflight = await handler(rpc(null, { method: "OPTIONS" }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /MCP-Protocol-Version/);
});
