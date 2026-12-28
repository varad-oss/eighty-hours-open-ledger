import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateKeyPair, signDetached } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import { signVoucher, validateVoucherShape, verifyBinding } from "../src/binding.js";

const readJson = async (name) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const { orgs: BMF } = await readJson("fictional-bmf.json");
const { signers: FIXTURE_PINNED } = await readJson("pinned-vouchers.json");

const ORIGIN = "https://northgate.tri-river.example";
const EIN = "99-0000001";
const NOW = new Date("2026-11-15T12:00:00Z");

// Fresh key pairs for each signer, generated at runtime (fixtures hold public keys only).
const keys = {
  "tri-river-food": await generateKeyPair(),
  "state-coverage-office": await generateKeyPair(),
  "primary-care-association": await generateKeyPair(),
  attacker: await generateKeyPair(),
  attacker2: await generateKeyPair(),
};
const PINNED = Object.fromEntries(["tri-river-food", "state-coverage-office", "primary-care-association"].map((id) => [id, { publicJwk: keys[id].publicJwk }]));

const binding = (signer, over = {}) => ({
  v: "voucher.v1",
  kind: "binding",
  signer,
  issuer_origin: ORIGIN,
  ein: EIN,
  issued_at: "2026-10-01T00:00:00Z",
  expires_at: "2027-10-01T00:00:00Z",
  ...over,
});
const capacity = (signer, by, over = {}) => ({ ...binding(signer, { kind: "capacity" }), capacity_by_period: by, ...over });

const sign = (signer, voucher) => signVoucher(keys[signer].privateJwk, voucher);

const verify = (vouchers, over = {}) =>
  verifyBinding({ issuerOrigin: ORIGIN, ein: EIN, vouchers, bmf: BMF, pinned: PINNED, now: NOW, ...over });

test("fixtures are labelled fictional and carry public keys only", async () => {
  const bmf = await readJson("fictional-bmf.json");
  const pinned = await readJson("pinned-vouchers.json");
  assert.match(bmf._note, /fictional/i);
  assert.match(pinned._note, /fictional/i);
  assert.ok(Object.keys(bmf.orgs).length >= 6);
  for (const ein of Object.keys(bmf.orgs)) {
    assert.match(ein, /^99-\d{7}$/);
  }
  assert.ok(!JSON.stringify(pinned).includes('"d"'));
  for (const s of Object.values(pinned.signers)) {
    assert.equal(s.publicJwk.crv, "Ed25519");
    assert.equal(s.publicJwk.d, undefined);
  }
  assert.ok(Object.keys(FIXTURE_PINNED).length >= 2);
});

test("two valid pinned binding vouchers and an active EIN: ok", async () => {
  const r = await verify([await sign("tri-river-food", binding("tri-river-food")), await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r, { ok: true, reasons: [], vouchedCapacity: null, ignored: [] });
});

test("two bindings plus a capacity voucher: ok with vouched capacity", async () => {
  const cap = { "2026-10": 120, "2026-11": 150 };
  const r = await verify([
    await sign("tri-river-food", binding("tri-river-food")),
    await sign("state-coverage-office", binding("state-coverage-office")),
    await sign("tri-river-food", capacity("tri-river-food", cap)),
  ]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.vouchedCapacity, cap);
});

test("one voucher: needs_2_vouchers", async () => {
  const r = await verify([await sign("tri-river-food", binding("tri-river-food"))]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("no vouchers at all: needs_2_vouchers", async () => {
  const r = await verify([]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
  assert.equal(r.vouchedCapacity, null);
});

test("two vouchers from the same signer count once", async () => {
  const a = await sign("tri-river-food", binding("tri-river-food"));
  const b = await sign("tri-river-food", binding("tri-river-food", { issued_at: "2026-10-02T00:00:00Z" }));
  const r = await verify([a, b]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("a capacity voucher does not count toward the two binding vouchers", async () => {
  const r = await verify([
    await sign("tri-river-food", binding("tri-river-food")),
    await sign("state-coverage-office", capacity("state-coverage-office", { "2026-10": 10 })),
  ]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("attacker-controlled colluding domains cannot satisfy the binding", async () => {
  const r = await verify([
    await sign("attacker", binding("attacker", { issuer_origin: ORIGIN })),
    await sign("attacker2", binding("attacker2", { issuer_origin: ORIGIN })),
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
  assert.deepEqual(r.ignored, [
    { index: 0, why: "unpinned_signer" },
    { index: 1, why: "unpinned_signer" },
  ]);
});

test("attackers claiming a pinned signer id with their own key fail the signature", async () => {
  const forged = await signVoucher(keys.attacker.privateJwk, binding("tri-river-food"));
  const r = await verify([forged, await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "bad_signature" }]);
});

test("signer ids that collide with Object.prototype names are unpinned, not crashes", async () => {
  const v = binding("constructor");
  const sig = await signDetached(keys.attacker.privateJwk, new TextEncoder().encode(canonicalize(v)));
  const r = await verify([{ voucher: v, sig }]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "unpinned_signer" }]);
});

test("a voucher tampered after signing is a bad signature", async () => {
  const good = await sign("tri-river-food", binding("tri-river-food"));
  const tampered = { voucher: { ...good.voucher, expires_at: "2099-01-01T00:00:00Z" }, sig: good.sig };
  const r = await verify([tampered, await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "bad_signature" }]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("a malformed signature string is a bad signature", async () => {
  const good = await sign("tri-river-food", binding("tri-river-food"));
  const r = await verify([{ voucher: good.voucher, sig: "not*base64" }, await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "bad_signature" }]);
});

test("a malformed pinned key is bad_signature and never throws", async () => {
  const pinned = { ...PINNED, "tri-river-food": { publicJwk: {} } };
  const r = await verify([await sign("tri-river-food", binding("tri-river-food")), await sign("state-coverage-office", binding("state-coverage-office"))], { pinned });
  assert.equal(r.ok, false);
  assert.deepEqual(r.ignored, [{ index: 0, why: "bad_signature" }]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
  // Also tolerate a pinned entry with no publicJwk at all, and a key of the wrong curve.
  const r2 = await verify([await sign("tri-river-food", binding("tri-river-food"))], {
    pinned: { "tri-river-food": {}, "state-coverage-office": { publicJwk: { kty: "OKP", crv: "Ed25519", x: "!!!" } } },
  });
  assert.deepEqual(r2.ignored, [{ index: 0, why: "bad_signature" }]);
});

test("a voucher for another issuer_origin is ignored even with a valid pinned signature", async () => {
  const other = await sign("tri-river-food", binding("tri-river-food", { issuer_origin: "https://riverside.tri-river.example" }));
  const r = await verify([other, await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "wrong_issuer" }]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("a voucher for another ein is ignored even with a valid pinned signature", async () => {
  const other = await sign("tri-river-food", binding("tri-river-food", { ein: "99-0000002" }));
  const r = await verify([other, await sign("state-coverage-office", binding("state-coverage-office"))]);
  assert.deepEqual(r.ignored, [{ index: 0, why: "wrong_ein" }]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("expired and not-yet-valid vouchers are ignored; the window is [issued_at, expires_at)", async () => {
  const expired = await sign("tri-river-food", binding("tri-river-food", { issued_at: "2025-01-01T00:00:00Z", expires_at: "2026-01-01T00:00:00Z" }));
  const future = await sign("state-coverage-office", binding("state-coverage-office", { issued_at: "2026-12-01T00:00:00Z", expires_at: "2027-12-01T00:00:00Z" }));
  const r = await verify([expired, future]);
  assert.deepEqual(r.ignored, [
    { index: 0, why: "expired" },
    { index: 1, why: "not_yet_valid" },
  ]);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);

  const edge = [await sign("tri-river-food", binding("tri-river-food", { issued_at: NOW.toISOString().replace(".000", ""), expires_at: "2027-01-01T00:00:00Z" })), await sign("state-coverage-office", binding("state-coverage-office", { issued_at: "2026-01-01T00:00:00Z", expires_at: NOW.toISOString().replace(".000", "") }))];
  const r2 = await verify(edge);
  assert.deepEqual(r2.ignored, [{ index: 1, why: "expired" }]);
});

test("ein missing from the registry: ein_not_in_registry", async () => {
  const ein = "99-0000099";
  const r = await verify(
    [await sign("tri-river-food", binding("tri-river-food", { ein })), await sign("state-coverage-office", binding("state-coverage-office", { ein }))],
    { ein },
  );
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ["ein_not_in_registry"]);
});

test("ein present but not active: ein_not_in_registry", async () => {
  for (const ein of ["99-0000005", "99-0000006"]) {
    const r = await verify(
      [await sign("tri-river-food", binding("tri-river-food", { ein })), await sign("state-coverage-office", binding("state-coverage-office", { ein }))],
      { ein },
    );
    assert.deepEqual(r.reasons, ["ein_not_in_registry"], ein);
  }
});

test("an ein named like an Object.prototype key is not in the registry", async () => {
  const r = await verify([], { ein: "constructor" });
  assert.deepEqual(r.reasons, ["ein_not_in_registry", "needs_2_vouchers"]);
});

test("reasons lists every failed condition", async () => {
  const r = await verify([], { ein: "99-0000099" });
  assert.deepEqual(r.reasons, ["ein_not_in_registry", "needs_2_vouchers"]);
  assert.equal(r.ok, false);
});

test("capacity from two signers merges per period, taking the minimum on disagreement", async () => {
  const r = await verify([
    await sign("tri-river-food", binding("tri-river-food")),
    await sign("state-coverage-office", binding("state-coverage-office")),
    await sign("tri-river-food", capacity("tri-river-food", { "2026-10": 100, "2026-11": 80 })),
    await sign("primary-care-association", capacity("primary-care-association", { "2026-10": 60, "2026-12": 40 })),
  ]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.vouchedCapacity, { "2026-10": 60, "2026-11": 80, "2026-12": 40 });
});

test("an ignored capacity voucher contributes nothing", async () => {
  const r = await verify([
    await sign("tri-river-food", binding("tri-river-food")),
    await sign("state-coverage-office", binding("state-coverage-office")),
    await sign("attacker", capacity("attacker", { "2026-10": 1_000_000 })),
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.vouchedCapacity, null);
  assert.deepEqual(r.ignored, [{ index: 2, why: "unpinned_signer" }]);
});

test("a structurally invalid entry is ignored as bad_shape without throwing", async () => {
  const good = await sign("tri-river-food", binding("tri-river-food"));
  const entries = [null, "x", {}, { voucher: good.voucher }, { voucher: { ...good.voucher, extra: 1 }, sig: good.sig }, { voucher: good.voucher, sig: 5 }];
  const r = await verify(entries);
  assert.deepEqual(
    r.ignored,
    entries.map((_, index) => ({ index, why: "bad_shape" })),
  );
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
});

test("verifyBinding rejects non-array vouchers and an invalid now", async () => {
  await assert.rejects(() => verify("nope"), TypeError);
  await assert.rejects(() => verify([], { now: new Date("garbage") }), TypeError);
  await assert.rejects(() => verify([], { now: "2026-11-15" }), TypeError);
});

test("signVoucher returns {voucher, sig} with a signature over the canonical voucher", async () => {
  const v = binding("tri-river-food");
  const out = await sign("tri-river-food", v);
  assert.deepEqual(Object.keys(out).sort(), ["sig", "voucher"]);
  assert.deepEqual(out.voucher, v);
  const { verifyDetached } = await import("../src/crypto.js");
  assert.equal(await verifyDetached(keys["tri-river-food"].publicJwk, new TextEncoder().encode(canonicalize(v)), out.sig), true);
});

test("signVoucher rejects capacity_by_period on a binding voucher", async () => {
  await assert.rejects(() => sign("tri-river-food", binding("tri-river-food", { capacity_by_period: { "2026-10": 5 } })), TypeError);
});

test("signVoucher rejects a capacity voucher without capacity_by_period", async () => {
  await assert.rejects(() => sign("tri-river-food", binding("tri-river-food", { kind: "capacity" })), TypeError);
});

test("signVoucher rejects umbrella_origin on a binding voucher but allows it on capacity", async () => {
  await assert.rejects(() => sign("tri-river-food", binding("tri-river-food", { umbrella_origin: "https://tri-river.example" })), TypeError);
  const ok = await sign("tri-river-food", capacity("tri-river-food", { "2026-10": 5 }, { umbrella_origin: "https://tri-river.example" }));
  assert.equal(ok.voucher.umbrella_origin, "https://tri-river.example");
});

test("signVoucher rejects other invalid shapes", async () => {
  const bad = [
    binding("tri-river-food", { v: "voucher.v2" }),
    binding("tri-river-food", { kind: "other" }),
    binding("tri-river-food", { signer: "" }),
    binding("tri-river-food", { issuer_origin: "https://x.example/path" }),
    binding("tri-river-food", { issuer_origin: "http://remote.example" }),
    binding("tri-river-food", { ein: "123456789" }),
    binding("tri-river-food", { issued_at: "2026-10-01" }),
    binding("tri-river-food", { issued_at: "2026-02-31T00:00:00Z" }),
    binding("tri-river-food", { expires_at: "2026-10-01T00:00:00Z" }),
    binding("tri-river-food", { expires_at: "2026-09-01T00:00:00Z" }),
    binding("tri-river-food", { unknown: true }),
    capacity("tri-river-food", { "2026-13": 5 }),
    capacity("tri-river-food", { "2026-10": -1 }),
    capacity("tri-river-food", { "2026-10": 1.5 }),
    capacity("tri-river-food", { "2026-10": "5" }),
    capacity("tri-river-food", {}, { capacity_by_period: [] }),
    capacity("tri-river-food", { "2026-10": 5 }, { umbrella_origin: "not an origin" }),
    null,
    [],
  ];
  for (const v of bad) {
    await assert.rejects(() => signVoucher(keys["tri-river-food"].privateJwk, v), TypeError, JSON.stringify(v));
  }
});

test("validateVoucherShape reports stable error strings", () => {
  assert.deepEqual(validateVoucherShape(binding("a")), { ok: true, errors: [] });
  const r = validateVoucherShape(binding("a", { capacity_by_period: { "2026-10": 1 } }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.includes("forbidden:capacity_by_period"));
  assert.ok(validateVoucherShape(capacity("a", {}, { capacity_by_period: undefined })).errors.includes("missing:capacity_by_period"));
  assert.ok(validateVoucherShape({ ...binding("a"), x: 1 }).errors.includes("unknown_field:x"));
});

test("issuer_network: optional text field, covered by the signature, wrong type rejected", async () => {
  assert.deepEqual(validateVoucherShape(binding("a", { issuer_network: "northgate_pantry" })), { ok: true, errors: [] });
  for (const bad of ["", "   ", 7, null, {}, ["x"]]) {
    assert.ok(validateVoucherShape(binding("a", { issuer_network: bad })).errors.includes("bad:issuer_network"), JSON.stringify(bad));
  }
  const signed = await sign("tri-river-food", binding("tri-river-food", { issuer_network: "net_a" }));
  assert.ok(canonicalize(signed.voucher).includes("net_a"));
  // Changing the network after signing breaks the signature.
  const tampered = { ...signed, voucher: { ...signed.voucher, issuer_network: "net_b" } };
  const r = await verify([tampered, await sign("state-coverage-office", binding("state-coverage-office"))], { issuerNetwork: "net_b" });
  assert.deepEqual(r.ignored, [{ index: 0, why: "bad_signature" }]);
});

test("a voucher naming issuer_network binds only that network on a shared origin", async () => {
  const a = (signer) => sign(signer, binding(signer, { issuer_network: "net_a" }));
  const both = [await a("tri-river-food"), await a("state-coverage-office")];
  assert.equal((await verify(both, { issuerNetwork: "net_a" })).ok, true);
  const other = await verify(both, { issuerNetwork: "net_b" });
  assert.equal(other.ok, false);
  assert.deepEqual(other.ignored, [{ index: 0, why: "wrong_network" }, { index: 1, why: "wrong_network" }]);
  assert.deepEqual(other.reasons, ["needs_2_vouchers"]);
  // With no network on the caller side, a network-scoped voucher does not count either.
  assert.equal((await verify(both)).ok, false);
});

test("a voucher without issuer_network still binds the whole origin", async () => {
  const plain = [await sign("tri-river-food", binding("tri-river-food")), await sign("state-coverage-office", binding("state-coverage-office"))];
  assert.equal((await verify(plain, { issuerNetwork: "net_a" })).ok, true);
  assert.equal((await verify(plain, { issuerNetwork: "net_b" })).ok, true);
  assert.equal((await verify(plain)).ok, true);
});

test("one key pinned under two signer ids counts once (no quorum from a duplicated key)", async () => {
  // Carry from T6: the same public key under two ids must not satisfy "two independent signers".
  const twice = { ...PINNED, "state-coverage-office": { publicJwk: { ...PINNED["tri-river-food"].publicJwk } } };
  const a = await signVoucher(keys["tri-river-food"].privateJwk, binding("tri-river-food"));
  const b = await signVoucher(keys["tri-river-food"].privateJwk, binding("state-coverage-office"));
  const r = await verify([a, b], { pinned: twice });
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ["needs_2_vouchers"]);
  // Two genuinely different keys still satisfy it.
  const c = await sign("state-coverage-office", binding("state-coverage-office"));
  assert.equal((await verify([a, c])).ok, true);
});
