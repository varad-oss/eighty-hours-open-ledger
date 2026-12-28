import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateKeyPair, b64u, verifyDetached } from "../src/crypto.js";
import { canonicalize } from "../src/canonical.js";
import {
  subjectCommitment,
  issueAttestation,
  validateAttestationShape,
  verifyAttestationSignature,
  attestationLeaf,
  memberSalt,
} from "../src/attest.js";

const SALT_BYTES = Uint8Array.from({ length: 16 }, (_, i) => i);
const SALT = b64u.encode(SALT_BYTES);
const NONCE = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => 0xf0 + i));
const COMMITMENT = "a".repeat(64);

/** A valid hours claim (everything except `v`). */
const hoursClaim = () => ({
  issuer_origin: "https://volunteer.example.org",
  issuer_network: "Example Volunteer Network",
  ein: "12-3456789",
  subject_commitment: COMMITMENT,
  kind: "hours",
  activity_type: "food_bank",
  period: { start: "2026-10-01", end: "2026-10-31" },
  hours: 42,
  point_of_contact: { name: "Pat Example", phone: "555-0100" },
  issued_at: "2026-11-01T09:30:00Z",
  nonce: NONCE,
});

/** A valid exemption claim (everything except `v`). */
const exemptionClaim = () => ({
  issuer_origin: "http://localhost:8787",
  issuer_network: "Example Care Network",
  ein: "98-7654321",
  subject_commitment: COMMITMENT,
  kind: "exemption",
  activity_type: "exemption",
  period: { start: "2026-10-01", end: "2026-10-31" },
  exemption_category: "medically_frail",
  valid_until: "2027-03-31",
  point_of_contact: { name: "Pat Example", phone: "555-0100" },
  issued_at: "2026-11-01T09:30:00.123Z",
  nonce: NONCE,
});

const hoursAtt = () => ({ v: "attest.v1", ...hoursClaim() });
const exemptionAtt = () => ({ v: "attest.v1", ...exemptionClaim() });

/** @param {unknown} a */
const errorsOf = (a) => validateAttestationShape(a).errors;

// --- subjectCommitment ---

test("subjectCommitment golden vector matches independent SHA-256 over caseRef bytes then salt bytes", async () => {
  const expected = createHash("sha256")
    .update(Buffer.concat([Buffer.from("JNP-2026-0041873", "utf8"), Buffer.from(SALT_BYTES)]))
    .digest("hex");
  assert.equal(await subjectCommitment("JNP-2026-0041873", SALT), expected);
  assert.match(expected, /^[0-9a-f]{64}$/);
});

test("subjectCommitment is stable for same inputs and differs for different salts or caseRefs", async () => {
  const a = await subjectCommitment("CASE-1", SALT);
  assert.equal(await subjectCommitment("CASE-1", SALT), a);
  const otherSalt = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => 0x10 + i));
  assert.notEqual(await subjectCommitment("CASE-1", otherSalt), a);
  assert.notEqual(await subjectCommitment("CASE-2", SALT), a);
});

test("subjectCommitment rejects short or malformed salt and empty or non-string caseRef with TypeError", async () => {
  await assert.rejects(subjectCommitment("CASE-1", b64u.encode(new Uint8Array(15))), TypeError);
  await assert.rejects(subjectCommitment("CASE-1", ""), TypeError);
  await assert.rejects(subjectCommitment("CASE-1", "not base64url!!"), TypeError);
  await assert.rejects(subjectCommitment("", SALT), TypeError);
  await assert.rejects(subjectCommitment(/** @type {any} */ (42), SALT), TypeError);
  // 16 bytes is the minimum and is accepted.
  assert.match(await subjectCommitment("CASE-1", b64u.encode(new Uint8Array(16))), /^[0-9a-f]{64}$/);
});

// --- validateAttestationShape: accept ---

test("valid hours and exemption attestations pass with no errors", () => {
  assert.deepEqual(validateAttestationShape(hoursAtt()), { ok: true, errors: [] });
  assert.deepEqual(validateAttestationShape(exemptionAtt()), { ok: true, errors: [] });
});

test("hours boundaries 0 and 744 pass", () => {
  assert.equal(validateAttestationShape({ ...hoursAtt(), hours: 0 }).ok, true);
  assert.equal(validateAttestationShape({ ...hoursAtt(), hours: 744 }).ok, true);
});

// --- validateAttestationShape: reject ---

test("non-object input is rejected", () => {
  for (const bad of [null, undefined, 3, "x", []]) {
    assert.deepEqual(errorsOf(bad), ["bad:attestation"]);
  }
});

test("missing fields give missing:<name>", () => {
  for (const name of Object.keys(hoursAtt())) {
    const a = /** @type {Record<string, unknown>} */ (hoursAtt());
    delete a[name];
    assert.ok(errorsOf(a).includes(`missing:${name}`), `expected missing:${name}, got ${errorsOf(a)}`);
  }
  const noNonce = /** @type {Record<string, unknown>} */ (hoursAtt());
  delete noNonce.nonce;
  assert.deepEqual(errorsOf(noNonce), ["missing:nonce"]);
});

test("wrong version is bad:v", () => {
  assert.deepEqual(errorsOf({ ...hoursAtt(), v: "attest.v2" }), ["bad:v"]);
});

test("hours must be an integer in 0..744", () => {
  for (const hours of [-1, 1.5, 745, NaN, Infinity, "8", null]) {
    assert.deepEqual(errorsOf({ ...hoursAtt(), hours }), ["bad:hours"], `hours=${String(hours)}`);
  }
});

test("kind hours requires hours and forbids exemption fields", () => {
  const noHours = /** @type {Record<string, unknown>} */ (hoursAtt());
  delete noHours.hours;
  assert.deepEqual(errorsOf(noHours), ["missing:hours"]);
  const e = errorsOf({ ...hoursAtt(), exemption_category: "x", valid_until: "2027-01-01" });
  assert.deepEqual(e.sort(), ["unexpected:exemption_category", "unexpected:valid_until"]);
});

test("kind exemption forbids hours and requires exemption_category and valid_until", () => {
  assert.deepEqual(errorsOf({ ...exemptionAtt(), hours: 4 }), ["unexpected:hours"]);
  const a = /** @type {Record<string, unknown>} */ (exemptionAtt());
  delete a.exemption_category;
  delete a.valid_until;
  assert.deepEqual(errorsOf(a).sort(), ["missing:exemption_category", "missing:valid_until"]);
  assert.deepEqual(errorsOf({ ...exemptionAtt(), exemption_category: "" }), ["bad:exemption_category"]);
  assert.deepEqual(errorsOf({ ...exemptionAtt(), valid_until: "2027-02-30" }), ["bad:valid_until"]);
  assert.deepEqual(errorsOf({ ...exemptionAtt(), valid_until: "2027/03/31" }), ["bad:valid_until"]);
});

test("exemption activity_type must be exemption", () => {
  assert.deepEqual(errorsOf({ ...exemptionAtt(), activity_type: "food_bank" }), ["bad:activity_type"]);
});

test("bad kind is bad:kind", () => {
  assert.deepEqual(errorsOf({ ...hoursAtt(), kind: "other" }), ["bad:kind"]);
});

test("unknown top-level and nested fields are rejected", () => {
  assert.deepEqual(errorsOf({ ...hoursAtt(), extra: 1 }), ["unknown_field:extra"]);
  assert.deepEqual(
    errorsOf({ ...hoursAtt(), period: { start: "2026-10-01", end: "2026-10-31", tz: "UTC" } }),
    ["unknown_field:period.tz"],
  );
  assert.deepEqual(
    errorsOf({ ...hoursAtt(), point_of_contact: { name: "A", phone: "1", email: "a@b.c" } }),
    ["unknown_field:point_of_contact.email"],
  );
});

test("period rules: end before start, bad dates, span over 31 days", () => {
  const p = (/** @type {string} */ start, /** @type {string} */ end) => ({ ...hoursAtt(), period: { start, end } });
  assert.deepEqual(errorsOf(p("2026-10-31", "2026-10-01")), ["bad:period.end_before_start"]);
  assert.deepEqual(errorsOf(p("2026-02-30", "2026-03-01")), ["bad:period.start"]);
  assert.deepEqual(errorsOf(p("2026-10-01", "10/31/2026")), ["bad:period.end"]);
  assert.deepEqual(errorsOf(p("2026-10-01", "2026-11-02")), ["bad:period.span"]);
  // Inclusive: 31 days (Oct 1 to Oct 31) is the largest allowed; same-day is allowed.
  assert.equal(validateAttestationShape(p("2026-10-01", "2026-10-31")).ok, true);
  assert.equal(validateAttestationShape(p("2026-10-05", "2026-10-05")).ok, true);
  assert.deepEqual(errorsOf({ ...hoursAtt(), period: "2026-10" }), ["bad:period"]);
  const noEnd = { ...hoursAtt(), period: { start: "2026-10-01" } };
  assert.deepEqual(errorsOf(noEnd), ["missing:period.end"]);
});

test("any key matching /ssn|social/i is forbidden at any depth", () => {
  assert.deepEqual(errorsOf({ ...hoursAtt(), ssn: "123-45-6789" }), ["forbidden_field:ssn"]);
  assert.deepEqual(errorsOf({ ...hoursAtt(), Social_Security: "x" }), ["forbidden_field:Social_Security"]);
  assert.deepEqual(
    errorsOf({ ...hoursAtt(), point_of_contact: { name: "A", phone: "1", SSN: "x" } }),
    ["forbidden_field:SSN"],
  );
  assert.deepEqual(errorsOf({ ...hoursAtt(), period: { start: "2026-10-01", end: "2026-10-02", socialId: 1 } }), [
    "forbidden_field:socialId",
  ]);
  assert.deepEqual(errorsOf({ ...hoursAtt(), extra: { deep: [{ ssn: 1 }] } }).sort(), [
    "forbidden_field:ssn",
    "unknown_field:extra",
  ]);
});

test("issuer_origin: https origin or http localhost/127.0.0.1 with port; no path", () => {
  const o = (/** @type {string} */ issuer_origin) => errorsOf({ ...hoursAtt(), issuer_origin });
  assert.deepEqual(o("https://a.example.org"), []);
  assert.deepEqual(o("https://a.example.org:8443"), []);
  assert.deepEqual(o("http://localhost:3000"), []);
  assert.deepEqual(o("http://127.0.0.1:8787"), []);
  for (const bad of [
    "https://a.example.org/",
    "https://a.example.org/path",
    "http://a.example.org",
    "http://localhost",
    "http://localhost:3000/x",
    "ftp://a.example.org",
    "a.example.org",
    "https://u:p@a.example.org",
    "",
  ]) {
    assert.deepEqual(o(bad), ["bad:issuer_origin"], bad);
  }
});

test("other scalar field rules", () => {
  const set = (/** @type {Record<string, unknown>} */ patch) => errorsOf({ ...hoursAtt(), ...patch });
  assert.deepEqual(set({ issuer_network: "" }), ["bad:issuer_network"]);
  assert.deepEqual(set({ ein: "123456789" }), ["bad:ein"]);
  assert.deepEqual(set({ ein: "12-345678" }), ["bad:ein"]);
  assert.deepEqual(set({ subject_commitment: "A".repeat(64) }), ["bad:subject_commitment"]);
  assert.deepEqual(set({ subject_commitment: "a".repeat(63) }), ["bad:subject_commitment"]);
  assert.deepEqual(set({ activity_type: "" }), ["bad:activity_type"]);
  assert.deepEqual(set({ issued_at: "2026-11-01T09:30:00+00:00" }), ["bad:issued_at"]);
  assert.deepEqual(set({ issued_at: "2026-11-01" }), ["bad:issued_at"]);
  assert.deepEqual(set({ issued_at: "2026-13-01T09:30:00Z" }), ["bad:issued_at"]);
  assert.deepEqual(set({ issued_at: "2026-11-01T25:30:00Z" }), ["bad:issued_at"]);
  assert.deepEqual(set({ nonce: b64u.encode(new Uint8Array(15)) }), ["bad:nonce"]);
  assert.deepEqual(set({ nonce: "not base64url!!" }), ["bad:nonce"]);
  assert.deepEqual(set({ nonce: 7 }), ["bad:nonce"]);
  assert.deepEqual(set({ point_of_contact: { name: "", phone: "1" } }), ["bad:point_of_contact.name"]);
  assert.deepEqual(set({ point_of_contact: { name: "A" } }), ["missing:point_of_contact.phone"]);
  assert.deepEqual(set({ point_of_contact: "Pat" }), ["bad:point_of_contact"]);
});

test("several violations are all reported with distinct strings", () => {
  const e = errorsOf({ ...hoursAtt(), hours: -3, ein: "x", extra: 1 });
  assert.deepEqual(e.sort(), ["bad:ein", "bad:hours", "unknown_field:extra"]);
});

// --- issueAttestation / signature ---

test("issued attestation has v first-added, validates, and its signature verifies over canonicalize(attestation)", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const issued = await issueAttestation({ privateJwk, claim: hoursClaim() });
  assert.equal(issued.attestation.v, "attest.v1");
  assert.deepEqual(issued.attestation, hoursAtt());
  assert.equal(validateAttestationShape(issued.attestation).ok, true);
  const bytes = new TextEncoder().encode(canonicalize(issued.attestation));
  assert.equal(await verifyDetached(publicJwk, bytes, issued.sig), true);
  assert.equal(await verifyAttestationSignature(publicJwk, issued), true);
  // Survives a JSON round trip.
  assert.equal(await verifyAttestationSignature(publicJwk, JSON.parse(JSON.stringify(issued))), true);
});

test("exemption claims can be issued too", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const issued = await issueAttestation({ privateJwk, claim: exemptionClaim() });
  assert.equal(await verifyAttestationSignature(publicJwk, issued), true);
});

test("issueAttestation throws TypeError listing shape errors for an invalid claim", async () => {
  const { privateJwk } = await generateKeyPair();
  await assert.rejects(
    issueAttestation({ privateJwk, claim: { ...hoursClaim(), hours: -1, ssn: "1" } }),
    (/** @type {Error} */ err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /bad:hours/);
      assert.match(err.message, /forbidden_field:ssn/);
      return true;
    },
  );
  await assert.rejects(issueAttestation({ privateJwk, claim: { ...hoursClaim(), v: "attest.v9" } }), TypeError);
});

test("verifyAttestationSignature is false for tampering, wrong key, and malformed key or sig, and never throws", async () => {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const other = await generateKeyPair();
  const issued = await issueAttestation({ privateJwk, claim: hoursClaim() });
  assert.equal(await verifyAttestationSignature(publicJwk, { ...issued, attestation: { ...issued.attestation, hours: 43 } }), false);
  assert.equal(await verifyAttestationSignature(other.publicJwk, issued), false);
  assert.equal(await verifyAttestationSignature(publicJwk, { ...issued, sig: "AAAA" }), false);
  assert.equal(await verifyAttestationSignature(publicJwk, { ...issued, sig: "!!!" }), false);
  assert.equal(await verifyAttestationSignature(/** @type {any} */ ({ kty: "RSA" }), issued), false);
  assert.equal(await verifyAttestationSignature(/** @type {any} */ (null), issued), false);
  assert.equal(await verifyAttestationSignature(publicJwk, /** @type {any} */ (null)), false);
  assert.equal(await verifyAttestationSignature(publicJwk, /** @type {any} */ ({ attestation: () => 1, sig: "x" })), false);
});

// --- attestationLeaf ---

test("attestationLeaf is UTF-8 bytes of canonicalize({attestation, sig}), key-order independent", async () => {
  const { privateJwk } = await generateKeyPair();
  const { attestation, sig } = await issueAttestation({ privateJwk, claim: hoursClaim() });
  const leaf = attestationLeaf(attestation, sig);
  assert.ok(leaf instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(leaf), canonicalize({ attestation, sig }));
  const reordered = Object.fromEntries(Object.entries(attestation).reverse());
  assert.deepEqual(attestationLeaf(/** @type {any} */ (reordered), sig), leaf);
  assert.notDeepEqual(attestationLeaf(attestation, "different"), leaf);
});

test("memberSalt is 16 bytes made from the secret, the issuer's identity and the month, the same every time", async () => {
  const at = ["a".repeat(64), "https://pantry.example", "northgate_pantry", "2026-10-01"];
  const salt = await memberSalt(...at);
  // Pinned: statements already issued were committed with this derivation.
  const expected = createHash("sha256").update(`ohl-salt|${at.join("|")}`).digest().subarray(0, 16).toString("base64url");
  assert.equal(salt, expected);
  assert.equal(await memberSalt(...at), salt);
  for (let i = 0; i < at.length; i++) {
    const other = [...at];
    other[i] = `${other[i]}x`;
    assert.notEqual(await memberSalt(...other), salt, `input ${i}`);
  }
});
