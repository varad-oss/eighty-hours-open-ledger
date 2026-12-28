import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalize } from "@ohl/ledger/canonical";
import { generateKeyPair, verifyDetached } from "@ohl/ledger/crypto";
import { createJuniperHandler, keyPairMatches } from "../src/handler.js";
import { InMemoryStorage } from "../src/storage.js";
import {
  CALLER_ORIGIN,
  NOW,
  MARIA_CASE,
  INCOME_CASE,
  FRAIL_CASE,
  FORM_HASH,
  ATT_HASH_A,
  ATT_HASH_B,
  keyPair,
  juniperConfig,
  makeHandler,
  mcpRequest,
  rpc,
  callTool,
  toolJson,
  checkStandardHeaders,
} from "./helpers/setup.mjs";

const encoder = new TextEncoder();

// ---- protocol happy paths -------------------------------------------------------------------

test("initialize returns the runtime-compatible envelope and echoes the id", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "neuro-san-web", version: "0.1.0" } }, 41)));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.equal(res.headers.get("mcp-session-id"), null, "stateless: no session id");
  const body = await res.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 41);
  assert.equal(body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(body.result.capabilities, { tools: {} });
  assert.equal(typeof body.result.serverInfo.name, "string");
});

test("a string id is echoed as a string", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest(rpc("initialize", {}, "abc-1")));
  assert.equal((await res.json()).id, "abc-1");
});

test("notifications/initialized answers 202 with an empty body", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
  checkStandardHeaders(res, assert.equal);
});

test("tools/list names both tools and marks them simulated", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest(rpc("tools/list", {}, 2)));
  const body = await res.json();
  assert.equal(body.id, 2);
  const names = body.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["state_records_lookup", "submit_verification"]);
  for (const tool of body.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.match(tool.description, /simulated/i);
  }
});

test("tools/call state_records_lookup returns one text content item holding JSON", async () => {
  const { handler } = await makeHandler();
  const { res, body } = await callTool(handler, "state_records_lookup", { case_ref: MARIA_CASE }, 9);
  assert.equal(res.status, 200);
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 9);
  assert.equal(body.result.content.length, 1);
  assert.equal(body.result.content[0].type, "text");
  assert.equal(typeof body.result.content[0].text, "string");
});

// ---- lookup ---------------------------------------------------------------------------------

test("Maria's case: no qualifying income and no exemption on file", async () => {
  const { handler } = await makeHandler();
  const { body } = await callTool(handler, "state_records_lookup", { case_ref: "JNP-2026-0041873" });
  assert.deepEqual(toolJson(body), { case_ref: "JNP-2026-0041873", income_monthly: 0, exemption_on_file: null, source: "simulated" });
});

test("the income-alternative case returns 620", async () => {
  const { handler } = await makeHandler();
  const { body } = await callTool(handler, "state_records_lookup", { case_ref: INCOME_CASE });
  assert.deepEqual(toolJson(body), { case_ref: INCOME_CASE, income_monthly: 620, exemption_on_file: null, source: "simulated" });
});

test("the medically frail case returns the exemption", async () => {
  const { handler } = await makeHandler();
  const { body } = await callTool(handler, "state_records_lookup", { case_ref: FRAIL_CASE });
  assert.deepEqual(toolJson(body), { case_ref: FRAIL_CASE, income_monthly: 0, exemption_on_file: "medically_frail", source: "simulated" });
});

test("an unknown case returns nulls", async () => {
  const { handler } = await makeHandler();
  const { body } = await callTool(handler, "state_records_lookup", { case_ref: "JNP-2026-9999999" });
  assert.deepEqual(toolJson(body), { case_ref: "JNP-2026-9999999", income_monthly: null, exemption_on_file: null, source: "simulated" });
});

test("a prototype-chain name is not a seeded case", async () => {
  const { handler } = await makeHandler({ over: { seeded: {} } });
  const { body } = await callTool(handler, "state_records_lookup", { case_ref: "JNP-2026-0000000" });
  assert.equal(toolJson(body).income_monthly, null);
});

test("a malformed case_ref is -32602", async () => {
  const { handler } = await makeHandler();
  for (const bad of ["jnp-2026-0041873", "JNP-2026-004187", "JNP-2026-00418733", "JNPX-2026-0041873", " JNP-2026-0041873", "JNP-2026-0041873\n", "", 41873, null, ["JNP-2026-0041873"]]) {
    const { body } = await callTool(handler, "state_records_lookup", { case_ref: bad });
    assert.equal(body.error?.code, -32602, `case_ref ${JSON.stringify(bad)}`);
    assert.equal(body.id, 7);
  }
});

test("lookup rejects a missing case_ref and any extra argument", async () => {
  const { handler } = await makeHandler();
  assert.equal((await callTool(handler, "state_records_lookup", {})).body.error.code, -32602);
  assert.equal((await callTool(handler, "state_records_lookup", { case_ref: MARIA_CASE, legal_name: "x" })).body.error.code, -32602);
});

// ---- submit_verification --------------------------------------------------------------------

test("the receipt is signed and verifies with the published key", async () => {
  const { handler } = await makeHandler();
  const { body } = await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A, ATT_HASH_B] });
  const signed = toolJson(body);
  assert.deepEqual(Object.keys(signed).sort(), ["receipt", "sig"]);
  assert.equal(signed.receipt.v, "receipt.v1");
  assert.equal(signed.receipt.form_hash, FORM_HASH);
  assert.equal(signed.receipt.attestation_count, 2);
  assert.equal(signed.receipt.received_at, NOW.toISOString());
  assert.match(signed.receipt.receipt_id, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(Object.keys(signed.receipt).sort(), ["attestation_count", "form_hash", "receipt_id", "received_at", "v"]);

  const keys = await (await handler(new Request("https://juniper.example/.well-known/juniper-keys.json"))).json();
  assert.equal(await verifyDetached(keys.publicJwk, encoder.encode(canonicalize(signed.receipt)), signed.sig), true);
  const tampered = { ...signed.receipt, attestation_count: 3 };
  assert.equal(await verifyDetached(keys.publicJwk, encoder.encode(canonicalize(tampered)), signed.sig), false);
});

test("receipt_id is deterministic for a form_hash while received_at may differ", async () => {
  const { handler, clock } = await makeHandler();
  const first = toolJson((await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A] })).body);
  clock.t = new Date("2026-11-19T12:05:00Z");
  const second = toolJson((await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A] })).body);
  assert.equal(second.receipt.receipt_id, first.receipt.receipt_id);
  assert.notEqual(second.receipt.received_at, first.receipt.received_at);
  const other = toolJson((await callTool(handler, "submit_verification", { form_hash: "12".repeat(32), attestation_hashes: [] })).body);
  assert.notEqual(other.receipt.receipt_id, first.receipt.receipt_id);
});

test("receipt_id is the first 22 characters of base64url(SHA-256('juniper-receipt|' + form_hash))", async () => {
  const { handler } = await makeHandler();
  const signed = toolJson((await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [] })).body);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`juniper-receipt|${FORM_HASH}`)));
  const expected = Buffer.from(digest).toString("base64url").slice(0, 22);
  assert.equal(signed.receipt.receipt_id, expected);
});

test("an extra argument such as legal_name is -32602 and the counter does not move", async () => {
  const { handler, storage } = await makeHandler();
  const { body } = await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A], legal_name: "Maria Example" });
  assert.equal(body.error.code, -32602);
  assert.equal(JSON.stringify(body).includes("Maria"), false, "the value is never echoed");
  assert.equal(storage.receipts, 0);
  assert.equal(storage.calls.includes("incrReceipts"), false);
});

test("invalid submit arguments are -32602 and store nothing", async () => {
  const { handler, storage } = await makeHandler();
  const tooMany = Array.from({ length: 21 }, () => ATT_HASH_A);
  const cases = [
    {},
    { form_hash: FORM_HASH },
    { attestation_hashes: [] },
    { form_hash: FORM_HASH.toUpperCase(), attestation_hashes: [] },
    { form_hash: "ab".repeat(31), attestation_hashes: [] },
    { form_hash: FORM_HASH, attestation_hashes: "nope" },
    { form_hash: FORM_HASH, attestation_hashes: ["xyz"] },
    { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A.toUpperCase()] },
    { form_hash: FORM_HASH, attestation_hashes: [1] },
    { form_hash: FORM_HASH, attestation_hashes: tooMany },
  ];
  for (const args of cases) {
    const { body } = await callTool(handler, "submit_verification", args);
    assert.equal(body.error?.code, -32602, JSON.stringify(args).slice(0, 80));
  }
  assert.equal(storage.receipts, 0);
  // Exactly 20 is accepted.
  const ok = await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: tooMany.slice(0, 20) });
  assert.equal(toolJson(ok.body).receipt.attestation_count, 20);
});

test("the worker stores nothing except the receipt counter", async () => {
  const { handler, storage } = await makeHandler();
  await callTool(handler, "state_records_lookup", { case_ref: MARIA_CASE });
  await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A] });
  await callTool(handler, "submit_verification", { form_hash: FORM_HASH, attestation_hashes: [ATT_HASH_A] });
  await handler(new Request("https://juniper.example/status"));
  const touched = storage.calls.filter((name) => name !== "incrRate");
  assert.deepEqual(touched, ["incrReceipts", "incrReceipts"], "only the counter is ever written");
  assert.equal(storage.receipts, 2);
  assert.deepEqual(Object.keys(storage).sort(), [], "no own enumerable state on the storage object");
});

// ---- other routes ---------------------------------------------------------------------------

test("GET /.well-known/juniper-keys.json publishes the key with a wildcard origin", async () => {
  const { handler, config } = await makeHandler();
  const res = await handler(new Request("https://juniper.example/.well-known/juniper-keys.json", { headers: { origin: "https://anywhere.example" } }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  checkStandardHeaders(res, assert.equal);
  assert.deepEqual(await res.json(), { v: "juniper-keys.v1", signer: "juniper-coverage", publicJwk: config.publicJwk });
});

test("GET /status says the service is simulated", async () => {
  const { handler } = await makeHandler();
  const res = await handler(new Request("https://juniper.example/status"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, simulated: true });
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
});

test("unknown paths are 404 and wrong methods are 405, both with the standard headers", async () => {
  const { handler } = await makeHandler();
  const missing = await handler(new Request("https://juniper.example/nope", { headers: { origin: CALLER_ORIGIN } }));
  assert.equal(missing.status, 404);
  checkStandardHeaders(missing, assert.equal);
  const get = await handler(new Request("https://juniper.example/mcp", { headers: { origin: CALLER_ORIGIN } }));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST, OPTIONS");
  checkStandardHeaders(get, assert.equal);
  const post = await handler(new Request("https://juniper.example/status", { method: "POST", body: "{}" }));
  assert.equal(post.status, 405);
  checkStandardHeaders(post, assert.equal);
});

// ---- hostile input --------------------------------------------------------------------------

test("a body of 8193 bytes is 413, a body of 8192 bytes is read", async () => {
  const { handler } = await makeHandler();
  const filler = (n) => JSON.stringify(rpc("initialize", { pad: "x".repeat(n) }));
  const base = encoder.encode(filler(0)).length;
  const exact = filler(8192 - base);
  assert.equal(encoder.encode(exact).length, 8192);
  assert.equal((await handler(mcpRequest(exact))).status, 200);
  const over = filler(8193 - base);
  assert.equal(encoder.encode(over).length, 8193);
  const res = await handler(mcpRequest(over));
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "payload_too_large" });
  checkStandardHeaders(res, assert.equal);
});

test("the cap counts bytes actually read: multibyte text and a stream with no content-length", async () => {
  const { handler } = await makeHandler();
  const multibyte = JSON.stringify(rpc("initialize", { pad: "é".repeat(4200) }));
  assert.ok(multibyte.length < 8192 && encoder.encode(multibyte).length > 8192);
  assert.equal((await handler(mcpRequest(multibyte))).status, 413);

  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= 20) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(1000).fill(0x20));
    },
  });
  const req = new Request("https://juniper.example/mcp", { method: "POST", headers: { origin: CALLER_ORIGIN, "content-type": "application/json" }, body: stream, duplex: "half" });
  const res = await handler(req);
  assert.equal(res.status, 413);
  assert.ok(sent < 20, "reading stops once the cap is passed");
});

test("malformed JSON is -32700", async () => {
  const { handler } = await makeHandler();
  for (const text of ["{not json", "", "   ", '{"jsonrpc":"2.0",']) {
    const res = await handler(mcpRequest(text));
    const body = await res.json();
    assert.equal(body.error.code, -32700, JSON.stringify(text));
    assert.equal(body.id, null);
    assert.equal(res.status, 400);
    checkStandardHeaders(res, assert.equal);
  }
  const bad = await handler(new Request("https://juniper.example/mcp", { method: "POST", headers: { origin: CALLER_ORIGIN }, body: new Uint8Array([0x7b, 0xff, 0x7d]) }));
  assert.equal((await bad.json()).error.code, -32700);
});

test("a batch array is -32600", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest([rpc("tools/list", {}, 1), rpc("tools/list", {}, 2)]));
  const body = await res.json();
  assert.equal(body.error.code, -32600);
  assert.equal(body.id, null);
  assert.equal(res.status, 400);
  checkStandardHeaders(res, assert.equal);
});

test("a non-object, a wrong version, a missing method and an invalid id are -32600", async () => {
  const { handler } = await makeHandler();
  for (const value of [null, 7, "x", { jsonrpc: "1.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 1 }, { jsonrpc: "2.0", id: 1, method: 5 }, { jsonrpc: "2.0", id: { a: 1 }, method: "tools/list" }, { jsonrpc: "2.0", id: 1, method: "tools/list", params: [1] }]) {
    const body = await (await handler(mcpRequest(JSON.stringify(value)))).json();
    assert.equal(body.error?.code, -32600, JSON.stringify(value));
  }
});

test("an unknown method is -32601 and an unknown tool is -32602", async () => {
  const { handler } = await makeHandler();
  const unknown = await (await handler(mcpRequest(rpc("resources/list", {}, 3)))).json();
  assert.equal(unknown.error.code, -32601);
  assert.equal(unknown.id, 3);
  const tool = await callTool(handler, "delete_everything", {});
  assert.equal(tool.body.error.code, -32602);
  const noName = await (await handler(mcpRequest(rpc("tools/call", { arguments: {} })))).json();
  assert.equal(noName.error.code, -32602);
  const badArgs = await (await handler(mcpRequest(rpc("tools/call", { name: "state_records_lookup", arguments: [MARIA_CASE] })))).json();
  assert.equal(badArgs.error.code, -32602);
});

test("a request with no id for a non-notification method is -32600, not silently dropped", async () => {
  const { handler } = await makeHandler();
  const res = await handler(mcpRequest({ jsonrpc: "2.0", method: "tools/list" }));
  assert.equal((await res.json()).error.code, -32600);
});

test("OPTIONS is 204 first, before any origin or body check", async () => {
  const { handler } = await makeHandler();
  const res = await handler(new Request("https://juniper.example/mcp", { method: "OPTIONS", headers: { origin: "https://evil.example" } }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), null, "an unlisted origin gets no allow-origin");
  checkStandardHeaders(res, assert.equal);
  const allowed = await handler(new Request("https://juniper.example/mcp", { method: "OPTIONS", headers: { origin: CALLER_ORIGIN } }));
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), CALLER_ORIGIN);
});

test("a disallowed or missing Origin on POST /mcp is 403 and nothing runs", async () => {
  const { handler, storage } = await makeHandler();
  const body = rpc("tools/call", { name: "submit_verification", arguments: { form_hash: FORM_HASH, attestation_hashes: [] } });
  for (const origin of ["https://evil.example", "https://assistant.example.evil.example", "https://assistant.example/", "http://assistant.example", "null", null]) {
    const res = await handler(mcpRequest(body, { origin }));
    assert.equal(res.status, 403, String(origin));
    assert.deepEqual(await res.json(), { error: "origin_not_allowed" });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    checkStandardHeaders(res, assert.equal);
  }
  assert.equal(storage.receipts, 0);
});

test("CORS headers are on every response, success and error", async () => {
  const { handler } = await makeHandler();
  const responses = [
    await handler(mcpRequest(rpc("initialize", {}))),
    await handler(mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" })),
    await handler(mcpRequest("{bad")),
    await handler(mcpRequest([])),
    await handler(mcpRequest(rpc("nope"))),
    await handler(mcpRequest("x".repeat(9000))),
    await handler(mcpRequest(rpc("tools/list"), { origin: "https://evil.example" })),
    await handler(mcpRequest(rpc("tools/list"), { origin: null })),
    await handler(new Request("https://juniper.example/nope")),
    await handler(new Request("https://juniper.example/mcp")),
    await handler(new Request("https://juniper.example/status")),
    await handler(new Request("https://juniper.example/mcp", { method: "OPTIONS" })),
  ];
  for (const res of responses) {
    checkStandardHeaders(res, assert.equal);
  }
  // An allowed origin is echoed exactly, never "*".
  assert.equal(responses[0].headers.get("access-control-allow-origin"), CALLER_ORIGIN);
  assert.equal(responses[2].headers.get("access-control-allow-origin"), CALLER_ORIGIN);
});

// ---- rate limit -----------------------------------------------------------------------------

test("the 31st call in a minute from one client is 429; another client is unaffected", async () => {
  const { handler } = await makeHandler();
  const call = (clientId) => handler(mcpRequest(rpc("tools/list", {})), { clientId });
  for (let i = 1; i <= 30; i++) {
    assert.equal((await call("203.0.113.7")).status, 200, `call ${i}`);
  }
  const limited = await call("203.0.113.7");
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, null);
  assert.equal(typeof body.error.code, "number");
  assert.ok(limited.headers.get("retry-after"));
  checkStandardHeaders(limited, assert.equal);
  assert.equal((await call("198.51.100.9")).status, 200);
});

test("the rate window passes: after a minute the client may call again", async () => {
  const { handler, clock } = await makeHandler();
  for (let i = 0; i < 31; i++) {
    await handler(mcpRequest(rpc("tools/list", {})), { clientId: "203.0.113.7" });
  }
  assert.equal((await handler(mcpRequest(rpc("tools/list", {})), { clientId: "203.0.113.7" })).status, 429);
  clock.t = new Date(NOW.getTime() + 61_000);
  assert.equal((await handler(mcpRequest(rpc("tools/list", {})), { clientId: "203.0.113.7" })).status, 200);
});

test("rejected origins do not spend rate budget, and the handler never reads proxy headers", async () => {
  const { handler } = await makeHandler();
  for (let i = 0; i < 40; i++) {
    const req = new Request("https://juniper.example/mcp", {
      method: "POST",
      headers: { origin: "https://evil.example", "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" },
      body: "{}",
    });
    assert.equal((await handler(req, { clientId: "203.0.113.7" })).status, 403);
  }
  assert.equal((await handler(mcpRequest(rpc("tools/list", {})), { clientId: "203.0.113.7" })).status, 200);
  // Calls without a ctx share the "unknown" client; a spoofed header does not give a fresh budget.
  for (let i = 0; i < 30; i++) {
    const req = mcpRequest(rpc("tools/list", {}));
    req.headers.set("cf-connecting-ip", `10.0.0.${i}`);
    req.headers.set("x-forwarded-for", `10.0.1.${i}`);
    assert.equal((await handler(req)).status, 200);
  }
  assert.equal((await handler(mcpRequest(rpc("tools/list", {})))).status, 429);
});

// ---- construction and failure ---------------------------------------------------------------

test("construction rejects a malformed config", async () => {
  const good = await juniperConfig();
  const storage = new InMemoryStorage();
  const now = () => NOW;
  const build = (config, over = {}) => () => createJuniperHandler({ storage, config, now, ...over });
  assert.doesNotThrow(build(good));
  assert.throws(build({ ...good, origin: "" }), TypeError);
  assert.throws(build({ ...good, allowedOrigins: "https://assistant.example" }), TypeError);
  assert.throws(build({ ...good, allowedOrigins: [1] }), TypeError);
  assert.throws(build({ ...good, privateJwk: { kty: "OKP", crv: "Ed25519", x: good.publicJwk.x } }), TypeError, "private JWK without d");
  assert.throws(build({ ...good, publicJwk: null }), TypeError);
  assert.throws(build({ ...good, seeded: null }), TypeError);
  assert.throws(build({ ...good, seeded: { "bad-ref": { income_monthly: 0, exemption_on_file: null } } }), TypeError);
  assert.throws(build({ ...good, seeded: { [MARIA_CASE]: { income_monthly: "0", exemption_on_file: null } } }), TypeError);
  assert.throws(build({ ...good, seeded: { [MARIA_CASE]: { income_monthly: 0, exemption_on_file: 5 } } }), TypeError);
  assert.throws(build({ ...good, seeded: { [MARIA_CASE]: { income_monthly: -1, exemption_on_file: null } } }), TypeError);
  assert.throws(build(good, { storage: {} }), TypeError, "storage must implement the interface");
  assert.throws(build(good, { now: null }), TypeError);
  assert.throws(build(null), TypeError);
});

test("a public key that does not belong to the private key is a construction error", async () => {
  const good = await juniperConfig();
  const other = await generateKeyPair();
  assert.throws(() => createJuniperHandler({ storage: new InMemoryStorage(), config: { ...good, publicJwk: other.publicJwk }, now: () => NOW }), /key/i);
});

test("the sign-then-verify self-test fails for a private key that only looks like the public one", async () => {
  const good = await keyPair();
  const other = await generateKeyPair();
  assert.equal(await keyPairMatches(good.privateJwk, good.publicJwk), true);
  assert.equal(await keyPairMatches(other.privateJwk, good.publicJwk), false);
  const forged = { ...other.privateJwk, x: good.publicJwk.x };
  assert.equal(await keyPairMatches(forged, good.publicJwk), false);
  assert.equal(await keyPairMatches({ nonsense: true }, good.publicJwk), false);

  // The handler built from the forged key passes the cheap check but refuses to serve.
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const config = await juniperConfig({ privateJwk: forged });
    const handler = createJuniperHandler({ storage: new InMemoryStorage(), config, now: () => NOW });
    const res = await handler(mcpRequest(rpc("tools/list", {})));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "internal" });
    checkStandardHeaders(res, assert.equal);
    assert.equal(res.headers.get("access-control-allow-origin"), CALLER_ORIGIN);
    const keys = await handler(new Request("https://juniper.example/.well-known/juniper-keys.json"));
    assert.equal(keys.status, 500, "a handler that cannot sign does not publish a key either");
  } finally {
    console.error = original;
  }
  assert.ok(errors.length > 0);
  assert.equal(JSON.stringify(errors).includes(forged.d), false, "the private key is never logged");
});

test("an unexpected failure is a 500 with no stack and no secret, and the key is never logged", async () => {
  const { privateJwk } = await keyPair();
  const storage = new InMemoryStorage();
  storage.incrReceipts = async () => {
    throw new Error(`boom ${privateJwk.d}`);
  };
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const { handler } = await makeHandler({ storage });
    const res = await handler(mcpRequest(rpc("tools/call", { name: "submit_verification", arguments: { form_hash: FORM_HASH, attestation_hashes: [] } })));
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { error: "internal" });
    assert.equal(text.includes(privateJwk.d), false);
    assert.equal(text.includes("boom"), false);
    checkStandardHeaders(res, assert.equal);
  } finally {
    console.error = original;
  }
  assert.ok(errors.length > 0);
  assert.equal(JSON.stringify(errors).includes(privateJwk.d), false);
  assert.equal(JSON.stringify(errors).includes("boom"), false, "only a fixed line and the error class are logged");
});
