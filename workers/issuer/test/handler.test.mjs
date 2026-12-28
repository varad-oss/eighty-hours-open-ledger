import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { verifyBundle, VERIFIER_VERSION } from "@ohl/ledger/verify";
import { MerkleLog, hashLeaf, verifyInclusion } from "@ohl/ledger/merkle";
import { verifyTreeHead } from "@ohl/ledger/sth";
import { attestationLeaf, verifyAttestationSignature } from "@ohl/ledger/attest";
import { canonicalize } from "@ohl/ledger/canonical";
import { sha256Hex, verifyDetached } from "@ohl/ledger/crypto";
import { createIssuerHandler, REBIND_LIMITS } from "../src/handler.js";
import { InMemoryStorage, DurableObjectStorageAdapter } from "../src/storage.js";
import { FakeDoStorage } from "./helpers/fake-do.mjs";
import { NOW, NOVEMBER, COMMIT_A, COMMIT_B, WALLET_ORIGIN, world, makeHandler, issue, issueBody, issueRequest, getJson, issuerConfig, published } from "./helpers/setup.mjs";

const MINUTE = 60_000;
const ENTRIES = "/.well-known/attest-entries.json";
const commitment = (/** @type {number} */ i) => i.toString(16).padStart(64, "0");

/** The ledger's real verifier on a bundle, with the world's pinned context and the handler's published log. */
async function verify(world, bundle, over = {}, handler = published.get(bundle.attestation.issuer_origin)) {
  return verifyBundle(bundle, world.ctx({ publishedLog: async () => (await getJson(handler, ENTRIES)).json, ...over }));
}

test("a valid code returns a bundle that passes the real verifier v2", async () => {
  const { handler, world } = await makeHandler();
  const { res, json } = await issue(handler);
  assert.equal(res.status, 200);
  const { attestation, sig, log, vouchers } = json.bundle;
  assert.equal(attestation.v, "attest.v1");
  assert.equal(attestation.kind, "hours");
  assert.equal(attestation.hours, 24);
  assert.equal(attestation.activity_type, "food_bank");
  assert.equal(attestation.issuer_origin, "https://northgate.tri-river.example");
  assert.equal(attestation.issuer_network, "Tri-River Food Network (fictional)");
  assert.equal(attestation.ein, "99-0000001");
  assert.equal(attestation.subject_commitment, COMMIT_A);
  assert.deepEqual(attestation.period, NOVEMBER);
  assert.deepEqual(attestation.point_of_contact, { name: "Pat Example", phone: "555-0100" });
  assert.equal(attestation.issued_at, "2026-11-19T12:00:00.000Z");
  assert.match(attestation.nonce, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(typeof sig, "string");
  assert.equal(log.log_id, "ohl-northgate");
  assert.equal(log.leaf_index, 0);
  assert.equal(log.size, 1);
  assert.equal(log.sth.head.size, 1);
  assert.equal(log.sth.head.ts, "2026-11-19T12:00:00.000Z");
  assert.deepEqual(log.sth.head.totals_by_period, { "2026-11": 24 });
  assert.deepEqual(log.sth.head.capacity_by_period, { "2026-11": 100 });
  assert.equal(vouchers.length, 3);

  const verdict = await verify(world, json.bundle);
  assert.equal(verdict.version, VERIFIER_VERSION);
  assert.deepEqual(
    verdict.checks.map((c) => [c.id, c.ok]),
    [
      ["signature", true],
      ["binding", true],
      ["log_inclusion", true],
      ["capacity_issuer", true],
      ["capacity_umbrella", true],
      ["period", true],
      ["replay", true],
      ["plausibility", true],
    ],
  );
  assert.equal(verdict.ok, true);
});

test("an idempotent repeat returns the identical attestation, appends no leaf and counts hours once", async () => {
  const { handler, storage, world } = await makeHandler();
  const first = await issue(handler);
  await issue(handler, { roster_id: "NG-0002", code: "9034" }); // the log grows between the two requests
  const repeat = await issue(handler);
  assert.equal(repeat.res.status, 200);
  assert.equal(canonicalize(repeat.json.bundle.attestation), canonicalize(first.json.bundle.attestation));
  assert.equal(repeat.json.bundle.sig, first.json.bundle.sig);
  assert.equal(repeat.json.bundle.attestation.nonce, first.json.bundle.attestation.nonce);
  assert.equal(repeat.json.bundle.log.leaf_index, 0);
  assert.equal(repeat.json.bundle.log.size, 2, "the proof is against the current head, not the first one");
  assert.equal(repeat.json.bundle.log.sth.head.size, 2);
  assert.equal((await storage.getLeafHashes()).length, 2, "no third leaf");
  assert.deepEqual(await storage.getTotals(), { "2026-11": 32 }, "24 + 8, each counted once");
  assert.deepEqual(repeat.json.bundle.log.sth.head.totals_by_period, { "2026-11": 32 });
  assert.equal((await verify(world, repeat.json.bundle)).ok, true);
});

// Ruling 25: a valid code with a new commitment replaces the statement for that member and month. Two
// browsers hold two commitments; both are served, the month's hours count once, and only the newest passes.
test("a second commitment gets a replacement statement, and the hours count once", async () => {
  const { handler, storage, world } = await makeHandler();
  const first = await issue(handler);
  const second = await issue(handler, { subject_commitment: COMMIT_B });
  assert.equal(second.res.status, 200);
  const att = second.json.bundle.attestation;
  assert.equal(att.subject_commitment, COMMIT_B);
  assert.equal(att.supersedes, 0, "it names the leaf it replaces");
  assert.equal("supersedes" in first.json.bundle.attestation, false);
  assert.equal(att.hours, 24);
  assert.equal(second.json.bundle.log.leaf_index, 1);
  assert.equal((await storage.getLeafHashes()).length, 2);
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 }, "unchanged by the second");
  assert.deepEqual(second.json.bundle.log.sth.head.totals_by_period, { "2026-11": 24 });

  assert.equal((await verify(world, second.json.bundle)).ok, true);
  const replaced = await verify(world, first.json.bundle);
  assert.equal(replaced.ok, false);
  assert.equal(replaced.checks.find((c) => c.id === "log_inclusion")?.reason, "superseded");
});

test("the commitment that was replaced can take the hours back, and a repeat of the current one adds nothing", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler);
  const b = await issue(handler, { subject_commitment: COMMIT_B });
  const again = await issue(handler, { subject_commitment: COMMIT_B });
  assert.equal(again.json.bundle.sig, b.json.bundle.sig);
  assert.equal((await storage.getLeafHashes()).length, 2);
  const back = await issue(handler);
  assert.equal(back.res.status, 200);
  assert.equal(back.json.bundle.attestation.subject_commitment, COMMIT_A);
  assert.equal(back.json.bundle.attestation.supersedes, 1);
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 });
});

test("a wrong code replaces nothing", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler);
  const other = await issue(handler, { code: "0000", subject_commitment: COMMIT_B });
  assert.equal(other.res.status, 403);
  assert.equal((await storage.getLeafHashes()).length, 1);
});

test("replacements are limited to 2 an hour from one client, and the current statement still repeats", async () => {
  assert.deepEqual(REBIND_LIMITS, { perClientPerHour: 2, perHour: 3, total: 5 });
  const { handler, clock, storage } = await makeHandler();
  const one = { clientId: "203.0.113.1" };
  await issue(handler, { subject_commitment: commitment(0) }, one);
  for (let i = 1; i <= 2; i++) {
    assert.equal((await issue(handler, { subject_commitment: commitment(i) }, one)).res.status, 200, `replacement ${i}`);
  }
  const refused = await issue(handler, { subject_commitment: commitment(3) }, one);
  assert.equal(refused.res.status, 429);
  assert.deepEqual(refused.json, { error: "rebind_rate_limited" });
  assert.equal(refused.res.headers.get("retry-after"), "3600");
  assert.equal(refused.res.headers.get("access-control-expose-headers"), "Retry-After", "a browser on another origin may read the wait");
  assert.equal((await storage.getLeafHashes()).length, 3);
  assert.equal((await issue(handler, { subject_commitment: commitment(2) }, one)).res.status, 200, "a repeat is not a replacement");
  assert.equal((await issue(handler, { subject_commitment: commitment(4) }, { clientId: "203.0.113.2" })).res.status, 200, "another client is not locked out");
  clock.t = new Date(NOW.getTime() + 60 * MINUTE);
  assert.equal((await issue(handler, { subject_commitment: commitment(3) }, one)).res.status, 200, "an hour later");
});

test("replacements are limited to 3 an hour for one member and month across all clients", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler, { subject_commitment: commitment(0) });
  for (let i = 1; i <= 3; i++) {
    const res = await issue(handler, { subject_commitment: commitment(i) }, { clientId: `203.0.113.${i}` });
    assert.equal(res.res.status, 200, `replacement ${i}`);
  }
  const refused = await issue(handler, { subject_commitment: commitment(4) }, { clientId: "198.51.100.1" });
  assert.equal(refused.res.status, 429);
  assert.deepEqual(refused.json, { error: "rebind_rate_limited" });
  assert.equal((await storage.getLeafHashes()).length, 4);
  assert.equal((await issue(handler, { roster_id: "NG-0002", code: "9034" })).res.status, 200, "other members are not limited");
});

// Replacing recycles one volunteer's hours across many cases, one at a time.
test("60 attempts to reuse one ordinary volunteer's month for new cases stop at the limit", async () => {
  const { handler, clock, storage } = await makeHandler();
  let accepted = 0;
  let last;
  for (let i = 0; i < 60; i++) {
    clock.t = new Date(NOW.getTime() + i * 6 * MINUTE);
    const res = await issue(handler, { subject_commitment: commitment(i) }, { clientId: `203.0.113.${i % 6}` });
    accepted += res.res.status === 200 ? 1 : 0;
    last = res;
  }
  assert.equal(accepted, 1 + REBIND_LIMITS.total, "the first statement and five replacements");
  assert.equal(last?.res.status, 409);
  assert.deepEqual(last?.json, { error: "rebind_limit_reached" });
  assert.equal((await storage.getLeafHashes()).length, 6);
});

test("a member's month has a lifetime cap on replacements", async () => {
  const { handler, clock, storage } = await makeHandler({ over: { rebindLimits: { perClientPerHour: 10, perHour: 30, total: 2 } } });
  await issue(handler, { subject_commitment: commitment(0) });
  await issue(handler, { subject_commitment: commitment(1) });
  await issue(handler, { subject_commitment: commitment(2) });
  clock.t = new Date(NOW.getTime() + 24 * 60 * MINUTE);
  const refused = await issue(handler, { subject_commitment: commitment(3) });
  assert.equal(refused.res.status, 409);
  assert.deepEqual(refused.json, { error: "rebind_limit_reached" });
  assert.equal((await storage.getLeafHashes()).length, 3);
  assert.equal((await issue(handler, { subject_commitment: commitment(2) })).res.status, 200, "the current statement still repeats");
});

test("the published log lists each leaf's hash, month, hours and what it replaces, and nothing about a person", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler);
  await issue(handler, { roster_id: "NG-0002", code: "9034" });
  await issue(handler, { subject_commitment: COMMIT_B });
  const { res, json } = await getJson(handler, ENTRIES, { origin: "https://anyone.example" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(Object.keys(json).sort(), ["entries", "sig", "sth", "v"]);
  assert.equal(json.v, "attest-entries.v1");
  const leaves = await storage.getLeafHashes();
  assert.deepEqual(json.entries, [
    { leaf_hash: leaves[0], month: "2026-11", hours: 24, supersedes: null },
    { leaf_hash: leaves[1], month: "2026-11", hours: 8, supersedes: null },
    { leaf_hash: leaves[2], month: "2026-11", hours: 24, supersedes: 0 },
  ]);
  const keys = (await getJson(handler, "/.well-known/attest-keys.json")).json;
  assert.equal(await verifyTreeHead(keys.publicJwk, json.sth), true);
  assert.equal(json.sth.head.size, 3);
  assert.equal(json.sth.head.root, await new MerkleLog(leaves).root());
  assert.deepEqual(json.sth.head.totals_by_period, { "2026-11": 32 });
  assert.equal(await verifyDetached(keys.publicJwk, new TextEncoder().encode(canonicalize({ v: json.v, sth: json.sth, entries: json.entries })), json.sig), true);
  for (const secret of ["NG-0001", "NG-0002", COMMIT_A, COMMIT_B, "4821", "9034"]) {
    assert.ok(!JSON.stringify(json.entries).includes(secret), secret);
  }
});

test("an unknown roster id gets 404 unknown_member and nothing is appended", async () => {
  const { handler, storage } = await makeHandler();
  for (const id of ["NG-9999", "constructor", "__proto__", "toString"]) {
    const { res, json } = await issue(handler, { roster_id: id });
    assert.equal(res.status, 404, id);
    assert.deepEqual(json, { error: "unknown_member" }, id);
  }
  assert.deepEqual(await storage.getLeafHashes(), []);
  assert.deepEqual(await storage.getTotals(), {});
});

test("a wrong code gets 403 bad_code and appends nothing", async () => {
  const { handler, storage } = await makeHandler();
  for (const code of ["0000", "4821 ", "482", "48211", ""]) {
    const { res, json } = await issue(handler, { code });
    assert.equal(res.status, code === "" ? 400 : 403, JSON.stringify(code));
    assert.equal(json.error, code === "" ? "bad_request" : "bad_code", JSON.stringify(code));
  }
  assert.deepEqual(await storage.getLeafHashes(), []);
});

test("five failed codes lock the roster id for ten minutes, then the right code works", async () => {
  const { handler, clock } = await makeHandler();
  for (let i = 0; i < 4; i++) {
    assert.equal((await issue(handler, { code: `000${i}` })).res.status, 403);
  }
  const fifth = await issue(handler, { code: "0004" });
  assert.equal(fifth.res.status, 403, "the fifth failure is still a plain 403");
  const locked = await issue(handler);
  assert.equal(locked.res.status, 429);
  assert.deepEqual(locked.json, { error: "too_many_attempts" });
  assert.equal(locked.res.headers.get("retry-after"), "600");
  assert.equal(locked.res.headers.get("access-control-expose-headers"), "Retry-After");
  const other = await issue(handler, { roster_id: "NG-0002", code: "9034" });
  assert.equal(other.res.status, 200, "other roster ids are not locked");
  clock.t = new Date(NOW.getTime() + 10 * MINUTE - 1);
  assert.equal((await issue(handler)).res.status, 429, "one millisecond before the window ends");
  clock.t = new Date(NOW.getTime() + 10 * MINUTE);
  const ok = await issue(handler);
  assert.equal(ok.res.status, 200);
  assert.equal(ok.json.bundle.attestation.hours, 24);
});

test("four failed codes followed by the right code still succeeds", async () => {
  const { handler } = await makeHandler();
  for (let i = 0; i < 4; i++) {
    await issue(handler, { code: `000${i}` });
  }
  assert.equal((await issue(handler)).res.status, 200);
});

test("hours always come from the roster: a request carrying hours is refused", async () => {
  const { handler, storage } = await makeHandler();
  const bad = await issue(handler, { hours: 999 });
  assert.equal(bad.res.status, 400);
  assert.deepEqual(bad.json, { error: "bad_request", fields: ["hours"] });
  assert.deepEqual(await storage.getLeafHashes(), []);
  const nested = await issue(handler, { period: { ...NOVEMBER, hours: 999 } });
  assert.equal(nested.res.status, 400);
  assert.deepEqual(nested.json, { error: "bad_request", fields: ["period"] });
  const good = await issue(handler);
  assert.equal(good.json.bundle.attestation.hours, 24);
  const second = await issue(handler, { roster_id: "NG-0002", code: "9034" });
  assert.equal(second.json.bundle.attestation.hours, 8);
});

test("a period that is not exactly one calendar month is 400", async () => {
  const { handler, storage } = await makeHandler();
  const bad = [
    { start: "2026-11-01", end: "2026-11-15" },
    { start: "2026-11-02", end: "2026-11-30" },
    { start: "2026-11-01", end: "2026-12-01" },
    { start: "2026-02-01", end: "2026-02-29" },
    { start: "2026-13-01", end: "2026-13-31" },
    { start: "2026-11-30", end: "2026-11-01" },
    { start: "2026-11-01" },
    { start: "11/01/2026", end: "11/30/2026" },
    "2026-11",
    null,
  ];
  for (const period of bad) {
    const { res, json } = await issue(handler, { period });
    assert.equal(res.status, 400, JSON.stringify(period));
    assert.deepEqual(json, { error: "bad_request", fields: ["period"] }, JSON.stringify(period));
  }
  assert.deepEqual(await storage.getLeafHashes(), []);
  const feb = await issue(handler, { period: { start: "2027-02-01", end: "2027-02-28" } });
  assert.equal(feb.res.status, 404, "a real calendar month is accepted by the shape check (and has no record)");
});

test("a month with no record is 404 no_record_for_period and appends nothing", async () => {
  const { handler, storage } = await makeHandler();
  const noHours = await issue(handler, { roster_id: "NG-0003", code: "1177" });
  assert.equal(noHours.res.status, 404);
  assert.deepEqual(noHours.json, { error: "no_record_for_period" });
  const december = await issue(handler, { period: { start: "2026-12-01", end: "2026-12-31" } });
  assert.equal(december.res.status, 404);
  assert.deepEqual(december.json, { error: "no_record_for_period" });
  assert.deepEqual(await storage.getLeafHashes(), []);
  assert.deepEqual(await storage.getTotals(), {});
});

test("a body of 4097 bytes is 413 before any JSON parsing; 4096 bytes is parsed", async () => {
  const { handler } = await makeHandler();
  const parse = mock.method(JSON, "parse");
  try {
    const big = await handler(issueRequest("x".repeat(4097)));
    assert.equal(big.status, 413);
    assert.equal(parse.mock.callCount(), 0, "JSON.parse was not reached");
    parse.mock.restore();
    assert.deepEqual(await big.json(), { error: "payload_too_large" });
  } finally {
    parse.mock.restore();
  }
  const padded = JSON.stringify({ ...issueBody(), pad: "" });
  const exact = padded.slice(0, -2) + "p".repeat(4096 - padded.length) + padded.slice(-2);
  assert.equal(new TextEncoder().encode(exact).length, 4096);
  const res = await handler(issueRequest(exact));
  assert.equal(res.status, 400, "parsed, then refused as an unknown field, not as too large");
  assert.deepEqual(await res.json(), { error: "bad_request", fields: ["pad"] });
});

test("a streamed body is cut off at the cap and not read to the end", async () => {
  const { handler } = await makeHandler();
  let pulls = 0;
  const chunk = new TextEncoder().encode("y".repeat(1000));
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > 200) {
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
  });
  const req = new Request("https://issuer.example/issue", { method: "POST", headers: { origin: WALLET_ORIGIN }, body: stream, duplex: "half" });
  const res = await handler(req);
  assert.equal(res.status, 413);
  assert.ok(pulls < 20, `read ${pulls} chunks`);
});

test("a declared Content-Length over the cap is 413 without reading", async () => {
  const { handler } = await makeHandler();
  const req = new Request("https://issuer.example/issue", {
    method: "POST",
    headers: { origin: WALLET_ORIGIN, "content-length": "999999" },
    body: "{}",
  });
  assert.equal((await handler(req)).status, 413);
});

test("malformed JSON is 400 bad_json", async () => {
  const { handler } = await makeHandler();
  for (const body of ["{not json", "", "undefined", '{"roster_id":'.padEnd(40, " ")]) {
    const res = await handler(issueRequest(body));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: "bad_json" }, JSON.stringify(body));
  }
  const invalidUtf8 = new Request("https://issuer.example/issue", { method: "POST", headers: { origin: WALLET_ORIGIN }, body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) });
  const res = await handler(invalidUtf8);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "bad_json" });
});

test("a deeply nested JSON body under the cap is 400, not a crash", async () => {
  const { handler } = await makeHandler();
  const depth = 2040; // two bytes per level keeps it under 4096
  const arrays = "[".repeat(depth) + "]".repeat(depth);
  const top = await handler(issueRequest(arrays));
  assert.equal(top.status, 400);
  assert.deepEqual(await top.json(), { error: "bad_request", fields: ["body"] });
  const nested = await handler(issueRequest(`{"roster_id":${"[".repeat(1000)}${"]".repeat(1000)},"code":"4821"}`));
  assert.equal(nested.status, 400);
  assert.deepEqual(await nested.json(), { error: "bad_request", fields: ["roster_id", "period", "subject_commitment"] });
  const objects = `{"a":`.repeat(600) + "1" + "}".repeat(600);
  assert.ok(objects.length < 4096);
  const deepObjects = await handler(issueRequest(objects));
  assert.equal(deepObjects.status, 400);
});

test("the body is validated field by field", async () => {
  const { handler } = await makeHandler();
  const cases = [
    [{}, ["roster_id", "code", "period", "subject_commitment"]],
    [issueBody({ roster_id: 5 }), ["roster_id"]],
    [issueBody({ roster_id: "has space" }), ["roster_id"]],
    [issueBody({ code: 4821 }), ["code"]],
    [issueBody({ subject_commitment: "ABCD" }), ["subject_commitment"]],
    [issueBody({ subject_commitment: "AB".repeat(32) }), ["subject_commitment"]],
    [issueBody({ extra: 1, hours: 3 }), ["extra", "hours"]],
    [[1, 2], ["body"]],
    ["just a string", ["body"]],
    [null, ["body"]],
  ];
  for (const [body, fields] of cases) {
    const res = await handler(issueRequest(JSON.stringify(body)));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: "bad_request", fields }, JSON.stringify(body));
  }
});

test("CORS: preflight echoes only allowed origins on /issue and uses * on well-known and proof paths", async () => {
  const { handler } = await makeHandler();
  const pre = (path, origin) =>
    handler(new Request(`https://issuer.example${path}`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } }));

  const allowed = await pre("/issue", WALLET_ORIGIN);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), WALLET_ORIGIN);
  assert.equal(allowed.headers.get("vary"), "Origin");
  assert.equal(allowed.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  assert.equal(allowed.headers.get("access-control-allow-headers"), "Content-Type, Accept, MCP-Protocol-Version");
  assert.equal(allowed.headers.get("access-control-max-age"), "600");
  assert.equal(allowed.headers.get("access-control-allow-credentials"), null);

  const evil = await pre("/issue", "https://evil.example");
  assert.equal(evil.status, 204);
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
  assert.equal(evil.headers.get("vary"), "Origin");

  for (const path of ["/.well-known/attest-keys.json", "/.well-known/attest-log.json", "/.well-known/attest-vouchers.json", "/proof?index=0"]) {
    const res = await pre(path, "https://anywhere.example");
    assert.equal(res.status, 204, path);
    assert.equal(res.headers.get("access-control-allow-origin"), "*", path);
    assert.equal(res.headers.get("access-control-allow-credentials"), null, path);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS", path);
  }
  const noOrigin = await handler(new Request("https://issuer.example/issue", { method: "OPTIONS" }));
  assert.equal(noOrigin.status, 204);
  assert.equal(noOrigin.headers.get("access-control-allow-origin"), null);
});

test("a POST from a disallowed origin is 403 origin_not_allowed and has no side effects", async () => {
  const { handler, storage } = await makeHandler();
  const res = await handler(issueRequest(issueBody(), { origin: "https://evil.example" }));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "origin_not_allowed" });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  assert.equal(res.headers.get("vary"), "Origin");
  assert.deepEqual(await storage.getLeafHashes(), []);
  const allowed = await handler(issueRequest(issueBody(), { origin: "https://juniper.example" }));
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://juniper.example");
  assert.equal(allowed.headers.get("vary"), "Origin");
});

test("public read endpoints answer * and never vary on origin", async () => {
  const { handler } = await makeHandler();
  for (const path of ["/.well-known/attest-keys.json", "/.well-known/attest-log.json", "/.well-known/attest-vouchers.json"]) {
    const { res } = await getJson(handler, path, { origin: "https://anywhere.example" });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("access-control-allow-origin"), "*", path);
    assert.equal(res.headers.get("access-control-allow-credentials"), null, path);
  }
});

test("every response is JSON, no-store and carries the CORS method and header lists", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler);
  const requests = [
    issueRequest(issueBody()),
    issueRequest(issueBody({ code: "0000" })),
    issueRequest(issueBody({ roster_id: "NG-9999" })),
    issueRequest(issueBody({ hours: 1 })),
    issueRequest("{nope"),
    issueRequest("z".repeat(5000)),
    issueRequest(issueBody(), { origin: "https://evil.example" }),
    issueRequest(issueBody({ roster_id: "NG-0003", code: "1177" })),
    new Request("https://issuer.example/.well-known/attest-keys.json"),
    new Request("https://issuer.example/.well-known/attest-log.json"),
    new Request("https://issuer.example/.well-known/attest-vouchers.json"),
    new Request("https://issuer.example/proof?index=0&size=1"),
    new Request("https://issuer.example/proof?index=7&size=1"),
    new Request("https://issuer.example/proof"),
    new Request("https://issuer.example/debug/last-request"),
    new Request("https://issuer.example/nowhere"),
    new Request("https://issuer.example/issue"),
    new Request("https://issuer.example/issue", { method: "OPTIONS", headers: { origin: WALLET_ORIGIN } }),
    new Request("https://issuer.example/.well-known/attest-keys.json", { method: "DELETE" }),
  ];
  for (const req of requests) {
    const res = await handler(req);
    const label = `${req.method} ${new URL(req.url).pathname} -> ${res.status}`;
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS", label);
    assert.equal(res.headers.get("access-control-allow-headers"), "Content-Type, Accept, MCP-Protocol-Version", label);
    assert.equal(res.headers.get("access-control-max-age"), "600", label);
    if (res.status !== 204) {
      assert.equal(res.headers.get("content-type"), "application/json", label);
      await res.json();
    }
  }
  assert.equal((await storage.getLeafHashes()).length, 1);
});

test("two simultaneous identical requests produce exactly one leaf", async () => {
  const { handler, storage } = await makeHandler();
  const [a, b] = await Promise.all([handler(issueRequest(issueBody())), handler(issueRequest(issueBody()))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const [ja, jb] = [await a.json(), await b.json()];
  assert.equal(ja.bundle.sig, jb.bundle.sig);
  assert.equal(ja.bundle.attestation.nonce, jb.bundle.attestation.nonce);
  assert.equal((await storage.getLeafHashes()).length, 1);
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 });
});

test("two simultaneous requests with different commitments are both served, and the hours count once", async () => {
  const { handler, storage } = await makeHandler();
  const results = await Promise.all([
    handler(issueRequest(issueBody({ subject_commitment: COMMIT_A }))),
    handler(issueRequest(issueBody({ subject_commitment: COMMIT_B }))),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal((await storage.getLeafHashes()).length, 2);
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 });
});

test("the signed tree head verifies with the published key and matches the proofs", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler);
  await issue(handler, { roster_id: "NG-0002", code: "9034" });
  const keys = (await getJson(handler, "/.well-known/attest-keys.json")).json;
  assert.deepEqual(Object.keys(keys).sort(), ["ein", "issuer_network", "issuer_origin", "publicJwk", "v"]);
  assert.equal(keys.v, "attest-keys.v1");
  assert.equal(keys.issuer_origin, "https://northgate.tri-river.example");
  assert.equal(keys.issuer_network, "Tri-River Food Network (fictional)");
  assert.equal(keys.ein, "99-0000001");
  assert.equal(keys.publicJwk.d, undefined, "no private material");

  const sth = (await getJson(handler, "/.well-known/attest-log.json")).json;
  assert.equal(await verifyTreeHead(keys.publicJwk, sth), true);
  assert.equal(sth.head.log_id, "ohl-northgate");
  assert.equal(sth.head.size, 2);
  const log = new MerkleLog(await storage.getLeafHashes());
  assert.equal(sth.head.root, await log.root());
  assert.deepEqual(sth.head.totals_by_period, { "2026-11": 32 });

  for (const index of [0, 1]) {
    const { res, json } = await getJson(handler, `/proof?index=${index}&size=2`);
    assert.equal(res.status, 200);
    assert.deepEqual(json, { leaf_index: index, size: 2, proof: await log.inclusionProof(index, 2) });
    const leafHash = (await storage.getLeafHashes())[index];
    assert.equal(await verifyInclusion({ leafHash, index, size: 2, proof: json.proof, root: sth.head.root }), true);
  }
  const noSize = await getJson(handler, "/proof?index=1");
  assert.equal(noSize.json.size, 2, "size defaults to the current size");
  const old = await getJson(handler, "/proof?index=0&size=1");
  assert.deepEqual(old.json, { leaf_index: 0, size: 1, proof: [] });
});

test("an empty log has a signed head of size zero", async () => {
  const { handler, issuer } = await makeHandler();
  const sth = (await getJson(handler, "/.well-known/attest-log.json")).json;
  assert.equal(await verifyTreeHead(issuer.publicJwk, sth), true);
  assert.equal(sth.head.size, 0);
  assert.equal(sth.head.root, await sha256Hex(""));
  assert.deepEqual(sth.head.totals_by_period, {});
});

test("/proof refuses out-of-range and malformed parameters with 400", async () => {
  const { handler } = await makeHandler();
  await issue(handler);
  for (const q of ["index=1&size=1", "index=0&size=2", "index=0&size=0", "index=-1", "index=abc", "index=1.5", "size=1", "", "index=0&size=99999999999999999999"]) {
    const { res, json } = await getJson(handler, `/proof?${q}`);
    assert.equal(res.status, 400, q);
    assert.equal(typeof json.error, "string", q);
  }
});

test("vouchers are served as published", async () => {
  const { handler, issuer } = await makeHandler();
  const { res, json } = await getJson(handler, "/.well-known/attest-vouchers.json");
  assert.equal(res.status, 200);
  assert.deepEqual(json, { vouchers: issuer.vouchers });
});

test("basePath: two issuers behind one origin do not cross", async () => {
  const shared = "https://issuers.tri-river.example";
  const a = await makeHandler({ name: "northgate", over: { origin: shared, basePath: "/northgate" } });
  const b = await makeHandler({ name: "riverside", over: { origin: shared, basePath: "/riverside" } });
  const req = (base, path) => new Request(`https://issuers.tri-river.example${base}${path}`);
  const keysA = await (await a.handler(req("/northgate", "/.well-known/attest-keys.json"))).json();
  const keysB = await (await b.handler(req("/riverside", "/.well-known/attest-keys.json"))).json();
  assert.notDeepEqual(keysA.publicJwk, keysB.publicJwk);
  assert.equal(keysA.ein, "99-0000001");
  assert.equal(keysB.ein, "99-0000002");

  assert.equal((await a.handler(req("/riverside", "/.well-known/attest-keys.json"))).status, 404, "wrong base path");
  assert.equal((await a.handler(req("", "/.well-known/attest-keys.json"))).status, 404, "no base path");
  assert.equal((await a.handler(req("/northgateX", "/issue"))).status, 404, "prefix must end at a path boundary");

  const res = await a.handler(issueRequest(issueBody(), { path: "/northgate/issue", base: shared }));
  assert.equal(res.status, 200);
  const { bundle } = await res.json();
  assert.equal(await verifyAttestationSignature(keysA.publicJwk, bundle), true);
  assert.equal(await verifyAttestationSignature(keysB.publicJwk, bundle), false, "the other issuer's key does not verify it");
  assert.equal(await verifyTreeHead(keysA.publicJwk, bundle.log.sth), true);
  assert.equal(await verifyTreeHead(keysB.publicJwk, bundle.log.sth), false);
  assert.equal((await b.storage.getLeafHashes()).length, 0, "nothing reached the other issuer");

  const cross = await b.handler(issueRequest(issueBody(), { path: "/northgate/issue", base: shared }));
  assert.equal(cross.status, 404);
  assert.equal((await b.storage.getLeafHashes()).length, 0);

  const preflight = await a.handler(new Request(`${shared}/northgate/issue`, { method: "OPTIONS", headers: { origin: WALLET_ORIGIN } }));
  assert.equal(preflight.headers.get("access-control-allow-origin"), WALLET_ORIGIN);
});

test("an exemption for a clinic roster entry has a category and valid_until, no hours, and leaves totals alone", async () => {
  const { handler, storage, world } = await makeHandler({
    name: "riverbend",
    over: {
      roster: {
        "RB-0001": { activity_type: "exemption", exemption: { category: "medical_frailty", valid_until: "2027-03-31" } },
        "RB-0002": { activity_type: "exemption", exemption: { category: "medical_frailty", valid_until: "2026-10-31" } },
      },
      codes: { "RB-0001": "7351", "RB-0002": "2468" },
    },
  });
  const { res, json } = await issue(handler, { roster_id: "RB-0001", code: "7351" });
  assert.equal(res.status, 200);
  const a = json.bundle.attestation;
  assert.equal(a.kind, "exemption");
  assert.equal(a.exemption_category, "medical_frailty");
  assert.equal(a.valid_until, "2027-03-31");
  assert.equal(a.activity_type, "exemption");
  assert.equal("hours" in a, false);
  assert.deepEqual(await storage.getTotals(), {});
  assert.deepEqual(json.bundle.log.sth.head.totals_by_period, {});
  assert.equal((await storage.getLeafHashes()).length, 1);
  const verdict = await verify(world, json.bundle, { issuerKind: () => "exemption" });
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks.filter((c) => !c.ok)));
  assert.deepEqual(verdict.checks.find((c) => c.id === "capacity_issuer"), { id: "capacity_issuer", ok: true, reason: "n/a_exemption" });

  const lapsed = await issue(handler, { roster_id: "RB-0002", code: "2468" });
  assert.equal(lapsed.res.status, 404, "an exemption that ended before the month has no record for it");
  assert.deepEqual(lapsed.json, { error: "no_record_for_period" });
});

test("the nonce is fresh per attestation and 16 random bytes", async () => {
  const { handler } = await makeHandler();
  const a = await issue(handler);
  const b = await issue(handler, { roster_id: "NG-0002", code: "9034" });
  assert.notEqual(a.json.bundle.attestation.nonce, b.json.bundle.attestation.nonce);
});

test("debug: last request is available only when enabled, with the code redacted", async () => {
  const off = await makeHandler();
  await issue(off.handler);
  assert.equal((await getJson(off.handler, "/debug/last-request", { origin: WALLET_ORIGIN })).res.status, 404);

  const on = await makeHandler({ over: { debug: true } });
  assert.equal((await getJson(on.handler, "/debug/last-request", { origin: WALLET_ORIGIN })).res.status, 404, "nothing received yet");
  await issue(on.handler);
  const { res, json } = await getJson(on.handler, "/debug/last-request", { origin: WALLET_ORIGIN });
  assert.equal(res.status, 200);
  assert.deepEqual(json, issueBody({ code: "[redacted]" }));
  assert.equal(res.headers.get("access-control-allow-origin"), WALLET_ORIGIN);
  const evil = await getJson(on.handler, "/debug/last-request", { origin: "https://evil.example" });
  assert.equal(evil.res.status, 403);
  assert.equal(evil.res.headers.get("access-control-allow-origin"), null);
});

test("unknown routes are 404 and wrong methods are 405", async () => {
  const { handler } = await makeHandler();
  const nowhere = await getJson(handler, "/nowhere");
  assert.equal(nowhere.res.status, 404);
  assert.deepEqual(nowhere.json, { error: "not_found" });
  const get = await getJson(handler, "/issue");
  assert.equal(get.res.status, 405);
  assert.deepEqual(get.json, { error: "method_not_allowed" });
  const post = await handler(new Request("https://issuer.example/.well-known/attest-log.json", { method: "POST", body: "{}" }));
  assert.equal(post.status, 405);
});

test("an unexpected failure is a 500 that leaks no stack, secret or key", async () => {
  const secret = "hunter2-do-not-leak";
  const storage = new InMemoryStorage();
  storage.getLeafHashes = async () => {
    throw new Error(`database exploded: ${secret}`);
  };
  const { handler, issuer } = await makeHandler({ storage });
  const logged = [];
  const spy = mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")));
  try {
    for (const req of [issueRequest(issueBody()), new Request("https://issuer.example/.well-known/attest-log.json"), new Request("https://issuer.example/proof?index=0")]) {
      const res = await handler(req);
      assert.equal(res.status, 500);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { error: "internal" });
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes("at "), false);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
    }
  } finally {
    spy.mock.restore();
  }
  const everything = logged.join("\n");
  assert.equal(everything.includes(issuer.privateJwk.d), false, "the private key is never logged");
  assert.equal(everything.includes(secret), false, "error messages are not logged");
});

test("configuration mistakes fail at construction, not at request time", async () => {
  const issuer = await issuerConfig("northgate");
  assert.throws(() => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...issuer, privateJwk: undefined }, now: () => NOW }), TypeError);
  assert.throws(() => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...issuer, basePath: "northgate" }, now: () => NOW }), TypeError);
  assert.throws(() => createIssuerHandler({ storage: undefined, issuer, now: () => NOW }), TypeError);
});

// ---- Fix round 1: per-client lockout, per-roster ceiling, probe limit, counter cap, config checks ----

test("a locked client is refused even with the right code, while another client is served", async () => {
  const { handler, storage } = await makeHandler();
  const a = { clientId: "203.0.113.7" };
  const b = { clientId: "198.51.100.9" };
  for (let i = 0; i < 5; i++) {
    assert.equal((await issue(handler, { code: `000${i}` }, a)).res.status, 403);
  }
  const locked = await issue(handler, {}, a);
  assert.equal(locked.res.status, 429, "the right code does not unlock a locked client");
  assert.deepEqual(locked.json, { error: "too_many_attempts" });
  const other = await issue(handler, {}, b);
  assert.equal(other.res.status, 200, "a different client is not locked");
  assert.equal((await issue(handler, {}, a)).res.status, 429, "success elsewhere does not clear the lock");
  assert.equal((await storage.getAttempts("NG-0001|203.0.113.7")).length, 5, "counters are keyed by roster id and client");
  assert.equal((await storage.getAttempts("NG-0001|198.51.100.9")).length, 0);
});

test("the right code does not clear a client's own counter", async () => {
  const { handler, storage } = await makeHandler();
  const c = { clientId: "203.0.113.7" };
  await issue(handler, { code: "0000" }, c);
  await issue(handler, {}, c);
  assert.equal((await storage.getAttempts("NG-0001|203.0.113.7")).length, 1);
});

test("fifty failures from many clients lock the roster id for everyone until the window slides", async () => {
  const { handler, clock } = await makeHandler();
  for (let client = 0; client < 10; client++) {
    for (let i = 0; i < 5; i++) {
      assert.equal((await issue(handler, { code: `99${i}` }, { clientId: `10.0.0.${client}` })).res.status, 403);
    }
  }
  const fresh = await issue(handler, {}, { clientId: "10.0.1.1" });
  assert.equal(fresh.res.status, 429, "a fresh client with the right code is refused: the roster ceiling is reached");
  assert.deepEqual(fresh.json, { error: "too_many_attempts" });
  const otherMember = await issue(handler, { roster_id: "NG-0002", code: "9034" }, { clientId: "10.0.1.1" });
  assert.equal(otherMember.res.status, 200, "other roster ids are unaffected");
  clock.t = new Date(NOW.getTime() + 10 * MINUTE);
  assert.equal((await issue(handler, {}, { clientId: "10.0.1.1" })).res.status, 200, "the window has slid");
});

test("forty-nine failures across clients do not trip the roster ceiling", async () => {
  const { handler } = await makeHandler();
  for (let i = 0; i < 49; i++) {
    await issue(handler, { code: "0000" }, { clientId: `10.0.2.${i}` });
  }
  assert.equal((await issue(handler, {}, { clientId: "10.0.3.1" })).res.status, 200);
});

test("unknown-member probes are limited per client with one counter, not one per id", async () => {
  const { handler, storage } = await makeHandler();
  const c = { clientId: "203.0.113.7" };
  for (let i = 0; i < 20; i++) {
    const { res, json } = await issue(handler, { roster_id: `NG-9${String(i).padStart(3, "0")}` }, c);
    assert.equal(res.status, 404);
    assert.deepEqual(json, { error: "unknown_member" });
  }
  const blocked = await issue(handler, { roster_id: "NG-9999" }, c);
  assert.equal(blocked.res.status, 429);
  assert.deepEqual(blocked.json, { error: "too_many_attempts" });
  assert.equal(storage.attemptCounterCount(), 1, "a single probe:<client> counter");
  assert.equal((await storage.getAttempts("probe:203.0.113.7")).length, 20);
  assert.equal((await storage.getAttempts("NG-9000|203.0.113.7")).length, 0);
  assert.equal((await storage.getAttempts("roster:NG-9000")).length, 0);
  assert.equal((await issue(handler, { roster_id: "NG-9999" }, { clientId: "198.51.100.9" })).res.status, 404, "another client still gets 404");
  assert.equal((await issue(handler, {}, c)).res.status, 200, "probing does not lock real members for that client");
});

test("20,000 distinct clients cannot grow attempt storage past the cap", async () => {
  const { handler, storage } = await makeHandler();
  for (let i = 0; i < 20_000; i++) {
    await handler(issueRequest(issueBody({ roster_id: "NG-9999" })), { clientId: `c${i}` });
  }
  assert.equal(storage.attemptCounterCount(), 10_000);
  assert.deepEqual(await storage.getAttempts("probe:c19999"), [NOW.getTime()], "the newest counters survive");
});

test("a smaller configured cap is honoured and expired counters are pruned on each write", async () => {
  const { handler, storage, clock } = await makeHandler({ over: { maxAttemptKeys: 5 } });
  for (let i = 0; i < 30; i++) {
    await handler(issueRequest(issueBody({ roster_id: "NG-9999" })), { clientId: `c${i}` });
  }
  assert.equal(storage.attemptCounterCount(), 5);
  clock.t = new Date(NOW.getTime() + 10 * MINUTE);
  await handler(issueRequest(issueBody({ roster_id: "NG-9999" })), { clientId: "late" });
  assert.equal(storage.attemptCounterCount(), 1, "everything older than the window is gone");
});

test("client ids are made safe and default to unknown", async () => {
  const { handler, storage } = await makeHandler();
  await issue(handler, { code: "0000" }, { clientId: "a|b/../c d" });
  assert.equal((await storage.getAttempts("NG-0001|a_b_.._c_d")).length, 1);
  await issue(handler, { code: "0000" }, { clientId: /** @type {any} */ (42) });
  await issue(handler, { code: "0000" });
  assert.equal((await storage.getAttempts("NG-0001|unknown")).length, 2);
  await issue(handler, { code: "0000" }, { clientId: "x".repeat(500) });
  assert.equal((await storage.getAttempts(`NG-0001|${"x".repeat(64)}`)).length, 1);
});

test("the handler ignores address headers: only ctx.clientId counts", async () => {
  const { handler } = await makeHandler();
  for (let i = 0; i < 5; i++) {
    const req = issueRequest(issueBody({ code: `000${i}` }));
    req.headers.set("cf-connecting-ip", `10.9.9.${i}`);
    req.headers.set("x-forwarded-for", `10.8.8.${i}`);
    await handler(req);
  }
  const res = await handler(issueRequest(issueBody()));
  assert.equal(res.status, 429, "all five failures landed on the one default client");
});

test("capacity is not enforced by the issuer: totals can exceed it and the verifier catches that", async () => {
  const w = await world();
  const { handler } = await makeHandler({
    over: { capacityByPeriod: { "2026-11": 20 }, vouchers: await w.vouchers("northgate", { capacity: 20, month: "2026-11" }) },
  });
  const { res, json } = await issue(handler);
  assert.equal(res.status, 200, "24 hours are issued although the capacity is 20");
  assert.equal(json.bundle.log.sth.head.totals_by_period["2026-11"], 24);
  assert.equal(json.bundle.log.sth.head.capacity_by_period["2026-11"], 20);
  const verdict = await verify(w, json.bundle);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.checks.find((c) => c.id === "capacity_issuer"), { id: "capacity_issuer", ok: false, reason: "capacity_exceeded" });
});

test("every response carries X-Content-Type-Options: nosniff", async () => {
  const { handler } = await makeHandler();
  await issue(handler);
  const requests = [
    issueRequest(issueBody()),
    issueRequest("{nope"),
    issueRequest("z".repeat(5000)),
    issueRequest(issueBody(), { origin: "https://evil.example" }),
    new Request("https://issuer.example/.well-known/attest-keys.json"),
    new Request("https://issuer.example/.well-known/attest-log.json"),
    new Request("https://issuer.example/proof?index=9"),
    new Request("https://issuer.example/nowhere"),
    new Request("https://issuer.example/issue"),
    new Request("https://issuer.example/issue", { method: "OPTIONS", headers: { origin: WALLET_ORIGIN } }),
  ];
  for (const req of requests) {
    const res = await handler(req);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${req.method} ${new URL(req.url).pathname} -> ${res.status}`);
  }
});

test("a public key that does not match the private key is refused", async () => {
  const w = await world();
  const base = await issuerConfig("northgate");
  // Different public key: caught at construction.
  assert.throws(() => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...base, publicJwk: w.issuers.riverside.publicJwk }, now: () => NOW }), /does not match/);
  // Right x but another key's d: passes the structural check, fails the sign-and-verify self-test on first use.
  const forged = { ...base.privateJwk, d: w.issuers.riverside.privateJwk.d };
  const handler = createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...base, privateJwk: forged }, now: () => NOW });
  const spy = mock.method(console, "error", () => {});
  try {
    const res = await handler(issueRequest(issueBody()));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "internal" });
  } finally {
    spy.mock.restore();
  }
});

test("roster, codes and exemption shapes are validated at construction", async () => {
  const base = await issuerConfig("northgate");
  const build = (over) => () => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...base, ...over }, now: () => NOW });
  assert.throws(build({ roster: { "NG-1": { activity_type: "food_bank", display_name: "Real Name" } } }), /unknown field/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "food_bank", display_name_hash: "abc" } } }), /unknown field/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "" } } }), /activity_type/);
  assert.throws(build({ roster: { "bad id": { activity_type: "food_bank" } } }), /roster ids/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", hours_by_period: { "2026-13": 4 } } } }), /hours_by_period/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", hours_by_period: { "2026-11": -1 } } } }), /hours_by_period/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", hours_by_period: { "2026-11": 2.5 } } } }), /hours_by_period/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", exemption: { category: "c", valid_until: "2027-3-1" } } } }), /valid_until/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", exemption: { category: "c", valid_until: "2027-02-30" } } } }), /valid_until/);
  assert.throws(build({ roster: { "NG-1": { activity_type: "x", exemption: { category: "", valid_until: "2027-03-01" } } } }), /category/);
  assert.throws(build({ codes: { "NG-0001": "" } }), /codes/);
  assert.throws(build({ codes: { "NG-0001": 4821 } }), /codes/);
  assert.throws(build({ capacityByPeriod: { "2026-11": -1 } }), /capacityByPeriod/);
  assert.throws(build({ pointOfContact: { name: "x" } }), /pointOfContact/);
  assert.throws(build({ maxAttemptKeys: 0 }), /maxAttemptKeys/);
  assert.doesNotThrow(build({}));
});

// ---- Clinic roster: private_note is never emitted; allowedExemptionCategories is checked at load ----

const SEEDED_NOTE = "QZX-seeded clinical note: managing a chronic condition under specialist care";

/** A clinic config whose roster member carries a private note and an exemption. */
async function clinicWithNote(over = {}) {
  return makeHandler({
    name: "riverbend",
    over: {
      debug: true,
      roster: {
        "RB-0001": { activity_type: "exemption", private_note: SEEDED_NOTE, exemption: { category: "medically_frail", valid_until: "2027-03-31" } },
      },
      allowedExemptionCategories: ["medically_frail", "caregiver_of_young_child"],
      ...over,
    },
  });
}

test("a roster member's private_note is accepted and never appears in any response, the log, proof, debug or well-known files", async () => {
  const { handler, storage } = await clinicWithNote();
  const seen = [];
  const note = async (label, res) => {
    const text = await res.text();
    seen.push([label, text]);
    // The debug route echoes the last request: read it after every request that reached the handler.
    const debug = await handler(new Request("https://issuer.example/debug/last-request", { headers: { origin: WALLET_ORIGIN } }));
    seen.push([`debug after ${label}`, await debug.text()]);
    return text;
  };
  const issued = await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "7351" })));
  assert.equal(issued.status, 200);
  await note("issue", issued.clone());
  const bundle = (await issued.json()).bundle;
  assert.equal(bundle.attestation.exemption_category, "medically_frail");
  assert.equal(Object.keys(bundle.attestation).some((k) => /note/i.test(k)), false);
  await note("issue again", await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "7351" }))));
  await note("wrong code", await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "0000" }))));
  await note("no record", await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "7351", period: { start: "2027-06-01", end: "2027-06-30" } }))));
  await note("other subject", await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "7351", subject_commitment: COMMIT_B }))));
  await note("unknown member", await handler(issueRequest(issueBody({ roster_id: "RB-9999" }))));
  await note("bad json", await handler(issueRequest("{")));
  await note("bad field", await handler(issueRequest(issueBody({ roster_id: "RB-0001", code: "7351", extra: "x" }))));
  for (const path of ["/proof?index=0", "/proof?index=9", "/debug/last-request", "/.well-known/attest-keys.json", "/.well-known/attest-log.json", "/.well-known/attest-vouchers.json", "/nope"]) {
    await note(path, await handler(new Request(`https://issuer.example${path}`, { headers: { origin: WALLET_ORIGIN } })));
  }
  for (const [label, text] of seen) {
    assert.ok(!text.includes("QZX"), `${label} leaks the private note`);
    assert.ok(!/clinical|chronic|specialist/i.test(text), `${label} leaks note words`);
  }
  assert.ok(!JSON.stringify(await storage.getTotals()).includes("QZX"));
  assert.ok(!JSON.stringify([...(await storage.getLeafHashes())]).includes("QZX"));
});

test("private_note must be a string, and a bad one is refused without echoing it", async () => {
  const base = await issuerConfig("riverbend");
  const build = (note) => () => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...base, roster: { "RB-0001": { activity_type: "exemption", private_note: note } } }, now: () => NOW });
  assert.doesNotThrow(build("a note"));
  for (const bad of [7, null, { k: SEEDED_NOTE }, [SEEDED_NOTE], true]) {
    assert.throws(build(bad), (error) => /private_note/.test(error.message) && !error.message.includes("QZX"));
  }
  assert.throws(build("x".repeat(2001)), /private_note/);
});

test("allowedExemptionCategories: a roster exemption outside the list is refused at construction, without echoing the note", async () => {
  const base = await issuerConfig("riverbend");
  const build = (category, allowed = ["medically_frail", "in_treatment_program"]) => () =>
    createIssuerHandler({
      storage: new InMemoryStorage(),
      issuer: { ...base, allowedExemptionCategories: allowed, roster: { "RB-0001": { activity_type: "exemption", private_note: SEEDED_NOTE, exemption: { category, valid_until: "2027-03-31" } } } },
      now: () => NOW,
    });
  assert.doesNotThrow(build("medically_frail"));
  assert.doesNotThrow(build("in_treatment_program"));
  assert.throws(build("medical_frailty"), /exemption category.*allowedExemptionCategories/);
  assert.throws(build("Medically_Frail"), /allowedExemptionCategories/);
  assert.throws(build("medically_frail", []), /allowedExemptionCategories/, "an empty list allows nothing");
  assert.throws(build("medically_frail", "medically_frail"), /allowedExemptionCategories/);
  assert.throws(build("medically_frail", ["ok", 3]), /allowedExemptionCategories/);
  assert.throws(build("medically_frail", ["ok", ""]), /allowedExemptionCategories/);
  assert.throws(build("medically_frail", ["a", "a"]), /allowedExemptionCategories/);
  assert.throws(build("__proto__", ["medically_frail"]), /allowedExemptionCategories/);
  for (const bad of ["medical_frailty"]) {
    assert.throws(build(bad), (error) => !error.message.includes("QZX"));
  }
});

test("without allowedExemptionCategories any non-blank category still loads (existing configs are unchanged)", async () => {
  const base = await issuerConfig("riverbend");
  assert.doesNotThrow(() => createIssuerHandler({ storage: new InMemoryStorage(), issuer: base, now: () => NOW }));
});

// ---- Fix round 2: eviction priority protects roster ceilings; the prune scan is skipped under the cap ----

const storageKinds = [
  ["InMemoryStorage", () => new InMemoryStorage()],
  ["DurableObjectStorageAdapter", () => new DurableObjectStorageAdapter({ storage: new FakeDoStorage() })],
];

/** 200 junk clients, each probing one unknown roster id (one `probe:` counter each). */
async function junkFlood(handler, count = 200, prefix = "junk") {
  for (let i = 0; i < count; i++) {
    await handler(issueRequest(issueBody({ roster_id: "NG-9999" })), { clientId: `${prefix}${i}` });
  }
}

for (const [kind, makeStorage] of storageKinds) {
  test(`${kind}: a junk-client flood cannot lift a tripped roster ceiling (cap 200)`, async () => {
    const { handler } = await makeHandler({ storage: makeStorage(), over: { maxAttemptKeys: 200 } });
    for (let client = 0; client < 10; client++) {
      for (let i = 0; i < 5; i++) {
        assert.equal((await issue(handler, { code: `99${i}` }, { clientId: `10.0.0.${client}` })).res.status, 403);
      }
    }
    assert.equal((await issue(handler, {}, { clientId: "fresh-1" })).res.status, 429, "the ceiling is tripped");
    await junkFlood(handler);
    assert.equal((await issue(handler, {}, { clientId: "fresh-2" })).res.status, 429, "200 junk probes did not reset it");
    const wrong = await issue(handler, { code: "0000" }, { clientId: "fresh-3" });
    assert.equal(wrong.res.status, 429, "a wrong code from a fresh client is refused too, not 403");
  });

  test(`${kind}: a locked client's counter survives a junk flood (cap 200)`, async () => {
    const { handler } = await makeHandler({ storage: makeStorage(), over: { maxAttemptKeys: 200 } });
    const victim = { clientId: "203.0.113.7" };
    for (let i = 0; i < 5; i++) {
      await issue(handler, { code: `000${i}` }, victim);
    }
    assert.equal((await issue(handler, {}, victim)).res.status, 429);
    await junkFlood(handler, 400);
    assert.equal((await issue(handler, {}, victim)).res.status, 429, "still locked after 400 junk probes");
    assert.equal((await issue(handler, {}, { clientId: "someone-else" })).res.status, 200);
  });

  test(`${kind}: an expired roster counter is evicted once the cap is exceeded`, async () => {
    const { handler, storage, clock } = await makeHandler({ storage: makeStorage(), over: { maxAttemptKeys: 20 } });
    await issue(handler, { code: "0000" }, { clientId: "a" });
    assert.equal((await storage.getAttempts("roster:NG-0001")).length, 1);
    clock.t = new Date(NOW.getTime() + 10 * MINUTE);
    await junkFlood(handler, 25);
    assert.deepEqual(await storage.getAttempts("roster:NG-0001"), [], "expired, so it went with the other expired counters");
    assert.deepEqual(await storage.getAttempts("NG-0001|a"), []);
  });
}

test("on the failure path under the cap no attempts row is listed", async () => {
  const fake = new FakeDoStorage();
  const { handler } = await makeHandler({ storage: new DurableObjectStorageAdapter({ storage: fake }), over: { maxAttemptKeys: 200 } });
  for (let i = 0; i < 5; i++) {
    assert.equal((await issue(handler, { code: `000${i}` }, { clientId: `c${i}` })).res.status, 403);
  }
  await issue(handler, { roster_id: "NG-9999" }, { clientId: "p" });
  assert.deepEqual(fake.listCalls, [], "no list call at all");
  assert.equal(fake.attemptCounterCount(), 7, "five client counters, the roster counter and one probe");
  await junkFlood(handler, 200);
  assert.ok(fake.listCalls.length > 0, "the scan runs once the cap is exceeded");
  assert.ok(fake.attemptCounterCount() <= 200);
  assert.deepEqual(new Set(fake.listCalls), new Set(["attempts:"]));
});

// ---- Registered commitments: a volunteer and month signed for one case only ----

/** The northgate roster with NG-0001's November registered to one commitment. */
const REGISTERED = {
  "NG-0001": { activity_type: "food_bank", hours_by_period: { "2026-11": 24, "2026-10": 16 }, registered_commitments: { "2026-11": COMMIT_A } },
  "NG-0002": { activity_type: "food_bank", hours_by_period: { "2026-11": 8 } },
};

test("a registered month accepts its commitment only: any other is refused with nothing logged, and it repeats forever", async () => {
  const { handler, storage, clock } = await makeHandler({ over: { roster: REGISTERED } });
  const early = await issue(handler, { subject_commitment: COMMIT_B });
  assert.equal(early.res.status, 409, "refused even before the registered one was ever asked for");
  assert.deepEqual(early.json, { error: "commitment_not_registered" });
  assert.equal((await storage.getLeafHashes()).length, 0);

  const first = await issue(handler);
  assert.equal(first.res.status, 200);
  for (let i = 0; i < 40; i++) {
    clock.t = new Date(NOW.getTime() + i * MINUTE);
    assert.equal((await issue(handler, { subject_commitment: commitment(i) }, { clientId: `203.0.113.${i}` })).res.status, 409);
    const again = await issue(handler, {}, { clientId: `198.51.100.${i}` });
    assert.equal(again.json.bundle.sig, first.json.bundle.sig);
  }
  assert.equal((await storage.getLeafHashes()).length, 1);
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 });

  const wrong = await issue(handler, { code: "0000", subject_commitment: COMMIT_B });
  assert.equal(wrong.res.status, 403, "the code is checked first: nobody learns what is registered without it");
  assert.equal((await issue(handler, { period: { start: "2026-10-01", end: "2026-10-31" }, subject_commitment: COMMIT_B })).res.status, 200, "another month is not registered");
  assert.equal((await issue(handler, { roster_id: "NG-0002", code: "9034", subject_commitment: COMMIT_B })).res.status, 200, "another member is not");
});

test("an older statement for another commitment is replaced by the registered one whatever the limits say, once", async () => {
  // The log as it is before the registration: other visitors replaced each other until the limits were used up.
  const before = await makeHandler();
  for (let i = 0; i < 40; i++) {
    before.clock.t = new Date(NOW.getTime() + i * 61 * MINUTE);
    await issue(before.handler, { subject_commitment: commitment(i) });
  }
  assert.equal((await issue(before.handler, { subject_commitment: COMMIT_A })).res.status, 409, "the limit is used up");
  assert.equal((await before.storage.getLeafHashes()).length, 6);

  const { handler, storage, world } = await makeHandler({ over: { roster: REGISTERED }, storage: before.storage });
  const healed = await issue(handler);
  assert.equal(healed.res.status, 200);
  assert.equal(healed.json.bundle.attestation.subject_commitment, COMMIT_A);
  assert.equal(healed.json.bundle.attestation.supersedes, 5);
  const again = await issue(handler);
  assert.equal(again.json.bundle.sig, healed.json.bundle.sig);
  assert.equal((await storage.getLeafHashes()).length, 7, "one replacement, then repeats");
  assert.deepEqual(await storage.getTotals(), { "2026-11": 24 });
  const verdict = await verify(world, again.json.bundle);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.replaces, 6);
});

test("registered_commitments are validated at construction like the other roster fields", async () => {
  const base = await issuerConfig("northgate");
  const build = (value) => () => createIssuerHandler({ storage: new InMemoryStorage(), issuer: { ...base, roster: { "NG-1": { activity_type: "x", registered_commitments: value } } }, now: () => NOW });
  assert.doesNotThrow(build({ "2026-11": COMMIT_A }));
  assert.doesNotThrow(build({}));
  for (const bad of [null, "x", [], { "2026-13": COMMIT_A }, { "2026-11": "ab" }, { "2026-11": COMMIT_A.toUpperCase() }, { "2026-11": 7 }]) {
    assert.throws(build(bad), /registered_commitments/, JSON.stringify(bad));
  }
});

test("strangers' wrong codes cannot lock out the registered commitment; a client's own five still do", async () => {
  const { handler, storage } = await makeHandler({ over: { roster: REGISTERED } });
  for (let i = 0; i < 50; i += 1) {
    await issue(handler, { code: "0000", subject_commitment: COMMIT_B }, { clientId: `198.51.100.${i % 25}` });
  }
  assert.equal((await issue(handler, { subject_commitment: COMMIT_B }, { clientId: "203.0.113.1" })).res.status, 429, "any other commitment meets the ceiling");
  assert.equal((await issue(handler, {}, { clientId: "203.0.113.1" })).res.status, 200, "the registered one does not");
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await issue(handler, { code: "0000" }, { clientId: "203.0.113.2" })).res.status, 403);
  }
  assert.equal((await issue(handler, {}, { clientId: "203.0.113.2" })).res.status, 429);
  assert.equal((await storage.getLeafHashes()).length, 1);
});

test("an issuer stops before its log is longer than verifiers read; a statement already issued is still returned", async () => {
  const { handler, storage } = await makeHandler();
  const first = await issue(handler);
  assert.equal(first.res.status, 200);
  const real = storage.getLeafHashes.bind(storage);
  storage.getLeafHashes = async () => {
    const leaves = await real();
    return [...leaves, ...new Array(20_000 - leaves.length).fill("0".repeat(64))];
  };
  const full = await issue(handler, { subject_commitment: COMMIT_B });
  assert.deepEqual([full.res.status, full.json.error], [503, "log_full"]);
  storage.getLeafHashes = real;
  assert.equal((await real()).length, 1, "nothing was added");
  assert.equal((await issue(handler)).res.status, 200);
});
