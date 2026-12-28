import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateKeyPair } from "../src/crypto.js";
import { verifyBundle, VERIFIER_VERSION } from "../src/verify.js";
import { verifyBundle as verifyBundleV1, VERIFIER_VERSION as V1_VERSION } from "../src/verify-v1.js";
import { buildWorld, freshNonce, UMBRELLA_ORIGIN } from "./helpers/world.mjs";

const world = await buildWorld();
const V2_IDS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"];
const V1_IDS = ["signature", "binding", "log_inclusion", "capacity_issuer", "period", "replay"];

/** The named check of a verdict. */
const get = (verdict, id) => verdict.checks.find((c) => c.id === id);
const failedIds = (verdict) => verdict.checks.filter((c) => !c.ok).map((c) => c.id);

test("versions: v2 is \"2.1\" and v1 is \"1\"", () => {
  assert.equal(VERIFIER_VERSION, "2.1");
  assert.equal(V1_VERSION, "1");
});

test("genuine bundle: v2 ok with all eight checks in a stable order", async () => {
  const verdict = await verifyBundle(await world.bundle("northgate"), world.ctx());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.version, "2.1");
  assert.deepEqual(verdict.checks.map((c) => c.id), V2_IDS);
  assert.ok(verdict.checks.every((c) => c.ok));
});

test("genuine bundle: v1 ok with six checks and no umbrella or plausibility", async () => {
  const verdict = await verifyBundleV1(await world.bundle("northgate"), world.ctx());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.version, "1");
  assert.deepEqual(verdict.checks.map((c) => c.id), V1_IDS);
});

test("verdict ordering and ids are stable even when everything fails", async () => {
  const b = await world.bundle("northgate");
  const hostile = { ...b, vouchers: [], log: { ...b.log, leaf_index: 0 } };
  const v2 = await verifyBundle(hostile, world.ctx({ fetchKeys: async () => ({ publicJwk: {} }), seenNonces: new Set([b.attestation.nonce]) }));
  assert.deepEqual(v2.checks.map((c) => c.id), V2_IDS);
  assert.equal(v2.ok, false);
  const v1 = await verifyBundleV1(hostile, world.ctx({ fetchKeys: async () => ({ publicJwk: {} }) }));
  assert.deepEqual(v1.checks.map((c) => c.id), V1_IDS);
});

test("counterfeit: valid signature but no vouchers fails binding", async () => {
  const b = await world.bundle("northgate", { vouchers: [] });
  for (const run of [verifyBundle, verifyBundleV1]) {
    const verdict = await run(b, world.ctx());
    assert.equal(verdict.ok, false);
    assert.equal(get(verdict, "signature").ok, true);
    assert.equal(get(verdict, "binding").ok, false);
    assert.equal(get(verdict, "binding").reason, "needs_2_vouchers");
    assert.deepEqual(get(verdict, "capacity_issuer"), { id: "capacity_issuer", ok: false, reason: "skipped:binding" });
  }
});

test("issuer total above vouched capacity fails capacity_issuer", async () => {
  const b = await world.bundle("northgate", { totals: 101, capacity: 100 });
  for (const run of [verifyBundle, verifyBundleV1]) {
    const verdict = await run(b, world.ctx());
    assert.equal(get(verdict, "capacity_issuer").ok, false);
    assert.equal(get(verdict, "capacity_issuer").reason, "capacity_exceeded");
    assert.deepEqual(failedIds(verdict).filter((id) => id !== "capacity_umbrella"), ["capacity_issuer"]);
  }
  const edge = await world.bundle("northgate", { totals: 100, capacity: 100 });
  assert.equal(get(await verifyBundle(edge, world.ctx()), "capacity_issuer").ok, true);
});

test("no vouched capacity for the month fails capacity_issuer", async () => {
  const b = await world.bundle("northgate");
  const base = await world.vouchers("northgate", { month: "2026-10" });
  const noCap = { ...b, vouchers: base };
  const verdict = await verifyBundle(noCap, world.ctx());
  assert.equal(get(verdict, "binding").ok, true);
  assert.equal(get(verdict, "capacity_issuer").reason, "no_vouched_capacity");
  const none = await verifyBundle({ ...b, vouchers: base.slice(0, 2) }, world.ctx());
  assert.equal(get(none, "capacity_issuer").reason, "no_vouched_capacity");
});

test("nonce already in seenNonces fails replay, and the verifier never mutates the set", async () => {
  const b = await world.bundle("northgate");
  const seen = new Set([b.attestation.nonce]);
  for (const run of [verifyBundle, verifyBundleV1]) {
    const verdict = await run(b, world.ctx({ seenNonces: seen }));
    assert.equal(get(verdict, "replay").ok, false);
    assert.equal(get(verdict, "replay").reason, "nonce_replayed");
    assert.deepEqual(failedIds(verdict), ["replay"]);
  }
  const fresh = new Set(["other"]);
  const ok = await verifyBundle(b, world.ctx({ seenNonces: fresh }));
  assert.equal(ok.ok, true);
  assert.deepEqual([...fresh], ["other"]);
});

test("period outside programPeriod fails period", async () => {
  const b = await world.bundle("northgate", { claim: { period: { start: "2026-09-01", end: "2026-09-15" } }, capacity: 100 });
  const verdict = await verifyBundle(b, world.ctx());
  assert.equal(get(verdict, "period").ok, false);
  assert.equal(get(verdict, "period").reason, "outside_program_period");
});

test("periods are inclusive UTC dates: one day early fails, inside and last day pass", async () => {
  const periodVerdict = async (start, end) => {
    const b = await world.bundle("northgate", { claim: { period: { start, end } } });
    // Capacity is keyed by the start month; move the vouched month with it.
    const month = start.slice(0, 7);
    const vouchers = await world.vouchers("northgate", { month });
    return get(await verifyBundle({ ...b, vouchers }, world.ctx()), "period");
  };
  const early = await periodVerdict("2026-10-31", "2026-10-31");
  assert.equal(early.ok, false);
  assert.equal(early.reason, "outside_program_period");
  assert.equal((await periodVerdict("2026-11-01", "2026-11-10")).ok, true);
  assert.equal((await periodVerdict("2026-11-20", "2026-11-30")).ok, true);
  assert.equal((await periodVerdict("2026-11-30", "2026-11-30")).ok, true);
  // One day past the program's last day fails (a mid-month end keeps the period inside one month).
  const mid = { start: "2026-11-01", end: "2026-11-15" };
  const onEnd = await world.bundle("northgate", { claim: { period: { start: "2026-11-10", end: "2026-11-15" } } });
  assert.equal(get(await verifyBundle(onEnd, world.ctx({ programPeriod: mid })), "period").ok, true);
  const pastEnd = await world.bundle("northgate", { claim: { period: { start: "2026-11-10", end: "2026-11-16" } } });
  const late = get(await verifyBundle(pastEnd, world.ctx({ programPeriod: mid })), "period");
  assert.equal(late.ok, false);
  assert.equal(late.reason, "outside_program_period");
});

test("a period spanning two UTC months fails period for both kinds, in v1 and v2", async () => {
  const span = { start: "2026-10-31", end: "2026-11-02" };
  const wide = { start: "2026-10-01", end: "2026-12-31" };
  const hours = await world.bundle("northgate", { claim: { period: span } });
  const exemption = await world.bundle("northgate", {
    claim: { kind: "exemption", activity_type: "exemption", hours: undefined, exemption_category: "medically_frail", valid_until: "2027-03-31", period: span },
  });
  for (const run of [verifyBundle, verifyBundleV1]) {
    for (const b of [hours, exemption]) {
      const check = get(await run(b, world.ctx({ programPeriod: wide })), "period");
      assert.equal(check.ok, false);
      assert.equal(check.reason, "period_spans_months");
    }
  }
});

test("issued_at at now + 5 minutes passes; one second later fails issued_in_future (hours too)", async () => {
  for (const run of [verifyBundle, verifyBundleV1]) {
    const at = await world.bundle("northgate", { claim: { issued_at: "2026-11-19T12:05:00Z" } });
    assert.equal(get(await run(at, world.ctx()), "period").ok, true);
    const past = await world.bundle("northgate", { claim: { issued_at: "2026-11-19T12:05:01Z" } });
    const check = get(await run(past, world.ctx()), "period");
    assert.equal(check.ok, false);
    assert.equal(check.reason, "issued_in_future");
  }
});

test("exemption: valid_until in the past fails period as expired; today passes", async () => {
  const exemption = (valid_until, extra = {}) => ({
    claim: { kind: "exemption", activity_type: "exemption", hours: undefined, exemption_category: "medically_frail", valid_until, ...extra },
  });
  const expired = await verifyBundle(await world.bundle("northgate", exemption("2026-11-18")), world.ctx());
  assert.equal(get(expired, "period").ok, false);
  assert.equal(get(expired, "period").reason, "expired");
  const today = await verifyBundle(await world.bundle("northgate", exemption("2026-11-19")), world.ctx({ issuerKind: () => "exemption" }));
  assert.equal(get(today, "period").ok, true);
  assert.equal(today.ok, true);
  assert.equal(get(today, "capacity_issuer").reason, "n/a_exemption");
  assert.equal(get(today, "capacity_umbrella").reason, "n/a_exemption");
  assert.equal(get(today, "plausibility").reason, "n/a_exemption");
});

test("exemption: period must overlap the program period and issued_at may not be in the future", async () => {
  const exemption = (extra) => ({
    claim: { kind: "exemption", activity_type: "exemption", hours: undefined, exemption_category: "medically_frail", valid_until: "2027-03-31", ...extra },
  });
  const apart = await world.bundle("northgate", exemption({ period: { start: "2026-09-01", end: "2026-09-30" } }));
  const apartVerdict = await verifyBundle({ ...apart, vouchers: await world.vouchers("northgate", { month: "2026-09" }) }, world.ctx());
  assert.equal(get(apartVerdict, "period").reason, "outside_program_period");
  const touch = await world.bundle("northgate", exemption({ period: { start: "2026-10-20", end: "2026-10-31" } }));
  assert.equal(get(await verifyBundle(touch, world.ctx({ programPeriod: { start: "2026-10-31", end: "2026-11-30" } })), "period").ok, true);
  assert.equal(get(await verifyBundle(touch, world.ctx({ programPeriod: { start: "2026-11-01", end: "2026-11-30" } })), "period").reason, "outside_program_period");
  const future = await world.bundle("northgate", exemption({ issued_at: "2026-11-19T12:05:01Z" }));
  assert.equal(get(await verifyBundle(future, world.ctx()), "period").reason, "issued_in_future");
  const soon = await world.bundle("northgate", exemption({ issued_at: "2026-11-19T12:05:00Z" }));
  assert.equal(get(await verifyBundle(soon, world.ctx()), "period").ok, true);
});

test("leaf not in the signed head fails log_inclusion", async () => {
  const b = await world.bundle("northgate", { omitLeaf: true });
  for (const run of [verifyBundle, verifyBundleV1]) {
    const verdict = await run(b, world.ctx());
    assert.equal(get(verdict, "signature").ok, true);
    assert.equal(get(verdict, "log_inclusion").ok, false);
    assert.equal(get(verdict, "log_inclusion").reason, "not_in_log");
    assert.equal(get(verdict, "capacity_issuer").reason, "skipped:log_inclusion");
  }
});

test("log_id and size must agree with the signed head", async () => {
  const b = await world.bundle("northgate");
  const idMismatch = await verifyBundle({ ...b, log: { ...b.log, log_id: "other-log" } }, world.ctx());
  assert.equal(get(idMismatch, "log_inclusion").reason, "log_id_mismatch");
  const sizeMismatch = await verifyBundle({ ...b, log: { ...b.log, size: b.log.size + 1 } }, world.ctx());
  assert.equal(get(sizeMismatch, "log_inclusion").reason, "size_mismatch");
  const wrongIndex = await verifyBundle({ ...b, log: { ...b.log, leaf_index: b.log.leaf_index + 1 } }, world.ctx());
  assert.equal(get(wrongIndex, "log_inclusion").reason, "not_in_log");
});

test("tree head signed by another key fails signature", async () => {
  const other = await generateKeyPair();
  const b = await world.bundle("northgate", { sthKey: other.privateJwk });
  for (const run of [verifyBundle, verifyBundleV1]) {
    const verdict = await run(b, world.ctx());
    assert.equal(get(verdict, "signature").ok, false);
    assert.equal(get(verdict, "signature").reason, "bad_sth_signature");
    assert.equal(get(verdict, "log_inclusion").reason, "skipped:signature");
  }
});

test("attestation tampered after signing fails signature", async () => {
  const b = await world.bundle("northgate");
  const forged = { ...b, attestation: { ...b.attestation, hours: 21 } };
  const verdict = await verifyBundle(forged, world.ctx());
  assert.equal(get(verdict, "signature").reason, "bad_signature");
});

test("bad shape, unavailable keys and hostile keys are failed checks, never throws", async () => {
  const b = await world.bundle("northgate");
  const shape = await verifyBundle({ ...b, attestation: { ...b.attestation, extra: 1 } }, world.ctx());
  assert.equal(get(shape, "signature").reason, "bad_shape");
  assert.equal(shape.ok, false);

  const throwing = await verifyBundle(b, world.ctx({ fetchKeys: async () => { throw new Error("offline"); } }));
  assert.equal(get(throwing, "signature").reason, "key_unavailable");
  const empty = await verifyBundle(b, world.ctx({ fetchKeys: async () => null }));
  assert.equal(get(empty, "signature").reason, "key_unavailable");

  const hostileKeys = [{}, { kty: "OKP", crv: "Ed25519", x: "!!!" }, { kty: "RSA" }, null, "x", { kty: "OKP", crv: "Ed25519", x: "AAAA" }];
  for (const publicJwk of hostileKeys) {
    for (const run of [verifyBundle, verifyBundleV1]) {
      const verdict = await run(b, world.ctx({ fetchKeys: async () => ({ publicJwk }) }));
      assert.equal(verdict.ok, false);
      assert.equal(get(verdict, "signature").ok, false);
    }
  }
});

test("garbage bundles and contexts never throw", async () => {
  const b = await world.bundle("northgate");
  const garbage = [null, undefined, 42, "x", {}, { attestation: {} }, { ...b, log: null }, { ...b, log: { ...b.log, sth: null } }, { ...b, vouchers: "nope" }, { ...b, log: { ...b.log, proof: "x" } }];
  for (const bundle of garbage) {
    for (const run of [verifyBundle, verifyBundleV1]) {
      const verdict = await run(/** @type {any} */ (bundle), world.ctx());
      assert.equal(verdict.ok, false);
      assert.ok(verdict.checks.length >= 6);
    }
  }
  for (const over of [{ seenNonces: null }, { now: "yesterday" }, { bmf: null }, { pinned: null }, { programPeriod: null }, { programPeriod: { start: 1, end: 2 } }, { maxHoursPerPeriod: "lots" }, { umbrellaOf: undefined }, { umbrellaOf: () => { throw new Error("x"); } }, { umbrellaOf: () => "umbrella" }, { fetchKeys: async () => "not an object" }, { umbrellaTotals: async () => { throw new Error("down"); } }, { umbrellaTotals: async () => null }]) {
    const verdict = await verifyBundle(b, world.ctx(over));
    assert.equal(verdict.ok, false, JSON.stringify(Object.keys(over)));
    assert.deepEqual(verdict.checks.map((c) => c.id), V2_IDS);
  }
  const noCtx = await verifyBundle(b, /** @type {any} */ (null));
  assert.equal(noCtx.ok, false);
});

test("capacity_umbrella: no umbrella on the voucher is ok", async () => {
  const b = await world.bundle("northgate", { umbrella: null });
  let called = false;
  const verdict = await verifyBundle(b, world.ctx({ umbrellaOf: () => null, umbrellaTotals: async () => { called = true; return { total: 1e9, vouchedCapacity: 1 }; } }));
  assert.equal(verdict.ok, true);
  assert.equal(get(verdict, "capacity_umbrella").reason, "no_umbrella");
  assert.equal(called, false);
});

test("capacity_umbrella: queries the umbrella origin and the attestation's month", async () => {
  const b = await world.bundle("northgate");
  const calls = [];
  await verifyBundle(b, world.ctx({ umbrellaTotals: async (origin, month) => { calls.push([origin, month]); return { total: 300, vouchedCapacity: 300 }; } }));
  assert.deepEqual(calls, [[UMBRELLA_ORIGIN, "2026-11"]]);
  const over = await verifyBundle(b, world.ctx({ umbrellaTotals: async () => ({ total: 301, vouchedCapacity: 300 }) }));
  assert.equal(get(over, "capacity_umbrella").reason, "umbrella_capacity_exceeded");
});

test("an umbrella named only by an ignored voucher does not count", async () => {
  // A capacity voucher from an unpinned signer is ignored by the binding check, so its umbrella is ignored too.
  const good = await world.vouchers("northgate", { umbrella: null });
  const rogue = await generateKeyPair();
  const { signVoucher } = await import("../src/binding.js");
  const bad = await signVoucher(rogue.privateJwk, {
    v: "voucher.v1", kind: "capacity", signer: "rogue", issuer_origin: world.issuers.northgate.origin, ein: world.issuers.northgate.ein,
    capacity_by_period: { "2026-11": 5 }, umbrella_origin: UMBRELLA_ORIGIN, issued_at: "2026-10-01T00:00:00Z", expires_at: "2027-10-01T00:00:00Z",
  });
  const b = await world.bundle("northgate", { vouchers: [...good, bad] });
  const verdict = await verifyBundle(b, world.ctx({ umbrellaOf: () => null, umbrellaTotals: async () => ({ total: 1e9, vouchedCapacity: 1 }) }));
  assert.equal(get(verdict, "capacity_umbrella").reason, "no_umbrella");
  // And when the relying party says the rogue signer speaks for the umbrella, its ignored voucher cannot satisfy the requirement.
  const needRogue = await verifyBundle(b, world.ctx({ umbrellaOf: () => ({ origin: UMBRELLA_ORIGIN, signer: "rogue" }) }));
  assert.equal(get(needRogue, "capacity_umbrella").reason, "missing_umbrella_voucher");
});

test("split-capacity exploit: sibling pantries under their own capacity but over the umbrella's: v1 ok, v2 capacity_umbrella fails", async () => {
  // Each pantry is vouched for 100 hours and claims 90; together the three claim 270 against an umbrella vouched for 200.
  const umbrella = { total: 0, vouchedCapacity: 200 };
  const siblings = ["northgate", "riverside", "riverbend"];
  const bundles = [];
  for (const name of siblings) {
    umbrella.total += 90;
    bundles.push(await world.bundle(name, { totals: 90, capacity: 100 }));
  }
  assert.equal(umbrella.total, 270);
  const ctx = () => world.ctx({ umbrellaTotals: async () => umbrella });
  for (const b of bundles) {
    const v1 = await verifyBundleV1(b, ctx());
    assert.equal(v1.ok, true, "v1 accepts every sibling");
    const v2 = await verifyBundle(b, ctx());
    assert.equal(v2.ok, false);
    assert.equal(get(v2, "capacity_issuer").ok, true);
    assert.equal(get(v2, "capacity_umbrella").ok, false);
    assert.equal(get(v2, "capacity_umbrella").reason, "umbrella_capacity_exceeded");
    assert.deepEqual(failedIds(v2), ["capacity_umbrella"]);
  }
  // Under the umbrella's capacity v2 accepts the same bundles.
  const fine = await verifyBundle(bundles[0], world.ctx({ umbrellaTotals: async () => ({ total: 270, vouchedCapacity: 300 }) }));
  assert.equal(fine.ok, true);
});

test("hours over maxHoursPerPeriod across attestations: v1 ok, v2 plausibility fails", async () => {
  // One member already has 150 accepted hours this period; this attestation adds 20 against a cap of 160.
  const b = await world.bundle("northgate", { claim: { hours: 20 } });
  const ctx = world.ctx({ priorHours: 150, maxHoursPerPeriod: 160 });
  const v1 = await verifyBundleV1(b, ctx);
  assert.equal(v1.ok, true);
  const v2 = await verifyBundle(b, ctx);
  assert.equal(v2.ok, false);
  assert.equal(get(v2, "plausibility").reason, "implausible_hours");
  assert.deepEqual(failedIds(v2), ["plausibility"]);
  // Boundary: exactly at the cap is fine, and priorHours defaults to 0.
  assert.equal((await verifyBundle(b, world.ctx({ priorHours: 140, maxHoursPerPeriod: 160 }))).ok, true);
  const noPrior = world.ctx({ maxHoursPerPeriod: 20 });
  delete noPrior.priorHours;
  assert.equal((await verifyBundle(b, noPrior)).ok, true);
  assert.equal((await verifyBundle(b, world.ctx({ maxHoursPerPeriod: 19 }))).ok, false);
});

test("verify-v1 is frozen and self-contained: it never imports verify.js", async () => {
  const source = await readFile(new URL("../src/verify-v1.js", import.meta.url), "utf8");
  assert.ok(!source.includes("verify.js"));
  assert.ok(!source.includes("from './verify"));
  assert.ok(!source.includes('from "./verify.js"'));
  assert.ok(!/from\s+["']\.\/verify/.test(source));
  assert.match(source, /VERIFIER_VERSION = "1"/);
});

test("freshNonce helper yields distinct nonces", () => {
  assert.notEqual(freshNonce(), freshNonce());
});

test("omission bypass: umbrella membership comes from umbrellaOf, not from the vouchers presented", async () => {
  // Only the capacity voucher without umbrella_origin is presented; the relying party says the pantry belongs to an umbrella.
  const b = await world.bundle("northgate", { umbrella: null });
  let called = false;
  const verdict = await verifyBundle(b, world.ctx({ umbrellaTotals: async () => { called = true; return { total: 0, vouchedCapacity: 1 }; } }));
  assert.equal(get(verdict, "capacity_issuer").ok, true);
  assert.equal(get(verdict, "capacity_umbrella").ok, false);
  assert.equal(get(verdict, "capacity_umbrella").reason, "missing_umbrella_voucher");
  assert.equal(verdict.ok, false);
  assert.equal(called, false);
  // v1 has no umbrella check and still accepts it.
  assert.equal((await verifyBundleV1(b, world.ctx())).ok, true);
});

test("the required umbrella voucher must have the right signer, origin and month", async () => {
  const wrongSigner = await world.bundle("northgate", { capacitySigner: "primary-care-association" });
  assert.equal(get(await verifyBundle(wrongSigner, world.ctx()), "capacity_umbrella").reason, "missing_umbrella_voucher");
  const wrongOrigin = await world.bundle("northgate", { umbrella: "https://other-network.example" });
  const asked = [];
  const wrong = await verifyBundle(wrongOrigin, world.ctx({ umbrellaTotals: async (o) => { asked.push(o); return { total: 0, vouchedCapacity: 1 }; } }));
  assert.equal(get(wrong, "capacity_umbrella").reason, "missing_umbrella_voucher");
  assert.deepEqual(asked, []);
  // The umbrella voucher covers October only; the month of the attestation is November.
  const base = await world.vouchers("northgate", { umbrella: null });
  const octoberOnly = (await world.vouchers("northgate", { month: "2026-10" }))[2];
  const b = await world.bundle("northgate", { vouchers: [...base, octoberOnly] });
  assert.equal(get(await verifyBundle(b, world.ctx()), "capacity_umbrella").reason, "missing_umbrella_voucher");
  // Present and correct passes, and umbrellaOf receives the issuer origin.
  const seen = [];
  const good = await world.bundle("northgate");
  const verdict = await verifyBundle(good, world.ctx({ umbrellaOf: (origin, network) => { seen.push([origin, network]); return { origin: UMBRELLA_ORIGIN, signer: "tri-river-food" }; } }));
  assert.equal(verdict.ok, true);
  assert.deepEqual(seen, [[world.issuers.northgate.origin, good.attestation.issuer_network]]);
});

test("umbrella policy: absent or broken umbrellaOf fails closed; null means no umbrella", async () => {
  const b = await world.bundle("northgate");
  const absent = world.ctx();
  delete absent.umbrellaOf;
  const verdict = await verifyBundle(b, absent);
  assert.equal(verdict.ok, false);
  assert.equal(get(verdict, "capacity_umbrella").reason, "umbrella_policy_unavailable");
  for (const umbrellaOf of ["x", async () => { throw new Error("down"); }, () => ({ origin: UMBRELLA_ORIGIN }), () => ({ signer: "tri-river-food" }), () => 7]) {
    const v = await verifyBundle(b, world.ctx({ umbrellaOf }));
    assert.equal(get(v, "capacity_umbrella").reason, "umbrella_policy_unavailable", String(umbrellaOf));
  }
  const none = await verifyBundle(await world.bundle("northgate", { umbrella: null }), world.ctx({ umbrellaOf: async () => null }));
  assert.equal(none.ok, true);
  assert.equal(get(none, "capacity_umbrella").reason, "no_umbrella");
  // A counted voucher that names an umbrella is still checked even when the policy says none.
  // The bundle built just above is now the issuer's latest log; check the first one against its own.
  const named = await verifyBundle(b, world.ctx({ publishedLog: async () => world.published(b), umbrellaOf: () => null, umbrellaTotals: async () => ({ total: 9, vouchedCapacity: 1 }) }));
  assert.equal(get(named, "capacity_umbrella").reason, "umbrella_capacity_exceeded");
});

test("hostile callback values: umbrellaTotals results", async () => {
  const b = await world.bundle("northgate");
  const bad = [{ total: NaN, vouchedCapacity: 10 }, { total: "5", vouchedCapacity: 10 }, { total: -1, vouchedCapacity: 10 }, { total: 1, vouchedCapacity: -5 }, { total: Infinity, vouchedCapacity: Infinity }, { total: 1 }, [], 7, undefined];
  for (const result of bad) {
    const verdict = await verifyBundle(b, world.ctx({ umbrellaTotals: async () => result }));
    assert.equal(get(verdict, "capacity_umbrella").reason, "bad_umbrella_totals", JSON.stringify(result));
    assert.equal(verdict.ok, false);
  }
  const zero = await verifyBundle(b, world.ctx({ umbrellaTotals: async () => ({ total: 0, vouchedCapacity: 0 }) }));
  assert.equal(zero.ok, true);
});

test("hostile limits: priorHours and maxHoursPerPeriod must be non-negative integers", async () => {
  const b = await world.bundle("northgate");
  for (const priorHours of [NaN, -1, 1.5, "3", Infinity, null]) {
    const verdict = await verifyBundle(b, world.ctx({ priorHours }));
    assert.equal(get(verdict, "plausibility").reason, "bad_hours_limits", String(priorHours));
    assert.equal(verdict.ok, false);
  }
  for (const maxHoursPerPeriod of [NaN, -1, 160.5, undefined, Infinity]) {
    assert.equal(get(await verifyBundle(b, world.ctx({ maxHoursPerPeriod })), "plausibility").reason, "bad_hours_limits", String(maxHoursPerPeriod));
  }
});

test("hostile fetchKeys values are key_unavailable or a failed signature, never a throw", async () => {
  const b = await world.bundle("northgate");
  for (const value of ["text", 42, true, [], () => 1, { publicJwk: undefined }]) {
    for (const run of [verifyBundle, verifyBundleV1]) {
      const verdict = await run(b, world.ctx({ fetchKeys: async () => value }));
      assert.equal(verdict.ok, false);
      assert.equal(get(verdict, "signature").ok, false);
    }
  }
});

test("seenNonces must be a Set: anything else fails replay closed in v1 and v2", async () => {
  const b = await world.bundle("northgate");
  for (const seenNonces of [[], { has: () => false }, null, undefined, new Map()]) {
    for (const run of [verifyBundle, verifyBundleV1]) {
      const check = get(await run(b, world.ctx({ seenNonces })), "replay");
      assert.equal(check.ok, false);
      assert.equal(check.reason, "bad_seen_nonces");
    }
  }
});

test("verify-v1.js source is pinned by hash", async () => {
  const { createHash } = await import("node:crypto");
  const source = await readFile(new URL("../src/verify-v1.js", import.meta.url), "utf8");
  // Update this hash only through a deliberate, reviewed v1 change.
  const FROZEN_V1_SHA256 = "d89165f93d4f5a56beebc5bd4959292eb1e84065616878dae0d6e08b5c036aef";
  assert.equal(createHash("sha256").update(source, "utf8").digest("hex"), FROZEN_V1_SHA256);
});

test("two issuers on one origin: each verifies with its own key, selected by (origin, network)", async () => {
  const { hostedA, hostedB } = world.issuers;
  assert.equal(hostedA.origin, hostedB.origin);
  assert.notEqual(hostedA.publicJwk.x, hostedB.publicJwk.x);
  const asked = [];
  const ctx = world.ctx({
    fetchKeys: async (origin, network) => { asked.push([origin, network]); return { publicJwk: (network === "hosted_a" ? hostedA : hostedB).publicJwk }; },
    umbrellaOf: (origin, network) => { asked.push(["umbrella", origin, network]); return { origin: UMBRELLA_ORIGIN, signer: "tri-river-food" }; },
  });
  const a = await verifyBundle(await world.bundle("hostedA"), ctx);
  const b = await verifyBundle(await world.bundle("hostedB"), ctx);
  assert.equal(a.ok, true, JSON.stringify(a.checks));
  assert.equal(b.ok, true, JSON.stringify(b.checks));
  assert.deepEqual(asked, [
    [hostedA.origin, "hosted_a"], ["umbrella", hostedA.origin, "hosted_a"],
    [hostedB.origin, "hosted_b"], ["umbrella", hostedB.origin, "hosted_b"],
  ]);
  // The default world context keys by (origin, network) too.
  assert.equal((await verifyBundle(await world.bundle("hostedA"), world.ctx())).ok, true);
  assert.equal((await verifyBundle(await world.bundle("hostedB"), world.ctx())).ok, true);
});

test("an attestation signed with network A's key but claiming network B fails the signature check", async () => {
  const { hostedA } = world.issuers;
  const forged = await world.bundle("hostedB", { signKey: hostedA.privateJwk, sthKey: hostedA.privateJwk });
  const verdict = await verifyBundle(forged, world.ctx());
  assert.equal(verdict.ok, false);
  assert.equal(get(verdict, "signature").ok, false);
  assert.equal(get(verdict, "signature").reason, "bad_signature");
});

test("a voucher naming network A does not bind network B's EIN on the same origin", async () => {
  const forNetworkA = await world.vouchers("hostedA", { network: "hosted_a" });
  // Network B presents A's origin-and-network vouchers, relabelled with its own EIN is impossible (signed), so it replays them as-is.
  const replay = await world.bundle("hostedB", { vouchers: forNetworkA });
  const verdict = await verifyBundle(replay, world.ctx());
  assert.equal(get(verdict, "binding").ok, false);
  // Network A with the same vouchers binds.
  const own = await verifyBundle(await world.bundle("hostedA", { voucherNetwork: "hosted_a" }), world.ctx());
  assert.equal(get(own, "binding").ok, true);
  assert.equal(own.ok, true, JSON.stringify(own.checks));
  // Vouchers for B naming network A are ignored for B.
  const wrongNet = await verifyBundle(await world.bundle("hostedB", { voucherNetwork: "hosted_a" }), world.ctx());
  assert.equal(get(wrongNet, "binding").ok, false);
});

test("a voucher with no issuer_network still binds the whole origin", async () => {
  for (const name of ["hostedA", "hostedB"]) {
    const verdict = await verifyBundle(await world.bundle(name), world.ctx());
    assert.equal(get(verdict, "binding").ok, true, name);
  }
});
