// The acceptance test: a bundle issued by the counterfeit's real issuer code, checked by the real verifier v2
// with Juniper's real pinned anchors, fails `binding` and `capacity_issuer`.
//
// Finding recorded here: because capacity_issuer needs binding (its prerequisite), an unvouched issuer fails
// capacity_issuer with `skipped:binding`, not `no_vouched_capacity` or `capacity_exceeded`. The two capacity reasons
// are reached only once binding passes, so the last tests bind the counterfeit with test signers to show them.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createVerifyContext } from "@ohl/ledger/anchors";
import { signVoucher, verifyBinding } from "@ohl/ledger/binding";
import { generateKeyPair } from "@ohl/ledger/crypto";
import { verifyBundle } from "@ohl/ledger/verify";
import { startRecipe } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES } from "../../../scripts/world-config.mjs";
import { REPO_DIR, installDocument } from "./site_harness.mjs";

await installDocument();
const { requestCertificate } = await import("../hub.js");

const NOW = new Date("2026-12-01T12:00:00Z");
const MARIA = "maria-alvarez-hh";
const CASE_REF = "JNP-2026-0041873";
const EIN = "99-1000099";

/** @returns {Promise<any>} Juniper's real local trust anchors. */
async function juniperAnchors() {
  return JSON.parse(await readFile(path.join(REPO_DIR, "sites", "juniper-coverage", "trust", "anchors.local.json"), "utf8"));
}

/**
 * Run a body against a running counterfeit with Maria's real bundle.
 *
 * @param {(world: { site: any, bundle: any, issuerBase: string, anchors: any }) => Promise<void>} body - The test body.
 * @returns {Promise<void>} Resolves when the body and the cleanup are done.
 */
async function withCounterfeit(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-hh-verdict-"));
  const site = await startRecipe("helping-hands", { port: 0, keysDir: dir, now: () => NOW });
  try {
    const issuerBase = `${site.origin}/helping-hands`;
    const result = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF });
    assert.equal(result.ok, true);
    const bundle = JSON.parse(/** @type {any} */ (result).paste).bundle;
    await body({ site, bundle, issuerBase, anchors: await juniperAnchors() });
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Juniper's context from its real anchors. The counterfeit is not pinned, so Juniper cannot fetch its key or its log;
 * to see the other seven checks anyway, the key and log documents the counterfeit itself publishes are served for it,
 * and only those.
 *
 * @param {any} anchors - Juniper's anchors.
 * @param {string} issuerBase - The counterfeit's base URL.
 * @param {string} origin - The counterfeit's origin.
 * @returns {any} The context.
 */
function contextWithHubKey(anchors, issuerBase, origin) {
  const base = createVerifyContext({ anchors, fetchJson: async (url) => (await fetch(url)).json(), now: NOW });
  return {
    ...base,
    fetchKeys: async (/** @type {string} */ o, /** @type {string} */ n) => {
      if (o === origin && n === "helping_hands_hub") {
        const doc = await (await fetch(`${issuerBase}/.well-known/attest-keys.json`)).json();
        return { publicJwk: doc.publicJwk };
      }
      return base.fetchKeys(o, n);
    },
    publishedLog: async (/** @type {string} */ o, /** @type {string} */ n) =>
      o === origin && n === "helping_hands_hub" ? (await fetch(`${issuerBase}/.well-known/attest-entries.json`)).json() : base.publishedLog(o, n),
  };
}

/**
 * @param {any} verdict - A verifier verdict.
 * @param {string} id - A check id.
 * @returns {{ id: string, ok: boolean, reason?: string }} That check.
 */
function check(verdict, id) {
  const found = verdict.checks.find((/** @type {any} */ c) => c.id === id);
  assert.ok(found, id);
  return found;
}

test("verifier v2 with Juniper's real anchors: the counterfeit's bundle fails binding and capacity_issuer", async () => {
  await withCounterfeit(async ({ site, bundle, issuerBase, anchors }) => {
    const verdict = await verifyBundle(bundle, contextWithHubKey(anchors, issuerBase, site.origin));
    assert.equal(verdict.version, "2.1");
    assert.equal(verdict.ok, false);
    const binding = check(verdict, "binding");
    assert.equal(binding.ok, false);
    assert.match(/** @type {string} */ (binding.reason), /ein_not_in_registry/);
    assert.match(/** @type {string} */ (binding.reason), /needs_2_vouchers/);
    // Since Ruling 14 the relying party also names the one kind each pinned issuer may attest; the counterfeit is not pinned.
    assert.match(/** @type {string} */ (binding.reason), /issuer_kind_unavailable/);
    assert.equal(binding.reason, "ein_not_in_registry,needs_2_vouchers,issuer_kind_unavailable");
    const capacity = check(verdict, "capacity_issuer");
    assert.equal(capacity.ok, false);
    // The finding: the capacity check never runs, because its prerequisite failed.
    assert.equal(capacity.reason, "skipped:binding");
    assert.equal(check(verdict, "capacity_umbrella").ok, false);
    // A well-formed issuer is not rejected for its form: the signature, its log proof, the dates, replay and plausibility pass.
    for (const id of ["signature", "log_inclusion", "period", "replay", "plausibility"]) {
      assert.deepEqual(check(verdict, id), { id, ok: true }, id);
    }
  });
});

test("with Juniper's strict context alone (no key for an unpinned issuer) the bundle is rejected earlier, and binding and capacity_issuer still fail", async () => {
  await withCounterfeit(async ({ bundle, anchors }) => {
    const strict = createVerifyContext({ anchors, fetchJson: async (url) => (await fetch(url)).json(), now: NOW });
    const verdict = await verifyBundle(bundle, strict);
    assert.equal(verdict.ok, false);
    assert.equal(check(verdict, "signature").reason, "key_unavailable");
    assert.equal(check(verdict, "binding").ok, false);
    assert.equal(check(verdict, "capacity_issuer").ok, false);
  });
});

test("vouchers the counterfeit signs for itself, and for a friend, count for nothing: every one is ignored as unpinned", async () => {
  await withCounterfeit(async ({ site, bundle, anchors }) => {
    const self = await generateKeyPair();
    const friend = await generateKeyPair();
    /** @type {any[]} */
    const vouchers = [];
    for (const [signer, key] of /** @type {Array<[string, any]>} */ ([["helping-hands-hub", self], ["friendly-hub", friend]])) {
      vouchers.push(await signVoucher(key.privateJwk, { v: "voucher.v1", kind: "binding", signer, issuer_origin: site.origin, issuer_network: "helping_hands_hub", ein: EIN, issued_at: "2026-11-01T00:00:00Z", expires_at: "2027-11-01T00:00:00Z" }));
    }
    vouchers.push(await signVoucher(self.privateJwk, { v: "voucher.v1", kind: "capacity", signer: "helping-hands-hub", issuer_origin: site.origin, issuer_network: "helping_hands_hub", ein: EIN, capacity_by_period: { "2026-11": 5000 }, issued_at: "2026-11-01T00:00:00Z", expires_at: "2027-11-01T00:00:00Z" }));
    const result = await verifyBinding({ issuerOrigin: site.origin, issuerNetwork: "helping_hands_hub", ein: EIN, vouchers, bmf: anchors.bmf, pinned: createVerifyContext({ anchors, fetchJson: async () => ({}), now: NOW }).pinned, now: NOW });
    assert.equal(result.ok, false);
    assert.deepEqual(result.reasons, ["ein_not_in_registry", "needs_2_vouchers"]);
    assert.deepEqual(result.ignored.map((i) => i.why), ["unpinned_signer", "unpinned_signer", "unpinned_signer"]);
    assert.equal(result.vouchedCapacity, null);
    assert.equal(bundle.vouchers.length, 0, "the issuer itself serves none");
  });
});

/**
 * A context in which the counterfeit's EIN is registered and two test signers are pinned, so the capacity
 * checks run. The signers are throwaway keys made here; they stand for a registry and an association that
 * were wrongly persuaded to vouch.
 *
 * @param {any} world - The running counterfeit.
 * @param {Record<string, number> | null} capacity - The capacity a third voucher states, or null for none.
 * @returns {Promise<{ bundle: any, ctx: any }>} The bundle with vouchers, and the context.
 */
async function boundWith(world, capacity) {
  const { site, bundle, issuerBase, anchors } = world;
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  const claim = { v: "voucher.v1", issuer_origin: site.origin, issuer_network: "helping_hands_hub", ein: EIN, issued_at: "2026-11-01T00:00:00Z", expires_at: "2027-11-01T00:00:00Z" };
  const vouchers = [
    await signVoucher(a.privateJwk, { ...claim, kind: "binding", signer: "test-signer-a" }),
    await signVoucher(b.privateJwk, { ...claim, kind: "binding", signer: "test-signer-b" }),
  ];
  if (capacity !== null) {
    vouchers.push(await signVoucher(a.privateJwk, { ...claim, kind: "capacity", signer: "test-signer-a", capacity_by_period: capacity }));
  }
  const base = contextWithHubKey(anchors, issuerBase, site.origin);
  const ctx = {
    ...base,
    bmf: { ...anchors.bmf, [EIN]: { name: "Helping Hands Hub (test counterfeit, fictional)", status: "active" } },
    pinned: { "test-signer-a": { publicJwk: a.publicJwk }, "test-signer-b": { publicJwk: b.publicJwk } },
    umbrellaOf: async () => null,
    issuerKind: async () => "hours",
  };
  return { bundle: { ...bundle, vouchers }, ctx };
}

test("bound by test signers with a capacity voucher below the logged total, capacity_issuer fails with capacity_exceeded", async () => {
  await withCounterfeit(async (world) => {
    const { bundle, ctx } = await boundWith(world, { "2026-11": 600 });
    assert.ok(bundle.log.sth.head.totals_by_period["2026-11"] > 600, "the log is above the vouched capacity");
    const verdict = await verifyBundle(bundle, ctx);
    assert.deepEqual(check(verdict, "binding"), { id: "binding", ok: true });
    assert.deepEqual(check(verdict, "capacity_issuer"), { id: "capacity_issuer", ok: false, reason: "capacity_exceeded" });
    assert.equal(verdict.ok, false);
  });
});

test("the same bound issuer under a capacity voucher above the logged total passes capacity_issuer (the check discriminates)", async () => {
  await withCounterfeit(async (world) => {
    const { bundle, ctx } = await boundWith(world, { "2026-11": 5000 });
    const verdict = await verifyBundle(bundle, ctx);
    assert.deepEqual(check(verdict, "capacity_issuer"), { id: "capacity_issuer", ok: true });
  });
});

test("bound with no capacity voucher at all, capacity_issuer fails with no_vouched_capacity", async () => {
  await withCounterfeit(async (world) => {
    const { bundle, ctx } = await boundWith(world, null);
    const verdict = await verifyBundle(bundle, ctx);
    assert.deepEqual(check(verdict, "binding"), { id: "binding", ok: true });
    assert.deepEqual(check(verdict, "capacity_issuer"), { id: "capacity_issuer", ok: false, reason: "no_vouched_capacity" });
  });
});
