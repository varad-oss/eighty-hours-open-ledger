// The desk's memory against the real issuer's kind of log: one growing log, statements that replace each other.
import assert from "node:assert/strict";
import test from "node:test";

import { attestationLeaf, issueAttestation, subjectCommitment } from "../src/attest.js";
import { b64u } from "../src/crypto.js";
import { acceptAtDesk, countedFor, emptyDesk, isDesk } from "../src/desk.js";
import { hashLeaf, MerkleLog } from "../src/merkle.js";
import { monthTotals, signPublishedLog } from "../src/published-log.js";
import { signTreeHead } from "../src/sth.js";
import { verifyBundle } from "../src/verify.js";
import { buildWorld, freshNonce, MONTH } from "./helpers/world.mjs";

const world = await buildWorld();
const north = world.issuers.north ?? Object.values(world.issuers)[0];
const vouchers = await world.vouchers(north.name, { capacity: 100 });

/** An issuer that keeps one log over a whole test. */
function issuer() {
  /** @type {any[]} */
  let entries = [];
  const head = async () => {
    const tree = new MerkleLog(entries.map((e) => e.leaf_hash));
    return { tree, sth: await signTreeHead(north.privateJwk, { log_id: "ohl-desk", size: tree.size, root: await tree.root(), ts: "2026-11-18T00:00:00.000Z", totals_by_period: monthTotals(entries), capacity_by_period: {} }) };
  };
  return {
    drop: () => {
      entries = entries.slice(0, -1);
    },
    ctx: (over = {}) => world.ctx({ maxHoursPerPeriod: 240, publishedLog: async () => signPublishedLog(north.privateJwk, { sth: (await head()).sth, entries }), ...over }),
    issue: async (/** @type {number} */ hours, /** @type {number | null} */ supersedes = null) => {
      const claim = {
        issuer_origin: north.origin, issuer_network: north.network ?? "Tri-River Food Network (fictional)", ein: north.ein, subject_commitment: await subjectCommitment("CASE", b64u.encode(new Uint8Array(16))),
        kind: "hours", hours, activity_type: "food_bank", period: { start: "2026-11-01", end: "2026-11-15" }, point_of_contact: { name: "Pat Example", phone: "555-0100" }, issued_at: "2026-11-16T09:00:00Z", nonce: freshNonce(),
        ...(supersedes === null ? {} : { supersedes }),
      };
      const { attestation, sig } = await issueAttestation({ privateJwk: north.privateJwk, claim: /** @type {any} */ (claim) });
      entries = [...entries, { leaf_hash: await hashLeaf(attestationLeaf(attestation, sig)), month: MONTH, hours, supersedes }];
      const { tree, sth } = await head();
      return { attestation, sig, vouchers, log: { log_id: "ohl-desk", leaf_index: entries.length - 1, size: entries.length, proof: await tree.inclusionProof(entries.length - 1, entries.length), sth } };
    },
  };
}

/** Verify first, as the page does: the memory must be what refuses, not one of the eight checks. */
async function accept(/** @type {any} */ state, /** @type {any} */ desk, /** @type {any} */ bundle, /** @type {string} */ caseRef) {
  const verdict = await verifyBundle(bundle, desk.ctx());
  assert.deepEqual(verdict.checks.filter((c) => !c.ok), []);
  return acceptAtDesk(state, { bundle, caseRef, ctx: desk.ctx() });
}

test("a replaced statement's hours count for one case only, and once", async () => {
  const org = issuer();
  const state = emptyDesk();
  assert.deepEqual(await accept(state, org, await org.issue(52), "A"), { ok: true, already: 0 });
  const second = await org.issue(52, 0);
  assert.deepEqual(await accept(state, org, second, "B"), { ok: false, reason: "counted_for_another_case" });
  assert.deepEqual(await accept(state, org, second, "A"), { ok: true, already: 52 });
  assert.deepEqual(await countedFor(state, "A", MONTH), { hours: 52, statements: 1 });
  assert.deepEqual(await countedFor(state, "B", MONTH), { hours: 0, statements: 0 });
});

test("an entry taken out of the log after it was counted is noticed", async () => {
  const org = issuer();
  const state = emptyDesk();
  await accept(state, org, await org.issue(80), "A");
  org.drop();
  assert.deepEqual(await accept(state, org, await org.issue(80), "B"), { ok: false, reason: "log_rewritten" });
});

test("shrinking a counted entry with a small replacement does not give the capacity back", async () => {
  const org = issuer();
  const state = emptyDesk();
  await accept(state, org, await org.issue(80), "A");
  await org.issue(1, 0);
  assert.deepEqual(await accept(state, org, await org.issue(80), "B"), { ok: false, reason: "desk_capacity_exceeded" });
  assert.deepEqual(await accept(state, org, await org.issue(19), "B"), { ok: true, already: 0 });
});

test("the umbrella's capacity bounds what the desk counts for all its members together", async () => {
  const org = issuer();
  const state = emptyDesk();
  const first = await org.issue(40);
  assert.deepEqual(await acceptAtDesk(state, { bundle: first, caseRef: "A", ctx: org.ctx({ umbrellaTotals: async () => ({ total: 0, vouchedCapacity: 39 }) }) }), { ok: false, reason: "desk_umbrella_exceeded" });
  assert.deepEqual(state.lines, {});
});

test("without a readable log or a vouched capacity nothing is counted", async () => {
  const org = issuer();
  const bundle = await org.issue(20);
  const down = async () => {
    throw new Error("down");
  };
  assert.equal((await acceptAtDesk(emptyDesk(), { bundle, caseRef: "A", ctx: org.ctx({ publishedLog: down }) })).ok, false);
  assert.deepEqual(await acceptAtDesk(emptyDesk(), { bundle, caseRef: "A", ctx: org.ctx({ umbrellaTotals: down }) }), { ok: false, reason: "capacity_unavailable" });
  assert.deepEqual(await acceptAtDesk(emptyDesk(), { bundle: { ...bundle, vouchers: [] }, caseRef: "A", ctx: org.ctx() }), { ok: false, reason: "capacity_unavailable" });
});

test("the memory survives storage, holds no case reference, and a damaged one is recognized", async () => {
  const org = issuer();
  const state = emptyDesk();
  await accept(state, org, await org.issue(20), "JNP-2026-0041873");
  const text = JSON.stringify(state);
  assert.ok(!text.includes("JNP") && !text.includes("0041873"));
  assert.ok(isDesk(JSON.parse(text)));
  for (const bad of [null, [], {}, { ...state, v: "desk.v2" }, { ...state, key: "" }, { ...state, lines: { x: { hours: -1 } } }, { ...state, heads: { x: {} } }]) {
    assert.equal(isDesk(bad), false);
  }
});
