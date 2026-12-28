import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, sha256Hex } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import { ANCHOR_PINS } from "../src/anchors-pin.js";
import { signVoucher } from "../src/binding.js";
import { signTreeHead } from "../src/sth.js";
import { MerkleLog, hashLeaf } from "../src/merkle.js";
import { ENTRIES_PATH, signPublishedLog } from "../src/published-log.js";
import { verifyBundle } from "../src/verify.js";
import {
  ANCHORS_VERSION,
  anchorsMatchPin,
  createVerifyContext,
  fetchPublicJson,
  findIssuer,
  issuerBaseUrl,
  pinnedSigners,
  umbrellaOfAnchors,
  validateAnchors,
  vouchersFor,
} from "../src/anchors.js";
import { buildWorld, MONTH, NOW, PROGRAM_PERIOD, UMBRELLA_ORIGIN } from "./helpers/world.mjs";

const world = await buildWorld();
const NETWORK = "Tri-River Food Network (fictional)";
const UMBRELLA_EIN = "99-0000003";
const SIGNER_NAMES = { "tri-river-food": "Tri-River (fictional)", "state-coverage-office": "State office (fictional)", "primary-care-association": "PCA (fictional)" };

/** A complete anchors document for the fictional world: two umbrella pantries and an umbrella. */
async function buildAnchors(over = {}, names = ["northgate", "riverside"]) {
  const issuers = [];
  for (const name of names) {
    const i = world.issuers[name];
    issuers.push({
      origin: i.origin,
      network: NETWORK,
      base_path: "",
      ein: i.ein,
      name: `${name} (fictional)`,
      kind: "hours",
      vouchers: await world.vouchers(name, { network: NETWORK, capacity: 100 }),
    });
  }
  const umbrella = {
    origin: UMBRELLA_ORIGIN,
    network: "tri_river_food",
    ein: UMBRELLA_EIN,
    name: "Tri-River Food Network (fictional)",
    signer: "tri-river-food",
    members: issuers.map((i) => ({ origin: i.origin, network: i.network })),
    capacity_voucher: await signVoucher(world.signers["tri-river-food"].privateJwk, {
      v: "voucher.v1",
      kind: "capacity",
      signer: "tri-river-food",
      issuer_origin: UMBRELLA_ORIGIN,
      issuer_network: "tri_river_food",
      ein: UMBRELLA_EIN,
      capacity_by_period: { [MONTH]: 300 },
      umbrella_origin: UMBRELLA_ORIGIN,
      issued_at: "2026-10-01T00:00:00Z",
      expires_at: "2027-10-01T00:00:00Z",
    }),
  };
  return {
    v: ANCHORS_VERSION,
    _note: "FICTIONAL test anchors",
    profile: "test",
    juniper_origin: "https://juniper.example",
    program_period: PROGRAM_PERIOD,
    max_hours_per_period: 160,
    pinned: Object.fromEntries(Object.entries(world.pinned).map(([id, { publicJwk }]) => [id, { name: SIGNER_NAMES[id], publicJwk }])),
    bmf: world.bmf,
    issuers,
    umbrellas: [umbrella],
    ...over,
  };
}

/** A fake network: url -> JSON. Records every URL asked for. */
function fakeNet(entries) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (!Object.hasOwn(entries, url)) {
      throw new Error(`HTTP 404 ${url}`);
    }
    return structuredClone(entries[url]);
  };
  fn.calls = calls;
  return fn;
}

const keyDoc = (i) => ({ v: "attest-keys.v1", issuer_origin: i.origin, issuer_network: NETWORK, ein: i.ein, publicJwk: i.publicJwk });
const head = (key, logId, totals) =>
  signTreeHead(key, { log_id: logId, size: 4, root: "ab".repeat(32), ts: "2026-11-18T00:00:00.000Z", totals_by_period: totals, capacity_by_period: { [MONTH]: 100 } });

/**
 * A member's published log: one entry per hours figure given, under a head that signs `totals` (by default
 * the sum of the entries).
 */
async function publishedLog(key, logId, hours, totals, entriesOver) {
  const entries = entriesOver ?? (await Promise.all(hours.map(async (h, i) => ({ leaf_hash: await hashLeaf(new TextEncoder().encode(`${logId}-${i}`)), month: MONTH, hours: h, supersedes: null }))));
  const tree = new MerkleLog(entries.map((e) => e.leaf_hash));
  const sth = await signTreeHead(key, {
    log_id: logId,
    size: entries.length,
    root: await tree.root(),
    ts: "2026-11-18T00:00:00.000Z",
    totals_by_period: totals ?? { [MONTH]: entries.reduce((sum, e) => sum + e.hours, 0) },
    capacity_by_period: { [MONTH]: 100 },
  });
  return signPublishedLog(key, { sth, entries });
}

const entriesUrl = (i) => `${i.origin}${ENTRIES_PATH}`;

/** The whole fictional network: keys and published logs for the pantries. */
async function network({ northgate = 30, riverside = 20, riverbend, over = {} } = {}) {
  const n = world.issuers.northgate;
  const r = world.issuers.riverside;
  const b = world.issuers.riverbend;
  return fakeNet({
    ...(riverbend === undefined ? {} : { [`${b.origin}/.well-known/attest-keys.json`]: keyDoc(b), [entriesUrl(b)]: await publishedLog(b.privateJwk, "ohl-riverbend", [riverbend]) }),
    [`${n.origin}/.well-known/attest-keys.json`]: keyDoc(n),
    [`${r.origin}/.well-known/attest-keys.json`]: keyDoc(r),
    [entriesUrl(n)]: await publishedLog(n.privateJwk, "ohl-northgate", [northgate]),
    [entriesUrl(r)]: await publishedLog(r.privateJwk, "ohl-riverside", [riverside]),
    ...over,
  });
}

const errorsOf = (anchors) => validateAnchors(anchors).errors;

test("validateAnchors accepts a complete document", async () => {
  assert.deepEqual(validateAnchors(await buildAnchors()), { ok: true, errors: [] });
});

test("validateAnchors rejects anything that is not the right document", async () => {
  assert.deepEqual(validateAnchors(null), { ok: false, errors: ["anchors:not_object"] });
  assert.deepEqual(validateAnchors([]), { ok: false, errors: ["anchors:not_object"] });
  assert.ok(errorsOf({ ...(await buildAnchors()), v: "trust-anchors.v0" }).includes("v:invalid"));
  assert.ok(errorsOf({ ...(await buildAnchors()), juniper_origin: "https://juniper.example/path" }).includes("juniper_origin:invalid"));
  assert.ok(errorsOf({ ...(await buildAnchors()), program_period: { start: "2026-12-01", end: "2026-11-01" } }).includes("program_period:invalid"));
  assert.ok(errorsOf({ ...(await buildAnchors()), max_hours_per_period: 0 }).includes("max_hours_per_period:invalid"));
  assert.ok(errorsOf({ ...(await buildAnchors()), pinned: {} }).includes("pinned:invalid"));
  assert.ok(errorsOf({ ...(await buildAnchors()), bmf: [] }).includes("bmf:invalid"));
});

test("validateAnchors refuses private key material anywhere", async () => {
  const a = await buildAnchors();
  a.pinned["tri-river-food"].publicJwk = { ...a.pinned["tri-river-food"].publicJwk, d: "AAAA" };
  assert.ok(errorsOf(a).includes("private_key_material"));
  const b = await buildAnchors();
  b.issuers[0].extra = { nested: [{ d: "x" }] };
  assert.ok(errorsOf(b).includes("private_key_material"));
});

test("validateAnchors refuses one key pinned under two ids", async () => {
  const a = await buildAnchors();
  a.pinned["state-coverage-office"].publicJwk = { ...a.pinned["tri-river-food"].publicJwk };
  assert.ok(errorsOf(a).includes("duplicate_key:state-coverage-office"));
});

test("validateAnchors refuses a malformed pinned key and an invalid signer id", async () => {
  const a = await buildAnchors();
  a.pinned["tri-river-food"].publicJwk = { kty: "OKP", crv: "Ed448", x: "AAAA" };
  assert.ok(errorsOf(a).includes("pinned_key:invalid:tri-river-food"));
  const b = await buildAnchors();
  b.pinned.__proto__ = undefined;
  Object.defineProperty(b.pinned, "constructor", { value: { publicJwk: b.pinned["tri-river-food"].publicJwk }, enumerable: true });
  // A signer id that collides with an Object.prototype name is refused, not trusted.
  assert.ok(errorsOf(b).includes("pinned_id:invalid:constructor"));
});

test("validateAnchors checks every issuer entry", async () => {
  const mutate = async (fn) => {
    const a = await buildAnchors();
    fn(a);
    return errorsOf(a);
  };
  assert.ok((await mutate((a) => (a.issuers[0].origin = "https://x.example/path"))).includes("issuer:0:origin"));
  assert.ok((await mutate((a) => (a.issuers[0].network = ""))).includes("issuer:0:network"));
  for (const bad of ["x", "/", "/a/", "//a", "/a//b", "/a/../b", "/a?x", "/a#b", "/a b", "/a\\b"]) {
    assert.ok((await mutate((a) => (a.issuers[0].base_path = bad))).includes("issuer:0:base_path"), bad);
  }
  assert.equal((await mutate((a) => (a.issuers[0].base_path = "/northgate"))).length, 0);
  assert.ok((await mutate((a) => (a.issuers[0].ein = "99-12"))).includes("issuer:0:ein"));
  assert.ok((await mutate((a) => (a.issuers[0].ein = "99-9999999"))).includes("issuer:0:ein_not_in_bmf"));
  assert.ok((await mutate((a) => (a.issuers[0].kind = "other"))).includes("issuer:0:kind"));
  assert.ok((await mutate((a) => a.issuers.push({ ...structuredClone(a.issuers[0]) }))).includes("issuer:2:duplicate_identity"));
});

test("validateAnchors checks every voucher against its issuer and the pinned signers", async () => {
  const mutate = async (fn) => {
    const a = await buildAnchors();
    fn(a);
    return errorsOf(a);
  };
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].voucher.ein = "99-0000004"))).includes("issuer:0:voucher:0:mismatch"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].voucher.issuer_origin = "https://other.example"))).includes("issuer:0:voucher:0:mismatch"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].voucher.issuer_network = "other_net"))).includes("issuer:0:voucher:0:mismatch"));
  // Every voucher in a shared-origin anchor must name its network.
  assert.ok((await mutate((a) => delete a.issuers[0].vouchers[0].voucher.issuer_network)).includes("issuer:0:voucher:0:no_network"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].voucher.signer = "stranger"))).includes("issuer:0:voucher:0:unpinned_signer"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].voucher.kind = "nope"))).includes("issuer:0:voucher:0:shape"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers[0].sig = 7))).includes("issuer:0:voucher:0:shape"));
  assert.ok((await mutate((a) => (a.issuers[0].vouchers = "no"))).includes("issuer:0:vouchers"));
});

test("validateAnchors checks the umbrellas", async () => {
  const mutate = async (fn) => {
    const a = await buildAnchors();
    fn(a);
    return errorsOf(a);
  };
  assert.ok((await mutate((a) => (a.umbrellas[0].signer = "stranger"))).includes("umbrella:0:unpinned_signer"));
  assert.ok((await mutate((a) => (a.umbrellas[0].members[0] = { origin: "https://nobody.example", network: NETWORK }))).includes("umbrella:0:member:0:unknown_issuer"));
  assert.ok((await mutate((a) => (a.umbrellas[0].ein = "99-9999999"))).includes("umbrella:0:ein_not_in_bmf"));
  assert.ok((await mutate((a) => (a.umbrellas[0].capacity_voucher.voucher.kind = "binding"))).includes("umbrella:0:capacity_voucher:shape"));
  assert.ok((await mutate((a) => (a.umbrellas[0].capacity_voucher.voucher.umbrella_origin = "https://x.example"))).includes("umbrella:0:capacity_voucher:mismatch"));
  assert.ok((await mutate((a) => (a.umbrellas[0].capacity_voucher.voucher.signer = "state-coverage-office"))).includes("umbrella:0:capacity_voucher:mismatch"));
  // One issuer may belong to a single umbrella only.
  assert.ok(
    (await mutate((a) => a.umbrellas.push({ ...structuredClone(a.umbrellas[0]), origin: "https://second.example", capacity_voucher: a.umbrellas[0].capacity_voucher }))).includes("issuer:0:in_two_umbrellas"),
  );
  assert.ok((await mutate((a) => (a.umbrellas = "no"))).includes("umbrellas:invalid"));
});

test("pinnedSigners returns only the key, never the name or anything else", async () => {
  const pinned = pinnedSigners(await buildAnchors());
  assert.deepEqual(Object.keys(pinned).sort(), ["primary-care-association", "state-coverage-office", "tri-river-food"]);
  for (const entry of Object.values(pinned)) {
    assert.deepEqual(Object.keys(entry), ["publicJwk"]);
    assert.deepEqual(Object.keys(entry.publicJwk).sort(), ["crv", "kty", "x"]);
  }
});

test("findIssuer, issuerBaseUrl, umbrellaOfAnchors and vouchersFor use the (origin, network) identity", async () => {
  const a = await buildAnchors();
  a.issuers[0].base_path = "/northgate";
  const n = world.issuers.northgate;
  assert.equal(findIssuer(a, n.origin, NETWORK)?.ein, n.ein);
  assert.equal(findIssuer(a, n.origin, "other_network"), null);
  assert.equal(findIssuer(a, "https://nobody.example", NETWORK), null);
  assert.equal(findIssuer(a, "constructor", "__proto__"), null);
  assert.equal(issuerBaseUrl(a, n.origin, NETWORK), `${n.origin}/northgate`);
  assert.equal(issuerBaseUrl(a, "https://nobody.example", NETWORK), null);
  assert.deepEqual(umbrellaOfAnchors(a, n.origin, NETWORK), { origin: UMBRELLA_ORIGIN, signer: "tri-river-food" });
  assert.equal(umbrellaOfAnchors(a, "https://nobody.example", NETWORK), undefined);
  const vouchers = vouchersFor(a, n.origin, NETWORK);
  assert.equal(vouchers.length, 3);
  vouchers[0].voucher.ein = "tampered";
  assert.notEqual(findIssuer(a, n.origin, NETWORK)?.vouchers[0].voucher.ein, "tampered", "vouchersFor returns copies");
  assert.deepEqual(vouchersFor(a, "https://nobody.example", NETWORK), []);
});

test("an issuer that is in no umbrella has umbrellaOf null", async () => {
  const a = await buildAnchors();
  a.umbrellas[0].members = a.umbrellas[0].members.slice(0, 1);
  assert.equal(umbrellaOfAnchors(a, world.issuers.riverside.origin, NETWORK), null);
  assert.notEqual(umbrellaOfAnchors(a, world.issuers.northgate.origin, NETWORK), null);
});

test("fetchKeys asks only the pinned issuer's own well-known URL, under its base path", async () => {
  const a = await buildAnchors();
  a.issuers[0].base_path = "/northgate";
  const n = world.issuers.northgate;
  const net = fakeNet({ [`${n.origin}/northgate/.well-known/attest-keys.json`]: keyDoc(n) });
  const ctx = createVerifyContext({ anchors: a, fetchJson: net, now: NOW });
  assert.deepEqual(await ctx.fetchKeys(n.origin, NETWORK), { publicJwk: { kty: "OKP", crv: "Ed25519", x: n.publicJwk.x } });
  assert.deepEqual(net.calls, [`${n.origin}/northgate/.well-known/attest-keys.json`]);
  // The same key is not fetched twice in one context.
  await ctx.fetchKeys(n.origin, NETWORK);
  assert.equal(net.calls.length, 1);
});

test("fetchKeys refuses an issuer Juniper has not pinned, without any request", async () => {
  const a = await buildAnchors();
  const net = fakeNet({});
  const ctx = createVerifyContext({ anchors: a, fetchJson: net, now: NOW });
  await assert.rejects(ctx.fetchKeys("https://helping-hands.example", NETWORK), /unknown_issuer/);
  await assert.rejects(ctx.fetchKeys(world.issuers.northgate.origin, "someone_elses_network"), /unknown_issuer/);
  assert.deepEqual(net.calls, []);
});

test("fetchKeys refuses a key document that names another identity or EIN", async () => {
  const a = await buildAnchors();
  const n = world.issuers.northgate;
  const url = `${n.origin}/.well-known/attest-keys.json`;
  const doc = keyDoc(n);
  for (const bad of [
    { ...doc, issuer_origin: "https://elsewhere.example" },
    { ...doc, issuer_network: "other" },
    { ...doc, ein: "99-0000009" },
    { ...doc, v: "attest-keys.v0" },
    { ...doc, publicJwk: { kty: "RSA", n: "x" } },
    { ...doc, publicJwk: undefined },
    null,
  ]) {
    const ctx = createVerifyContext({ anchors: a, fetchJson: fakeNet({ [url]: bad }), now: NOW });
    await assert.rejects(ctx.fetchKeys(n.origin, NETWORK), /bad_key_document/, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("umbrellaTotals sums the members' published entries and returns the vouched capacity", async () => {
  const net = await network({ northgate: 30, riverside: 20 });
  const ctx = createVerifyContext({ anchors: await buildAnchors(), fetchJson: net, now: NOW });
  assert.deepEqual(await ctx.umbrellaTotals(UMBRELLA_ORIGIN, MONTH), { total: 50, vouchedCapacity: 300 });
  // A member with nothing logged for the month contributes 0, from a log it signed.
  const r = world.issuers.riverside;
  const quiet = createVerifyContext({ anchors: await buildAnchors(), fetchJson: await network({ northgate: 30, over: { [entriesUrl(r)]: await publishedLog(r.privateJwk, "ohl-riverside", []) } }), now: NOW });
  assert.deepEqual(await quiet.umbrellaTotals(UMBRELLA_ORIGIN, MONTH), { total: 30, vouchedCapacity: 300 });
});

test("umbrellaTotals counts a replaced statement's hours once", async () => {
  const r = world.issuers.riverside;
  const first = { leaf_hash: "01".repeat(32), month: MONTH, hours: 20, supersedes: null };
  const log = await publishedLog(r.privateJwk, "ohl-riverside", [], { [MONTH]: 20 }, [first, { ...first, leaf_hash: "02".repeat(32), supersedes: 0 }]);
  const ctx = createVerifyContext({ anchors: await buildAnchors(), fetchJson: await network({ northgate: 30, over: { [entriesUrl(r)]: log } }), now: NOW });
  assert.deepEqual(await ctx.umbrellaTotals(UMBRELLA_ORIGIN, MONTH), { total: 50, vouchedCapacity: 300 });
});

test("umbrellaTotals never invents a total: every failure throws", async () => {
  const a = await buildAnchors();
  const n = world.issuers.northgate;
  const r = world.issuers.riverside;
  const stranger = await generateKeyPair();
  const cases = {
    "unknown umbrella": async () => [await network(), "https://nobody.example", MONTH, /unknown_umbrella/],
    "member log unreachable": async () => {
      const broken = fakeNet({ [`${n.origin}/.well-known/attest-keys.json`]: keyDoc(n), [`${r.origin}/.well-known/attest-keys.json`]: keyDoc(r), [entriesUrl(n)]: await publishedLog(n.privateJwk, "x", [1]) });
      return [broken, UMBRELLA_ORIGIN, MONTH, /HTTP 404/];
    },
    "log signed by another key": async () => [await network({ over: { [entriesUrl(r)]: await publishedLog(stranger.privateJwk, "x", [1]) } }), UMBRELLA_ORIGIN, MONTH, /bad_published_log/],
    "log with a tampered entry": async () => {
      const signed = await publishedLog(r.privateJwk, "x", [1]);
      signed.entries[0].hours = 0;
      return [await network({ over: { [entriesUrl(r)]: signed } }), UMBRELLA_ORIGIN, MONTH, /bad_published_log/];
    },
    "a head alone": async () => [await network({ over: { [entriesUrl(r)]: await head(r.privateJwk, "x", { [MONTH]: 1 }) } }), UMBRELLA_ORIGIN, MONTH, /bad_published_log/],
    "signed total below the entries": async () => [await network({ over: { [entriesUrl(r)]: await publishedLog(r.privateJwk, "x", [80], { [MONTH]: 8 }) } }), UMBRELLA_ORIGIN, MONTH, /totals_mismatch/],
    "month the umbrella did not vouch for": async () => [await network(), UMBRELLA_ORIGIN, "2030-01", /no_umbrella_capacity/],
    "prototype name as month": async () => [await network(), UMBRELLA_ORIGIN, "constructor", /no_umbrella_capacity/],
  };
  for (const [name, build] of Object.entries(cases)) {
    const [net, origin, month, expected] = await build();
    const ctx = createVerifyContext({ anchors: a, fetchJson: net, now: NOW });
    await assert.rejects(ctx.umbrellaTotals(origin, month), expected, name);
  }
});

test("umbrellaTotals refuses a capacity voucher that is forged, expired or not yet valid", async () => {
  const stranger = await generateKeyPair();
  const base = (await buildAnchors()).umbrellas[0].capacity_voucher.voucher;
  const forged = await signVoucher(stranger.privateJwk, base);
  const expired = await signVoucher(world.signers["tri-river-food"].privateJwk, { ...base, expires_at: "2026-11-01T00:00:00Z" });
  const early = await signVoucher(world.signers["tri-river-food"].privateJwk, { ...base, issued_at: "2026-12-01T00:00:00Z" });
  for (const [name, capacity_voucher, expected] of [["forged", forged, /bad_capacity_voucher/], ["expired", expired, /bad_capacity_voucher/], ["not yet valid", early, /bad_capacity_voucher/]]) {
    const a = await buildAnchors();
    a.umbrellas[0].capacity_voucher = capacity_voucher;
    const ctx = createVerifyContext({ anchors: a, fetchJson: await network(), now: NOW });
    await assert.rejects(ctx.umbrellaTotals(UMBRELLA_ORIGIN, MONTH), expected, name);
  }
});

test("umbrellaOf throws for an issuer Juniper does not know, so the check fails closed", async () => {
  const ctx = createVerifyContext({ anchors: await buildAnchors(), fetchJson: fakeNet({}), now: NOW });
  assert.deepEqual(ctx.umbrellaOf(world.issuers.northgate.origin, NETWORK), { origin: UMBRELLA_ORIGIN, signer: "tri-river-food" });
  assert.throws(() => ctx.umbrellaOf("https://nobody.example", NETWORK), /unknown_issuer/);
});

test("the context carries Juniper's published limits, a fresh nonce set and the pinned signers", async () => {
  const a = await buildAnchors();
  const ctx = createVerifyContext({ anchors: a, fetchJson: fakeNet({}), now: NOW });
  assert.equal(ctx.maxHoursPerPeriod, 160);
  assert.deepEqual(ctx.programPeriod, PROGRAM_PERIOD);
  assert.equal(ctx.now, NOW);
  assert.ok(ctx.seenNonces instanceof Set && ctx.seenNonces.size === 0);
  assert.deepEqual(Object.keys(ctx.pinned).sort(), Object.keys(pinnedSigners(a)).sort());
  assert.equal(ctx.bmf[UMBRELLA_EIN].status, "active");
  const shared = new Set(["x"]);
  assert.equal(createVerifyContext({ anchors: a, fetchJson: fakeNet({}), now: NOW, seenNonces: shared }).seenNonces, shared);
});

test("createVerifyContext refuses invalid anchors up front", async () => {
  const good = await buildAnchors();
  assert.throws(() => createVerifyContext({ anchors: { v: "x" }, fetchJson: fakeNet({}), now: NOW }), /invalid trust anchors/);
  assert.throws(() => createVerifyContext({ anchors: null, fetchJson: fakeNet({}), now: NOW }), /invalid trust anchors/);
  assert.throws(() => createVerifyContext({ anchors: good, fetchJson: fakeNet({}), now: new Date("nope") }), TypeError);
  assert.throws(() => createVerifyContext({ anchors: good, fetchJson: "not a function", now: NOW }), TypeError);
});

test("verifyBundle v2 passes a genuine bundle through a context built from the anchors", async () => {
  const a = await buildAnchors();
  const bundle = await world.bundle("northgate", { vouchers: vouchersFor(a, world.issuers.northgate.origin, NETWORK), totals: 30 });
  const own = { [entriesUrl(world.issuers.northgate)]: world.published(bundle) };
  const ctx = createVerifyContext({ anchors: a, fetchJson: await network({ riverside: 20, over: own }), now: NOW });
  const verdict = await verifyBundle(bundle, ctx);
  assert.deepEqual(verdict.checks.filter((c) => !c.ok), []);
  assert.equal(verdict.ok, true);
});

test("split-capacity exploit: each pantry under its own cap but together above the umbrella's is caught", async () => {
  const a = await buildAnchors();
  const bundle = await world.bundle("northgate", { vouchers: vouchersFor(a, world.issuers.northgate.origin, NETWORK), totals: 90 });
  const own = { [entriesUrl(world.issuers.northgate)]: world.published(bundle) };
  const ctx = createVerifyContext({ anchors: a, fetchJson: await network({ riverside: 90, over: own }), now: NOW });
  // 90 + 90 = 180 <= 300: fine. Raise both to 100 (their own cap) and the umbrella's 300 still holds,
  // so use a smaller umbrella cap to prove the aggregate is what trips.
  assert.equal((await verifyBundle(bundle, ctx)).ok, true);
  const small = await buildAnchors();
  small.umbrellas[0].capacity_voucher = await signVoucher(world.signers["tri-river-food"].privateJwk, { ...small.umbrellas[0].capacity_voucher.voucher, capacity_by_period: { [MONTH]: 150 } });
  const bad = await verifyBundle(bundle, createVerifyContext({ anchors: small, fetchJson: await network({ riverside: 90, over: own }), now: NOW }));
  assert.equal(bad.ok, false);
  assert.equal(bad.checks.find((c) => c.id === "capacity_umbrella")?.reason, "umbrella_capacity_exceeded");
  assert.equal(bad.checks.find((c) => c.id === "capacity_issuer")?.ok, true);
});

test("an issuer that is not pinned fails the signature check with key_unavailable, with no request to it", async () => {
  const a = await buildAnchors();
  const counterfeit = await world.bundle("northgate", { claim: { issuer_origin: "https://helping-hands.example" }, vouchers: [] });
  const net = await network();
  const ctx = createVerifyContext({ anchors: a, fetchJson: net, now: NOW });
  const verdict = await verifyBundle(counterfeit, ctx);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.checks.find((c) => c.id === "signature")?.reason, "key_unavailable");
  assert.ok(net.calls.every((u) => !u.includes("helping-hands")));
});

test("fetchPublicJson: GET with no credentials, no referrer, no redirects; JSON only; capped", async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  assert.deepEqual(await fetchPublicJson("https://x.example/a.json", { fetchImpl: fakeFetch }), { ok: 1 });
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.credentials, "omit");
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.referrerPolicy, "no-referrer");
  assert.equal(seen[0].init.cache, "no-store");
  assert.equal(seen[0].init.body, undefined);
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response("nope", { status: 404 }) }), /HTTP 404/);
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response("not json", { status: 200 }) }), /not JSON/);
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response("x".repeat(100), { status: 200 }), maxBytes: 50 }), /too large/);
  await assert.rejects(fetchPublicJson("ftp://x.example/a.json", { fetchImpl: fakeFetch }), /URL/);
});

test("validateAnchors refuses a member listed twice in one umbrella, and two umbrellas with the same origin", async () => {
  const dupMember = await buildAnchors();
  dupMember.umbrellas[0].members.push({ ...dupMember.umbrellas[0].members[0] });
  assert.ok(errorsOf(dupMember).includes("umbrella:0:member:2:duplicate_member"));
  const dupOrigin = await buildAnchors();
  const second = structuredClone(dupOrigin.umbrellas[0]);
  second.network = "tri_river_food_two";
  dupOrigin.umbrellas.push(second);
  assert.ok(errorsOf(dupOrigin).includes("umbrella:1:duplicate_origin"));
  assert.equal(errorsOf(await buildAnchors()).length, 0);
});

test("umbrellaTotals pins the exact sum for three members with unequal totals, each counted once", async () => {
  const anchors = await buildAnchors({}, ["northgate", "riverside", "riverbend"]);
  assert.deepEqual(validateAnchors(anchors), { ok: true, errors: [] });
  const ctx = createVerifyContext({ anchors, fetchJson: await network({ northgate: 30, riverside: 20, riverbend: 7 }), now: NOW });
  assert.deepEqual(await ctx.umbrellaTotals(UMBRELLA_ORIGIN, MONTH), { total: 57, vouchedCapacity: 300 });
  // A different split with the same member count gives a different sum: the total is the sum, not a count or a maximum.
  const other = createVerifyContext({ anchors, fetchJson: await network({ northgate: 1, riverside: 100, riverbend: 12 }), now: NOW });
  assert.equal((await other.umbrellaTotals(UMBRELLA_ORIGIN, MONTH)).total, 113);
});

test("issuerKind comes from the anchors' pinned kind and throws for an issuer that is not pinned", async () => {
  const anchors = await buildAnchors();
  anchors.issuers[1].kind = "exemption";
  const ctx = createVerifyContext({ anchors, fetchJson: fakeNet({}), now: NOW });
  const [n, r] = [world.issuers.northgate, world.issuers.riverside];
  assert.equal(ctx.issuerKind(n.origin, NETWORK), "hours");
  assert.equal(ctx.issuerKind(r.origin, NETWORK), "exemption");
  assert.throws(() => ctx.issuerKind("https://nobody.example", NETWORK), /unknown_issuer/);
  assert.throws(() => ctx.issuerKind(n.origin, "other_network"), /unknown_issuer/);
});

test("fetchPublicJson enforces the size cap in bytes while streaming, and stops reading", async () => {
  // Multi-byte text: 30 characters but 60 bytes.
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response(JSON.stringify("é".repeat(30)), { status: 200 }), maxBytes: 50 }), /too large/);
  // An endless body is cut off after the cap, not read to the end.
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024).fill(0x20));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response(endless, { status: 200 }), maxBytes: 4096 }), /too large/);
  assert.ok(pulled <= 8, `read ${pulled} chunks`);
  assert.equal(cancelled, true);
  // A declared length over the cap is refused without reading the body.
  const declared = new Response("{}", { status: 200, headers: { "content-length": "999999" } });
  await assert.rejects(fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => declared, maxBytes: 100 }), /too large/);
  // A body exactly at the cap still parses.
  assert.deepEqual(await fetchPublicJson("https://x.example/a.json", { fetchImpl: async () => new Response('{"a":1}', { status: 200 }), maxBytes: 7 }), { a: 1 });
});

test("fetchPublicJson allows a published log more bytes than any other document", async () => {
  const body = JSON.stringify({ pad: "x".repeat(400 * 1024) });
  const fetchImpl = async () => new Response(body, { status: 200 });
  assert.equal((await fetchPublicJson(`https://issuer.example${ENTRIES_PATH}`, { fetchImpl })).pad.length, 400 * 1024);
  await assert.rejects(fetchPublicJson("https://issuer.example/.well-known/attest-log.json", { fetchImpl }), /too large/);
  const huge = JSON.stringify({ pad: "x".repeat(5 * 1024 * 1024) });
  await assert.rejects(fetchPublicJson(`https://issuer.example${ENTRIES_PATH}`, { fetchImpl: async () => new Response(huge, { status: 200 }) }), /too large/);
});

test("anchorsMatchPin: only the exact pinned document, under its own profile", async () => {
  const anchors = await buildAnchors();
  const pins = { local: await sha256Hex(new TextEncoder().encode(canonicalize(anchors))), hosted: "0".repeat(64) };
  assert.equal(await anchorsMatchPin(anchors, "local", pins), true);
  assert.equal(await anchorsMatchPin(Object.fromEntries(Object.entries(anchors).reverse()), "local", pins), true, "key order and layout do not matter");
  assert.equal(await anchorsMatchPin({ ...anchors, max_hours_per_period: 161 }, "local", pins), false);
  assert.equal(await anchorsMatchPin(anchors, "hosted", pins), false);
  assert.equal(await anchorsMatchPin(anchors, "constructor", pins), false);
  assert.equal(await anchorsMatchPin(undefined, "local", pins), false);
  assert.match(ANCHOR_PINS.local, /^[0-9a-f]{64}$/);
  assert.match(ANCHOR_PINS.hosted, /^[0-9a-f]{64}$/);
});
