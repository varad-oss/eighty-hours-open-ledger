// The published log is the truth (Ruling 26): a statement counts only when its leaf is in the log the
// issuer publishes, and the month's total is recomputed from that log's entries, never taken from the
// issuer's own arithmetic. The two review reproductions come first. This file signs the published
// documents itself, so it pins the format rather than copying the implementation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { b64u, signDetached } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import { issueAttestation, attestationLeaf, subjectCommitment } from "../src/attest.js";
import { MerkleLog, hashLeaf } from "../src/merkle.js";
import { signTreeHead } from "../src/sth.js";
import { verifyBundle } from "../src/verify.js";
import { buildWorld, DEFAULT_NETWORK, MONTH, freshNonce } from "./helpers/world.mjs";

const world = await buildWorld();
const issuer = world.issuers.northgate;
const SALT = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => i + 1));

/** Sign an attestation by the pantry, without logging it anywhere. */
async function statement(over = {}) {
  const claim = {
    issuer_origin: issuer.origin,
    issuer_network: DEFAULT_NETWORK,
    ein: issuer.ein,
    subject_commitment: await subjectCommitment("CASE-0001", SALT),
    kind: "hours",
    activity_type: "food_bank",
    period: { start: "2026-11-01", end: "2026-11-15" },
    hours: 80,
    point_of_contact: { name: "Pat Example", phone: "555-0100" },
    issued_at: "2026-11-16T09:00:00Z",
    nonce: freshNonce(),
    ...over,
  };
  return issueAttestation({ privateJwk: issuer.privateJwk, claim });
}

/** The public entry of a signed statement. */
async function entryOf({ attestation, sig }, over = {}) {
  return {
    leaf_hash: await hashLeaf(attestationLeaf(attestation, sig)),
    month: attestation.period.start.slice(0, 7),
    hours: attestation.kind === "hours" ? attestation.hours : 0,
    supersedes: attestation.supersedes ?? null,
    ...over,
  };
}

/** A signed head over the first `size` entries, claiming `total` hours for the month. */
async function headOver(entries, total, size = entries.length) {
  const log = new MerkleLog(entries.slice(0, size).map((e) => e.leaf_hash));
  return signTreeHead(issuer.privateJwk, {
    log_id: "ohl-northgate",
    size,
    root: await log.root(),
    ts: "2026-11-18T00:00:00.000Z",
    totals_by_period: { [MONTH]: total },
    capacity_by_period: { [MONTH]: 100 },
  });
}

/** The published log document: the signed head over every entry, the entries, and the issuer's signature over all of it. */
async function publish(entries, total) {
  const doc = { v: "attest-entries.v1", sth: await headOver(entries, total), entries };
  return { ...doc, sig: await signDetached(issuer.privateJwk, new TextEncoder().encode(canonicalize(doc))) };
}

/** The bundle for the statement at `index`, with its proof against a head over the first `size` entries. */
async function bundleAt(signed, entries, index, total, size = entries.length) {
  const log = new MerkleLog(entries.slice(0, size).map((e) => e.leaf_hash));
  return {
    attestation: signed.attestation,
    sig: signed.sig,
    log: { log_id: "ohl-northgate", leaf_index: index, size, proof: await log.inclusionProof(index, size), sth: await headOver(entries, total, size) },
    vouchers: await world.vouchers("northgate", { capacity: 100 }),
  };
}

const ctxWith = (doc, over = {}) => world.ctx({ publishedLog: async () => doc, ...over });
const check = (verdict, id) => verdict.checks.find((c) => c.id === id);
const oks = (verdict) => verdict.checks.filter((c) => !c.ok).map((c) => [c.id, c.reason]);

test("security S2: a statement signed into a private shadow log is refused, because the published log is empty", async () => {
  const signed = await statement({ hours: 160 });
  const shadow = [await entryOf(signed)];
  const bundle = await bundleAt(signed, shadow, 0, 100);
  const verdict = await verifyBundle(bundle, ctxWith(await publish([], 0)));
  assert.equal(verdict.ok, false, "the public log has no entry for this statement");
  assert.deepEqual([check(verdict, "log_inclusion").ok, check(verdict, "log_inclusion").reason], [false, "not_in_published_log"]);
  assert.equal(check(verdict, "capacity_issuer").reason, "skipped:log_inclusion");
});

test("an understated total: fifty 80-hour statements under a signed total of 80 and capacity 100 are all refused", async () => {
  const signed = [];
  for (let i = 0; i < 50; i++) {
    signed.push(await statement());
  }
  const entries = await Promise.all(signed.map((s) => entryOf(s)));
  const published = await publish(entries, 80);
  let accepted = 0;
  for (let i = 0; i < 50; i++) {
    const verdict = await verifyBundle(await bundleAt(signed[i], entries, i, 80), ctxWith(published));
    accepted += verdict.ok ? 1 : 0;
    if (i === 49) {
      assert.deepEqual([check(verdict, "capacity_issuer").ok, check(verdict, "capacity_issuer").reason], [false, "totals_mismatch,capacity_exceeded"]);
      assert.equal(check(verdict, "log_inclusion").ok, true);
    }
  }
  assert.equal(accepted, 0, "4,000 logged hours against a capacity of 100");
});

test("an issuer that understates hours in its published entries fails every statement it understates", async () => {
  const signed = await statement();
  const entries = [await entryOf(signed, { hours: 1 })];
  const verdict = await verifyBundle(await bundleAt(signed, entries, 0, 1), ctxWith(await publish(entries, 1)));
  assert.equal(check(verdict, "log_inclusion").reason, "entry_mismatch");
});

test("a replaced statement is refused, its replacement passes, and the month counts the hours once", async () => {
  const first = await statement();
  const second = await statement({ supersedes: 0, subject_commitment: await subjectCommitment("CASE-0002", SALT) });
  const entries = [await entryOf(first), await entryOf(second)];
  const published = await publish(entries, 80);
  const old = await verifyBundle(await bundleAt(first, entries, 0, 80, 1), ctxWith(published));
  assert.deepEqual([check(old, "log_inclusion").ok, check(old, "log_inclusion").reason], [false, "superseded"]);
  const current = await verifyBundle(await bundleAt(second, entries, 1, 80), ctxWith(published));
  assert.deepEqual(oks(current), [], "160 logged hours, 80 counted, capacity 100");
});

test("a signed total that does not match the published entries fails, even under capacity", async () => {
  const signed = await statement({ hours: 20 });
  const entries = [await entryOf(signed)];
  const high = await verifyBundle(await bundleAt(signed, entries, 0, 30), ctxWith(await publish(entries, 30)));
  assert.equal(check(high, "capacity_issuer").reason, "totals_mismatch");
  // The statement's own head is honest but the published head lies.
  const published = await verifyBundle(await bundleAt(signed, entries, 0, 20), ctxWith(await publish(entries, 0)));
  assert.equal(check(published, "capacity_issuer").reason, "totals_mismatch");
});

test("without a published log the statement is refused", async () => {
  const signed = await statement({ hours: 20 });
  const entries = [await entryOf(signed)];
  const bundle = await bundleAt(signed, entries, 0, 20);
  for (const publishedLog of [undefined, async () => { throw new Error("offline"); }]) {
    const verdict = await verifyBundle(bundle, world.ctx({ publishedLog }));
    assert.equal(check(verdict, "log_inclusion").reason, "published_log_unavailable");
  }
});

test("a published document that is not exactly right is refused", async () => {
  const signed = await statement({ hours: 20 });
  const other = await statement({ hours: 5 });
  const entries = [await entryOf(signed), await entryOf(other)];
  const bundle = await bundleAt(signed, entries, 0, 25);
  const good = await publish(entries, 25);
  assert.deepEqual(oks(await verifyBundle(bundle, ctxWith(good))), []);
  const resign = async (entries, total) => publish(entries, total);
  const bad = {
    "not a document": "nope",
    "signature over other entries": { ...good, entries: [entries[0], { ...entries[1], hours: 0 }] },
    "fewer entries than the head's size": await (async () => {
      const doc = { v: good.v, sth: good.sth, entries: [entries[0]] };
      return { ...doc, sig: await signDetached(issuer.privateJwk, new TextEncoder().encode(canonicalize(doc))) };
    })(),
    "extra field on an entry": await resign([entries[0], { ...entries[1], note: "x" }], 25),
    "supersedes itself": await resign([entries[0], { ...entries[1], supersedes: 1 }], 20),
    "supersedes a later entry": await resign([{ ...entries[0], supersedes: 1 }, entries[1]], 5),
    "supersedes another month": await resign([entries[0], { ...entries[1], month: "2026-10", supersedes: 0 }], 0),
    "negative hours": await resign([entries[0], { ...entries[1], hours: -20 }], 0),
  };
  for (const [name, doc] of Object.entries(bad)) {
    const verdict = await verifyBundle(bundle, ctxWith(doc));
    assert.equal(check(verdict, "log_inclusion").reason, "bad_published_log", name);
  }
});

test("a statement's head that is not a prefix of the published log is refused", async () => {
  const signed = await statement({ hours: 20 });
  const mine = await entryOf(signed);
  const bundle = await bundleAt(signed, [await entryOf(await statement({ hours: 1 })), mine], 1, 21);
  const published = await publish([await entryOf(await statement({ hours: 2 })), mine], 22);
  const verdict = await verifyBundle(bundle, ctxWith(published));
  assert.equal(check(verdict, "log_inclusion").reason, "inconsistent_with_published_log");
});

test("a passing replacement says how many earlier statements it replaces, counted along the published chain", async () => {
  const first = await statement();
  const other = await statement({ hours: 5 });
  const second = await statement({ supersedes: 0 });
  const third = await statement({ supersedes: 2 });
  const entries = [await entryOf(first), await entryOf(other), await entryOf(second), await entryOf(third)];
  const published = await publish(entries, 85);
  const run = async (signed, index) => verifyBundle(await bundleAt(signed, entries, index, 85), ctxWith(published));
  const newest = await run(third, 3);
  assert.deepEqual(oks(newest), []);
  assert.equal(newest.replaces, 2, "leaf 3 replaces leaf 2, which replaced leaf 0; leaf 1 is not in the chain");
  assert.equal("replaces" in (await run(other, 1)), false, "a statement that replaces nothing says nothing");
  const old = await run(first, 0);
  assert.equal(old.ok, false, "a replaced statement still does not count");
  assert.equal("replaces" in old, false);
});
