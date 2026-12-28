import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, signDetached } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import { signTreeHead, verifyTreeHead } from "../src/sth.js";

const ROOT = "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328";

/** @returns {import("../src/sth.js").TreeHead} */
const makeHead = () => ({
  log_id: "ohl-demo-log",
  size: 8,
  root: ROOT,
  ts: "2026-11-19T12:00:00.000Z",
  totals_by_period: { "2026-11": 42.5, "2026-10": 17 },
  capacity_by_period: { "2026-11": 80, "2026-10": 80 },
});

test("STH round-trip: sign then verify is true, sig is over canonical JSON of head", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const sth = await signTreeHead(privateJwk, makeHead());
  assert.deepEqual(sth.head, makeHead());
  assert.equal(typeof sth.sig, "string");
  assert.equal(await verifyTreeHead(publicJwk, sth), true);
  // Survives a JSON round trip with different key order.
  const wire = JSON.parse(JSON.stringify({ sig: sth.sig, head: { ...sth.head, totals_by_period: { "2026-10": 17, "2026-11": 42.5 } } }));
  assert.equal(await verifyTreeHead(publicJwk, wire), true);
  // The signature really is over the canonical encoding.
  const { verifyDetached } = await import("../src/crypto.js");
  assert.equal(await verifyDetached(publicJwk, new TextEncoder().encode(canonicalize(sth.head)), sth.sig), true);
});

test("mutated head fields make verification false", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const sth = await signTreeHead(privateJwk, makeHead());
  /** @type {Array<[string, (h: any) => void]>} */
  const mutations = [
    ["size", (h) => void (h.size = 9)],
    ["root", (h) => void (h.root = "0" + h.root.slice(1))],
    ["ts", (h) => void (h.ts = "2026-11-19T12:00:01.000Z")],
    ["log_id", (h) => void (h.log_id = "other")],
    ["totals", (h) => void (h.totals_by_period["2026-11"] = 43)],
    ["capacity", (h) => void (h.capacity_by_period["2026-11"] = 79)],
    ["extra field", (h) => void (h.extra = "x")],
    ["dropped field", (h) => void delete h.capacity_by_period],
  ];
  for (const [name, mutate] of mutations) {
    const copy = structuredClone(sth);
    mutate(copy.head);
    assert.equal(await verifyTreeHead(publicJwk, copy), false, name);
  }
  // Flip the first character: every bit there is significant (the last characters can carry
  // padding bits and an Ed25519 S's always-zero high bits, so replacing them may change nothing).
  const flipped = (sth.sig[0] === "A" ? "B" : "A") + sth.sig.slice(1);
  assert.equal(await verifyTreeHead(publicJwk, { head: sth.head, sig: flipped }), false);
});

test("an extra field is rejected even when the signer signed it", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const head = { ...makeHead(), extra: "x" };
  const sig = await signDetached(privateJwk, new TextEncoder().encode(canonicalize(head)));
  assert.equal(await verifyTreeHead(publicJwk, /** @type {any} */ ({ head, sig })), false);
  await assert.rejects(signTreeHead(privateJwk, /** @type {any} */ (head)), TypeError);
});

test("STH signed by a different key is false", async () => {
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  const sth = await signTreeHead(a.privateJwk, makeHead());
  assert.equal(await verifyTreeHead(a.publicJwk, sth), true);
  assert.equal(await verifyTreeHead(b.publicJwk, sth), false);
});

test("verifyTreeHead returns false, never throws, for malformed STH or key", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const sth = await signTreeHead(privateJwk, makeHead());
  const bads = [
    null,
    undefined,
    "string",
    42,
    [],
    {},
    { head: sth.head },
    { sig: sth.sig },
    { head: null, sig: sth.sig },
    { head: sth.head, sig: 5 },
    { head: sth.head, sig: "not base64 !!" },
    { head: sth.head, sig: "" },
    { head: { ...sth.head, size: -1 }, sig: sth.sig },
    { head: { ...sth.head, size: 1.5 }, sig: sth.sig },
    { head: { ...sth.head, size: 2 ** 31 }, sig: sth.sig },
    { head: { ...sth.head, size: "8" }, sig: sth.sig },
    { head: { ...sth.head, root: "xyz" }, sig: sth.sig },
    { head: { ...sth.head, ts: "yesterday" }, sig: sth.sig },
    { head: { ...sth.head, ts: "2026-11-19T12:00:00+01:00" }, sig: sth.sig },
    { head: { ...sth.head, log_id: 7 }, sig: sth.sig },
    { head: { ...sth.head, totals_by_period: [] }, sig: sth.sig },
    { head: { ...sth.head, totals_by_period: { a: "1" } }, sig: sth.sig },
    { head: { ...sth.head, capacity_by_period: null }, sig: sth.sig },
  ];
  for (const bad of bads) {
    assert.equal(await verifyTreeHead(publicJwk, /** @type {any} */ (bad)), false, JSON.stringify(bad));
  }
  for (const badKey of [null, undefined, {}, "key", { kty: "RSA" }, { kty: "OKP", crv: "Ed25519" }, { kty: "OKP", crv: "Ed25519", x: "AAAA" }]) {
    assert.equal(await verifyTreeHead(/** @type {any} */ (badKey), sth), false, JSON.stringify(badKey));
  }
});

test("signTreeHead rejects a malformed head and a malformed key", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  await assert.rejects(signTreeHead(privateJwk, /** @type {any} */ ({})), TypeError);
  await assert.rejects(signTreeHead(privateJwk, { ...makeHead(), size: -1 }), TypeError);
  await assert.rejects(signTreeHead(privateJwk, { ...makeHead(), root: "abc" }), TypeError);
  await assert.rejects(signTreeHead(privateJwk, { ...makeHead(), size: 2 ** 31 }), TypeError);
  assert.equal((await signTreeHead(privateJwk, { ...makeHead(), size: 2 ** 31 - 1 })).head.size, 2 ** 31 - 1);
  await assert.rejects(signTreeHead(privateJwk, { ...makeHead(), ts: "not a time" }), TypeError);
  await assert.rejects(signTreeHead(publicJwk, makeHead()), TypeError); // public key has no `d`
});
