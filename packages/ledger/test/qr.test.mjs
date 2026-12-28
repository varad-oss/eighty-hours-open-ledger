import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { buildQrFragment, parseQrFragment, verifySubjectBinding } from "../src/qr.js";
import { b64u } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import { subjectCommitment } from "../src/attest.js";
import { buildWorld } from "./helpers/world.mjs";

const world = await buildWorld();
const SALT = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => i + 1)); // the world's salt
const CASE_REF = "CASE-0001"; // the world's case reference

const fragmentOf = (obj) => b64u.encode(deflateRawSync(Buffer.from(canonicalize(obj))));

test("a typical one-attestation bundle fits in 2,400 characters and round-trips", async () => {
  const bundle = await world.bundle("northgate");
  const fragment = await buildQrFragment(bundle, SALT);
  assert.match(fragment, /^[A-Za-z0-9_-]+$/);
  assert.ok(fragment.length <= 2400, `fragment is ${fragment.length} chars`);
  const parsed = await parseQrFragment(fragment);
  const { vouchers, ...rest } = bundle;
  assert.deepEqual(parsed.bundle, rest);
  assert.equal(parsed.salt, SALT);
});

test("the fragment never contains the case reference or the vouchers", async () => {
  const bundle = await world.bundle("northgate");
  const fragment = await buildQrFragment(bundle, SALT);
  assert.ok(!fragment.includes(CASE_REF));
  assert.ok(!fragment.includes("vouchers"));
  // also check the decompressed payload, not just the compressed text
  const parsed = await parseQrFragment(fragment);
  const text = canonicalize(parsed);
  assert.ok(!text.includes(CASE_REF));
  assert.ok(!text.includes("vouchers"));
  assert.equal("vouchers" in parsed.bundle, false);
});

test("building does not mutate the caller's bundle", async () => {
  const bundle = await world.bundle("northgate");
  const before = canonicalize(bundle);
  await buildQrFragment(bundle, SALT);
  assert.equal(canonicalize(bundle), before);
});

test("buildQrFragment rejects bad input", async () => {
  await assert.rejects(buildQrFragment(null, SALT), TypeError);
  await assert.rejects(buildQrFragment({ attestation: {} }, 42), TypeError);
});

test("parseQrFragment rejects malformed input with TypeError", async () => {
  const good = { v: 1, bundle: { attestation: {}, sig: "s", log: {} }, salt: SALT };
  await parseQrFragment(fragmentOf(good)); // sanity: the helper builds a parseable fragment
  const cases = {
    "not a string": 42,
    "bad base64url": "not base64url!",
    "padding": `${fragmentOf(good)}=`,
    "impossible length": "A",
    "not deflate": b64u.encode(new TextEncoder().encode("hello, world, not deflate data")),
    "empty": "",
    "wrong v": fragmentOf({ ...good, v: 2 }),
    "missing v": fragmentOf({ bundle: good.bundle, salt: SALT }),
    "missing bundle": fragmentOf({ v: 1, salt: SALT }),
    "missing salt": fragmentOf({ v: 1, bundle: good.bundle }),
    "bundle not an object": fragmentOf({ v: 1, bundle: "x", salt: SALT }),
    "bundle is array": fragmentOf({ v: 1, bundle: [], salt: SALT }),
    "salt not a string": fragmentOf({ v: 1, bundle: good.bundle, salt: 5 }),
    "not json": b64u.encode(deflateRawSync(Buffer.from("nope{"))),
    "json array": fragmentOf([1, 2]),
    "payload includes vouchers": fragmentOf({ v: 1, bundle: { ...good.bundle, vouchers: [] }, salt: SALT }),
  };
  for (const [name, input] of Object.entries(cases)) {
    await assert.rejects(parseQrFragment(/** @type {any} */ (input)), TypeError, name);
  }
});

test("a decompression bomb is rejected", async () => {
  const bomb = b64u.encode(deflateRawSync(Buffer.alloc(10 * 1024 * 1024, 0x20)));
  assert.ok(bomb.length < 20_000, "the bomb itself is small");
  await assert.rejects(parseQrFragment(bomb), TypeError);
  const justOver = b64u.encode(deflateRawSync(Buffer.alloc(64 * 1024 + 1, 0x20)));
  await assert.rejects(parseQrFragment(justOver), TypeError);
});

test("verifySubjectBinding is true for the right case reference and false for another", async () => {
  const bundle = await world.bundle("northgate");
  const parsed = await parseQrFragment(await buildQrFragment(bundle, SALT));
  assert.equal(await verifySubjectBinding(parsed, CASE_REF), true);
  assert.equal(await verifySubjectBinding(parsed, "CASE-0002"), false);
  assert.equal(await verifySubjectBinding(parsed, "case-0001"), false);
});

test("verifySubjectBinding is false, never a throw, on malformed input", async () => {
  const bundle = await world.bundle("northgate");
  const good = { bundle, salt: SALT };
  const bad = [
    null,
    undefined,
    42,
    {},
    { bundle: {}, salt: SALT },
    { bundle: { attestation: {} }, salt: SALT },
    { bundle: { attestation: { subject_commitment: 5 } }, salt: SALT },
    { bundle, salt: "!!" },
    { bundle, salt: "AAAA" }, // decodes to too few bytes
    { bundle, salt: 7 },
    { salt: SALT },
  ];
  for (const parsed of bad) {
    assert.equal(await verifySubjectBinding(/** @type {any} */ (parsed), CASE_REF), false);
  }
  for (const ref of [undefined, null, "", 5]) {
    assert.equal(await verifySubjectBinding(good, /** @type {any} */ (ref)), false);
  }
});

test("the commitment is checked against the attestation, not trusted from the salt alone", async () => {
  const bundle = await world.bundle("northgate");
  const otherSalt = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => 99 - i));
  assert.equal(await verifySubjectBinding({ bundle, salt: otherSalt }, CASE_REF), false);
  assert.equal(await subjectCommitment(CASE_REF, SALT), bundle.attestation.subject_commitment);
});
