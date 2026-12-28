// Attestations: an issuer's signed claim that a person did volunteer hours or holds an exemption.
//
// The subject is never named in an attestation. It carries only `subject_commitment`, a salted
// SHA-256 of the person's case reference, so the issuer and the person can prove the link later
// without the ledger learning who it is. An attestation has exactly the fields of `Attestation`:
// unknown fields are rejected, and any field whose key looks like an SSN or social-security number
// is rejected at any depth (a design anti-goal: no SSN anywhere in the ledger).
//
// The signature is Ed25519 over the UTF-8 bytes of `canonicalize(attestation)`. A Merkle log
// appends `attestationLeaf(attestation, sig)`, which commits to both.
//
// Browser-safe: only TextEncoder, URL and the crypto.js and canonical.js helpers are used.

import { canonicalize } from "./canonical.js";
import { b64u, sha256Bytes, sha256Hex, signDetached, verifyDetached } from "./crypto.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 */

/**
 * The people to contact about a claim.
 *
 * @typedef {object} PointOfContact
 * @property {string} name - Who to ask.
 * @property {string} phone - How to reach them.
 */

/**
 * An inclusive UTC date range.
 *
 * @typedef {object} Period
 * @property {string} start - First day, `YYYY-MM-DD`.
 * @property {string} end - Last day, `YYYY-MM-DD`; not before `start`, at most 31 days in all.
 */

/**
 * The fields every attestation has, whatever its kind.
 *
 * @typedef {object} AttestationBase
 * @property {"attest.v1"} v - Format version.
 * @property {string} issuer_origin - Issuer's web origin: https, or http on localhost or 127.0.0.1 with a port.
 * @property {string} issuer_network - Name of the network the issuer belongs to.
 * @property {string} ein - Issuer's EIN, `NN-NNNNNNN`.
 * @property {string} subject_commitment - Salted hash of the case reference, 64 lowercase hex characters.
 * @property {string} activity_type - What was done; "exemption" for kind "exemption".
 * @property {Period} period - The days the claim covers.
 * @property {PointOfContact} point_of_contact - Who vouches for it.
 * @property {string} issued_at - ISO-8601 UTC timestamp ending in Z.
 * @property {string} nonce - Unique per attestation: base64url of at least 16 bytes.
 * @property {number} [supersedes] - Present only on a replacement: the leaf index of the statement this one replaces in the issuer's log.
 */

/**
 * A claim of hours worked in the period.
 *
 * @typedef {AttestationBase & { kind: "hours", hours: number }} HoursAttestation
 */

/**
 * A claim that the person is exempt from the hours requirement.
 *
 * @typedef {AttestationBase & { kind: "exemption", exemption_category: string, valid_until: string }} ExemptionAttestation
 */

/**
 * @typedef {HoursAttestation | ExemptionAttestation} Attestation
 */

/**
 * An attestation with its detached signature.
 *
 * @typedef {object} SignedAttestation
 * @property {Attestation} attestation - The signed statement.
 * @property {string} sig - Ed25519 signature over `canonicalize(attestation)`, unpadded base64url.
 */

/**
 * The outcome of a shape check.
 *
 * @typedef {object} ShapeResult
 * @property {boolean} ok - True when `errors` is empty.
 * @property {string[]} errors - One stable string per violated rule, such as "missing:nonce".
 */

const VERSION = "attest.v1";
const MIN_SALT_BYTES = 16;
const MIN_NONCE_BYTES = 16;
const MAX_HOURS = 744; // 31 days x 24 hours
const MAX_PERIOD_DAYS = 31;
const MS_PER_DAY = 86_400_000;

const KNOWN_FIELDS = new Set([
  "v",
  "issuer_origin",
  "issuer_network",
  "ein",
  "subject_commitment",
  "kind",
  "activity_type",
  "period",
  "hours",
  "exemption_category",
  "valid_until",
  "point_of_contact",
  "issued_at",
  "nonce",
  "supersedes",
]);
const PERIOD_FIELDS = new Set(["start", "end"]);
const CONTACT_FIELDS = new Set(["name", "phone"]);
const FORBIDDEN_KEY = /ssn|social/i;
const EIN = /^\d{2}-\d{7}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/**
 * Commit to a person's case reference without revealing it: SHA-256 over the UTF-8 bytes of the
 * case reference followed by the raw salt bytes.
 *
 * @param {string} caseRef - The case reference. Must be a non-empty string, else TypeError.
 * @param {string} saltB64u - The salt as unpadded base64url. Must decode to at least 16 bytes, else TypeError.
 * @returns {Promise<string>} The commitment as 64 lowercase hex characters.
 */
export async function subjectCommitment(caseRef, saltB64u) {
  if (typeof caseRef !== "string" || caseRef.length === 0) {
    throw new TypeError("subjectCommitment: caseRef must be a non-empty string");
  }
  const salt = b64u.decode(saltB64u);
  if (salt.length < MIN_SALT_BYTES) {
    throw new TypeError(`subjectCommitment: salt must be at least ${MIN_SALT_BYTES} bytes`);
  }
  const ref = new TextEncoder().encode(caseRef);
  const input = new Uint8Array(ref.length + salt.length);
  input.set(ref, 0);
  input.set(salt, ref.length);
  return sha256Hex(input);
}

/**
 * The commitment salt a member's wallet uses for one issuer and month, made from a secret of the member's, so a
 * retry sends the same commitment and each issuer and month gets a different one. The demo's published identity
 * uses it too, so that the values an issuer registers for it are the ones the wallet sends.
 *
 * @param {string} secret - The member's secret.
 * @param {string} origin - The issuer's origin.
 * @param {string} network - The issuer's network.
 * @param {string} periodStart - The period's first day.
 * @returns {Promise<string>} 16 bytes, unpadded base64url.
 */
export async function memberSalt(secret, origin, network, periodStart) {
  return b64u.encode((await sha256Bytes(`ohl-salt|${secret}|${origin}|${network}|${periodStart}`)).slice(0, 16));
}

/**
 * Test whether a value is a non-empty string once trimmed.
 *
 * @param {unknown} value - The value to test.
 * @returns {value is string} True for a string with a non-whitespace character.
 */
function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Test whether a value is a plain (non-array) object.
 *
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, unknown>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a `YYYY-MM-DD` string that is a real calendar date.
 *
 * @param {unknown} value - The value to parse.
 * @returns {number | null} Milliseconds since the epoch at 00:00 UTC, or null when not a valid date.
 */
function parseDate(value) {
  const m = typeof value === "string" ? ISO_DATE.exec(value) : null;
  if (!m) {
    return null;
  }
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? ms : null;
}

/**
 * Test whether a value is an ISO-8601 UTC timestamp ending in Z with real date and time parts.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for a valid timestamp.
 */
function isInstant(value) {
  const m = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  return m !== null && parseDate(`${m[1]}-${m[2]}-${m[3]}`) !== null && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59;
}

/**
 * Test whether a value is a valid issuer origin: an https origin, or an http origin on localhost or
 * 127.0.0.1 with an explicit port, with no path, query, fragment or credentials.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for an acceptable origin.
 */
function isIssuerOrigin(value) {
  if (typeof value !== "string") {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // `origin` drops any path, query, fragment and credentials, so equality proves there were none.
  if (url.origin !== value) {
    return false;
  }
  if (url.protocol === "https:") {
    return true;
  }
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1") && url.port !== "";
}

/**
 * Test whether a value is base64url text decoding to at least the minimum nonce length.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for an acceptable nonce.
 */
function isNonce(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    return b64u.decode(value).length >= MIN_NONCE_BYTES;
  } catch {
    return false;
  }
}

/**
 * Collect the names of keys matching the forbidden pattern, at any depth.
 *
 * @param {unknown} value - The value to walk.
 * @param {Set<string>} found - Receives each forbidden key name.
 * @param {Set<object>} seen - Containers already walked, so a cycle cannot loop.
 * @returns {void}
 */
function findForbidden(value, found, seen) {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      findForbidden(item, found, seen);
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      found.add(key);
    }
    findForbidden(child, found, seen);
  }
}

/**
 * Check the period object and push its errors.
 *
 * @param {Record<string, unknown>} a - The attestation being checked.
 * @param {string[]} errors - Receives the error strings.
 * @returns {void}
 */
function checkPeriod(a, errors) {
  if (!("period" in a)) {
    errors.push("missing:period");
    return;
  }
  const p = a.period;
  if (!isRecord(p)) {
    errors.push("bad:period");
    return;
  }
  for (const key of Object.keys(p)) {
    if (!PERIOD_FIELDS.has(key) && !FORBIDDEN_KEY.test(key)) {
      errors.push(`unknown_field:period.${key}`);
    }
  }
  const dates = /** @type {Record<string, number | null>} */ ({});
  for (const key of PERIOD_FIELDS) {
    if (!(key in p)) {
      errors.push(`missing:period.${key}`);
    } else if ((dates[key] = parseDate(p[key])) === null) {
      errors.push(`bad:period.${key}`);
    }
  }
  const { start, end } = dates;
  if (typeof start === "number" && typeof end === "number") {
    if (end < start) {
      errors.push("bad:period.end_before_start");
    } else if ((end - start) / MS_PER_DAY + 1 > MAX_PERIOD_DAYS) {
      // The period is inclusive, so Oct 1 to Oct 31 is 31 days.
      errors.push("bad:period.span");
    }
  }
}

/**
 * Check the point-of-contact object and push its errors.
 *
 * @param {Record<string, unknown>} a - The attestation being checked.
 * @param {string[]} errors - Receives the error strings.
 * @returns {void}
 */
function checkContact(a, errors) {
  if (!("point_of_contact" in a)) {
    errors.push("missing:point_of_contact");
    return;
  }
  const c = a.point_of_contact;
  if (!isRecord(c)) {
    errors.push("bad:point_of_contact");
    return;
  }
  for (const key of Object.keys(c)) {
    if (!CONTACT_FIELDS.has(key) && !FORBIDDEN_KEY.test(key)) {
      errors.push(`unknown_field:point_of_contact.${key}`);
    }
  }
  for (const key of CONTACT_FIELDS) {
    if (!(key in c)) {
      errors.push(`missing:point_of_contact.${key}`);
    } else if (!isText(c[key])) {
      errors.push(`bad:point_of_contact.${key}`);
    }
  }
}

/**
 * Check the fields that depend on `kind` and push their errors.
 *
 * @param {Record<string, unknown>} a - The attestation being checked.
 * @param {string[]} errors - Receives the error strings.
 * @returns {void}
 */
function checkKind(a, errors) {
  if (!("kind" in a)) {
    errors.push("missing:kind");
    return;
  }
  if (a.kind === "hours") {
    if (!("hours" in a)) {
      errors.push("missing:hours");
    } else if (typeof a.hours !== "number" || !Number.isInteger(a.hours) || a.hours < 0 || a.hours > MAX_HOURS) {
      errors.push("bad:hours");
    }
    for (const key of ["exemption_category", "valid_until"]) {
      if (key in a) {
        errors.push(`unexpected:${key}`);
      }
    }
  } else if (a.kind === "exemption") {
    if ("hours" in a) {
      errors.push("unexpected:hours");
    }
    if (!("exemption_category" in a)) {
      errors.push("missing:exemption_category");
    } else if (!isText(a.exemption_category)) {
      errors.push("bad:exemption_category");
    }
    if (!("valid_until" in a)) {
      errors.push("missing:valid_until");
    } else if (parseDate(a.valid_until) === null) {
      errors.push("bad:valid_until");
    }
    if ("activity_type" in a && a.activity_type !== "exemption") {
      // A bad type that is not even text is reported by the generic activity_type check.
      if (isText(a.activity_type)) {
        errors.push("bad:activity_type");
      }
    }
  } else {
    errors.push("bad:kind");
  }
}

/**
 * Check that a value has the exact shape of an attestation. Every violated rule adds its own
 * stable error string: `missing:<field>`, `bad:<field>`, `unknown_field:<field>`,
 * `forbidden_field:<key>` and `unexpected:<field>` (a field that does not belong to this kind).
 * Nested fields are written with a dotted path, such as `bad:period.end_before_start`. A forbidden
 * key is reported only as forbidden, never also as unknown.
 *
 * @param {unknown} a - The candidate attestation.
 * @returns {ShapeResult} `ok` is true exactly when `errors` is empty.
 */
export function validateAttestationShape(a) {
  if (!isRecord(a)) {
    return { ok: false, errors: ["bad:attestation"] };
  }
  /** @type {string[]} */
  const errors = [];

  const forbidden = new Set();
  findForbidden(a, forbidden, new Set());
  for (const key of forbidden) {
    errors.push(`forbidden_field:${key}`);
  }
  for (const key of Object.keys(a)) {
    if (!KNOWN_FIELDS.has(key) && !FORBIDDEN_KEY.test(key)) {
      errors.push(`unknown_field:${key}`);
    }
  }

  /** @type {[string, (value: unknown) => boolean][]} */
  const scalars = [
    ["v", (v) => v === VERSION],
    ["issuer_origin", isIssuerOrigin],
    ["issuer_network", isText],
    ["ein", (v) => typeof v === "string" && EIN.test(v)],
    ["subject_commitment", (v) => typeof v === "string" && HEX64.test(v)],
    ["activity_type", isText],
    ["issued_at", isInstant],
    ["nonce", isNonce],
  ];
  for (const [key, ok] of scalars) {
    if (!(key in a)) {
      errors.push(`missing:${key}`);
    } else if (!ok(a[key])) {
      errors.push(`bad:${key}`);
    }
  }

  const replaced = a.supersedes;
  if ("supersedes" in a && !(typeof replaced === "number" && Number.isSafeInteger(replaced) && replaced >= 0)) {
    errors.push("bad:supersedes");
  }

  checkKind(a, errors);
  checkPeriod(a, errors);
  checkContact(a, errors);
  return { ok: errors.length === 0, errors };
}

/**
 * Build, check and sign an attestation. The function adds `v: "attest.v1"`; the claim supplies
 * every other field. The signature covers the UTF-8 bytes of `canonicalize(attestation)`.
 *
 * @param {{ privateJwk: Ed25519Jwk, claim: Omit<Attestation, "v"> | Record<string, unknown> }} options - The issuer's private key and the claim.
 * @returns {Promise<SignedAttestation>} The attestation and its signature. Throws TypeError, listing the errors, when the shape is invalid.
 */
export async function issueAttestation({ privateJwk, claim }) {
  const candidate = { v: VERSION, ...claim };
  const { ok, errors } = validateAttestationShape(candidate);
  if (!ok) {
    throw new TypeError(`issueAttestation: invalid attestation: ${errors.join(", ")}`);
  }
  const attestation = /** @type {Attestation} */ (candidate);
  const sig = await signDetached(privateJwk, new TextEncoder().encode(canonicalize(attestation)));
  return { attestation, sig };
}

/**
 * Check an attestation's signature against the issuer's public key. This checks the signature only;
 * call `validateAttestationShape` for the shape. It never throws: a malformed key, signature or
 * attestation is just not valid.
 *
 * @param {Ed25519Jwk} publicJwk - The issuer's public key.
 * @param {SignedAttestation} signed - The attestation and its signature.
 * @returns {Promise<boolean>} True only when the signature is valid over `canonicalize(attestation)`.
 */
export async function verifyAttestationSignature(publicJwk, signed) {
  try {
    const payload = new TextEncoder().encode(canonicalize(signed.attestation));
    return await verifyDetached(publicJwk, payload, signed.sig);
  } catch {
    return false;
  }
}

/**
 * The bytes a Merkle log appends for an attestation: the UTF-8 canonical JSON of
 * `{attestation, sig}`, so the leaf commits to both the statement and its signature.
 *
 * @param {Attestation} att - The attestation.
 * @param {string} sig - Its signature.
 * @returns {Uint8Array} The leaf data.
 */
export function attestationLeaf(att, sig) {
  return new TextEncoder().encode(canonicalize({ attestation: att, sig }));
}
