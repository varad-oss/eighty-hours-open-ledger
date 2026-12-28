// Issuer binding: proof that an issuer's web origin belongs to a registered exempt organization.
//
// A wallet will only trust an issuer's attestations when the binding `origin <-> EIN` holds:
//   (a) the EIN is active in a pinned snapshot of the exempt-organization registry (the BMF), and
//   (b) at least two independent, pinned signers have signed a `binding` voucher for exactly that
//       origin and EIN, and each voucher is inside its validity window.
// A separate `capacity` voucher states how many volunteer-hours per month the issuer can really
// host; the verifier uses it to bound what an issuer may attest.
//
// Trust comes only from the `pinned` signer table the caller supplies. A voucher signed by any
// other key, however valid its signature, is ignored, so domains an attacker controls and has
// them vouch for each other cannot satisfy the binding.
//
// A voucher is `{voucher, sig}`; `sig` is Ed25519 over the UTF-8 bytes of `canonicalize(voucher)`,
// as unpadded base64url. Browser-safe: only TextEncoder, URL and the crypto.js and canonical.js
// helpers are used.

import { canonicalize } from "./canonical.js";
import { signDetached, verifyDetached } from "./crypto.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 */

/**
 * A signer's statement about an issuer.
 *
 * @typedef {object} Voucher
 * @property {"voucher.v1"} v - Format version.
 * @property {"binding" | "capacity"} kind - "binding" vouches `issuer_origin <-> ein`; "capacity" states monthly capacity.
 * @property {string} signer - The signer's id, a key of the pinned table (such as "tri-river-food").
 * @property {string} issuer_origin - The issuer's web origin.
 * @property {string} [issuer_network] - Optional name of the issuer's network. When present the voucher binds only the issuer whose attestations carry this `issuer_network` at `issuer_origin`; when absent it binds every issuer on the origin. Two issuers sharing one origin need it to be told apart.
 * @property {string} ein - The issuer's EIN, `NN-NNNNNNN`.
 * @property {Record<string, number>} [capacity_by_period] - Required for kind "capacity", forbidden for "binding": `YYYY-MM` to a non-negative integer.
 * @property {string} [umbrella_origin] - Optional origin of the umbrella network; only for kind "capacity".
 * @property {string} issued_at - ISO-8601 UTC timestamp ending in Z; the voucher counts from this instant.
 * @property {string} expires_at - ISO-8601 UTC timestamp ending in Z, after `issued_at`; the voucher stops counting at this instant.
 */

/**
 * A voucher with its detached signature.
 *
 * @typedef {object} SignedVoucher
 * @property {Voucher} voucher - The signed statement.
 * @property {string} sig - Ed25519 signature over `canonicalize(voucher)`, unpadded base64url.
 */

/**
 * Why a submitted voucher was set aside.
 *
 * @typedef {"unpinned_signer" | "bad_signature" | "wrong_issuer" | "wrong_network" | "wrong_ein" | "expired" | "not_yet_valid" | "bad_shape"} IgnoredWhy
 */

/**
 * The outcome of a binding check.
 *
 * @typedef {object} BindingResult
 * @property {boolean} ok - True when `reasons` is empty.
 * @property {string[]} reasons - Each failed condition: "ein_not_in_registry" and/or "needs_2_vouchers".
 * @property {Record<string, number> | null} vouchedCapacity - Merged capacity of the counted capacity vouchers (minimum per period), or null when none counted. Read it only when `ok` is true.
 * @property {{ index: number, why: IgnoredWhy }[]} ignored - Each voucher that did not count, by position in the input.
 */

/**
 * The outcome of a shape check.
 *
 * @typedef {object} ShapeResult
 * @property {boolean} ok - True when `errors` is empty.
 * @property {string[]} errors - One stable string per violated rule, such as "missing:signer".
 */

const VERSION = "voucher.v1";
const KINDS = new Set(["binding", "capacity"]);
const KNOWN_FIELDS = new Set(["v", "kind", "signer", "issuer_origin", "issuer_network", "ein", "capacity_by_period", "umbrella_origin", "issued_at", "expires_at"]);
const REQUIRED_FIELDS = ["v", "kind", "signer", "issuer_origin", "ein", "issued_at", "expires_at"];
const MIN_ISSUERS = 2;
const EIN = /^\d{2}-\d{7}$/;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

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
 * Own-property lookup that cannot be fooled by names such as "constructor" or "__proto__".
 *
 * @template T
 * @param {Record<string, T> | null | undefined} table - The table to read.
 * @param {string} key - The key to find.
 * @returns {T | undefined} The own value, or undefined.
 */
function own(table, key) {
  return isRecord(table) && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Parse an ISO-8601 UTC timestamp ending in Z with real date and time parts.
 *
 * @param {unknown} value - The value to parse.
 * @returns {number | null} Milliseconds since the epoch, or null when not a valid timestamp.
 */
function parseInstant(value) {
  const m = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (!m) {
    return null;
  }
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  const ms = Date.parse(/** @type {string} */ (value));
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Test whether a value is a valid origin: https, or http on localhost or 127.0.0.1 with an explicit
 * port, with no path, query, fragment or credentials.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for an acceptable origin.
 */
function isOrigin(value) {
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
 * Check the capacity table and push its errors.
 *
 * @param {unknown} table - The `capacity_by_period` value.
 * @param {string[]} errors - Receives the error strings.
 * @returns {void}
 */
function checkCapacity(table, errors) {
  if (!isRecord(table)) {
    errors.push("bad:capacity_by_period");
    return;
  }
  for (const [period, value] of Object.entries(table)) {
    if (!PERIOD.test(period)) {
      errors.push(`bad:capacity_by_period.${period}`);
    } else if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      errors.push(`bad:capacity_by_period.${period}`);
    }
  }
}

/**
 * Check a voucher against the `voucher.v1` shape. Unknown fields are rejected.
 *
 * @param {unknown} voucher - The value to check.
 * @returns {ShapeResult} `ok` plus a stable error string for each violated rule.
 */
export function validateVoucherShape(voucher) {
  /** @type {string[]} */
  const errors = [];
  if (!isRecord(voucher)) {
    return { ok: false, errors: ["bad:voucher"] };
  }
  for (const key of Object.keys(voucher)) {
    if (!KNOWN_FIELDS.has(key)) {
      errors.push(`unknown_field:${key}`);
    }
  }
  for (const key of REQUIRED_FIELDS) {
    if (voucher[key] === undefined) {
      errors.push(`missing:${key}`);
    }
  }
  if (voucher.v !== undefined && voucher.v !== VERSION) {
    errors.push("bad:v");
  }
  const kind = voucher.kind;
  if (kind !== undefined && (typeof kind !== "string" || !KINDS.has(kind))) {
    errors.push("bad:kind");
  }
  if (voucher.signer !== undefined && (typeof voucher.signer !== "string" || voucher.signer.trim() === "")) {
    errors.push("bad:signer");
  }
  if (voucher.issuer_origin !== undefined && !isOrigin(voucher.issuer_origin)) {
    errors.push("bad:issuer_origin");
  }
  if (voucher.issuer_network !== undefined && !(typeof voucher.issuer_network === "string" && voucher.issuer_network.trim().length > 0)) {
    errors.push("bad:issuer_network");
  }
  if (voucher.ein !== undefined && !(typeof voucher.ein === "string" && EIN.test(voucher.ein))) {
    errors.push("bad:ein");
  }
  const issued = voucher.issued_at === undefined ? undefined : parseInstant(voucher.issued_at);
  const expires = voucher.expires_at === undefined ? undefined : parseInstant(voucher.expires_at);
  if (issued === null) {
    errors.push("bad:issued_at");
  }
  if (expires === null) {
    errors.push("bad:expires_at");
  }
  if (typeof issued === "number" && typeof expires === "number" && expires <= issued) {
    errors.push("bad:expires_at_not_after_issued_at");
  }
  if (kind === "binding" && voucher.capacity_by_period !== undefined) {
    errors.push("forbidden:capacity_by_period");
  }
  if (kind === "binding" && voucher.umbrella_origin !== undefined) {
    errors.push("forbidden:umbrella_origin");
  }
  if (kind === "capacity") {
    if (voucher.capacity_by_period === undefined) {
      errors.push("missing:capacity_by_period");
    } else {
      checkCapacity(voucher.capacity_by_period, errors);
    }
    if (voucher.umbrella_origin !== undefined && !isOrigin(voucher.umbrella_origin)) {
      errors.push("bad:umbrella_origin");
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Sign a voucher.
 *
 * @param {Ed25519Jwk} privateJwk - The signer's key. Throws TypeError if it is not an Ed25519 private JWK.
 * @param {Voucher} voucher - The statement to sign. Throws TypeError, listing the errors, when it fails `validateVoucherShape`.
 * @returns {Promise<SignedVoucher>} The voucher and its signature over `canonicalize(voucher)`.
 */
export async function signVoucher(privateJwk, voucher) {
  const shape = validateVoucherShape(voucher);
  if (!shape.ok) {
    throw new TypeError(`signVoucher: invalid voucher: ${shape.errors.join(", ")}`);
  }
  const sig = await signDetached(privateJwk, new TextEncoder().encode(canonicalize(voucher)));
  return { voucher, sig };
}

/**
 * Check a signature, treating any failure (including a malformed pinned key, which makes
 * `verifyDetached` throw) as an invalid signature.
 *
 * @param {unknown} publicJwk - The pinned key.
 * @param {Voucher} voucher - The signed statement.
 * @param {string} sig - The signature text.
 * @returns {Promise<boolean>} True only for a valid signature.
 */
async function signatureHolds(publicJwk, voucher, sig) {
  try {
    return await verifyDetached(/** @type {Ed25519Jwk} */ (publicJwk), new TextEncoder().encode(canonicalize(voucher)), sig);
  } catch {
    return false;
  }
}

/**
 * Decide whether one submitted voucher counts for this issuer at this time.
 *
 * @param {unknown} entry - The submitted `{voucher, sig}`.
 * @param {{ issuerOrigin: string, issuerNetwork?: string, ein: string, pinned: Record<string, { publicJwk: Ed25519Jwk }>, nowMs: number }} ctx - What the voucher must match.
 * @returns {Promise<{ voucher: Voucher } | { why: IgnoredWhy }>} The voucher when it counts, otherwise why not.
 */
async function assess(entry, ctx) {
  if (!isRecord(entry) || typeof entry.sig !== "string" || !validateVoucherShape(entry.voucher).ok) {
    return { why: "bad_shape" };
  }
  const voucher = /** @type {Voucher} */ (entry.voucher);
  const signerEntry = own(ctx.pinned, voucher.signer);
  if (!isRecord(signerEntry)) {
    return { why: "unpinned_signer" };
  }
  if (!(await signatureHolds(signerEntry.publicJwk, voucher, entry.sig))) {
    return { why: "bad_signature" };
  }
  if (voucher.issuer_origin !== ctx.issuerOrigin) {
    return { why: "wrong_issuer" };
  }
  if (voucher.issuer_network !== undefined && voucher.issuer_network !== ctx.issuerNetwork) {
    return { why: "wrong_network" };
  }
  if (voucher.ein !== ctx.ein) {
    return { why: "wrong_ein" };
  }
  if (ctx.nowMs < /** @type {number} */ (parseInstant(voucher.issued_at))) {
    return { why: "not_yet_valid" };
  }
  if (ctx.nowMs >= /** @type {number} */ (parseInstant(voucher.expires_at))) {
    return { why: "expired" };
  }
  return { voucher };
}

/**
 * Merge capacity tables period by period, taking the minimum where they disagree.
 *
 * @param {Record<string, number>[]} tables - The tables from the counted capacity vouchers.
 * @returns {Record<string, number> | null} The merged table, or null when there are none.
 */
function mergeCapacity(tables) {
  if (tables.length === 0) {
    return null;
  }
  /** @type {Record<string, number>} */
  const merged = {};
  for (const table of tables) {
    for (const [period, value] of Object.entries(table)) {
      merged[period] = Object.hasOwn(merged, period) ? Math.min(merged[period], value) : value;
    }
  }
  return merged;
}

/**
 * Verify that an issuer's origin is bound to a registered, active EIN by enough independent,
 * pinned signers. A voucher counts only when its signer is pinned, its signature verifies with the
 * pinned key, it names exactly this origin and EIN, and `issued_at <= now < expires_at`. Vouchers
 * that do not count are listed in `ignored` and never cause a throw.
 *
 * @param {object} args - The inputs.
 * @param {string} args.issuerOrigin - The issuer's web origin, as the wallet reached it.
 * @param {string} [args.issuerNetwork] - The `issuer_network` the issuer's attestation names. A voucher that names an `issuer_network` counts only when it equals this; a voucher without one binds the whole origin.
 * @param {string} args.ein - The EIN the issuer's manifest declares.
 * @param {SignedVoucher[]} args.vouchers - The vouchers presented for the issuer. Throws TypeError if not an array.
 * @param {Record<string, { name: string, status: string }>} args.bmf - The pinned registry snapshot; the status must be "active".
 * @param {Record<string, { publicJwk: Ed25519Jwk }>} args.pinned - The trusted signers by id. Nothing else is trusted.
 * @param {Date} args.now - The time to check validity windows against. Throws TypeError if not a valid Date.
 * @returns {Promise<BindingResult>} `ok` only when the EIN is active and two distinct pinned signers counted.
 */
export async function verifyBinding({ issuerOrigin, issuerNetwork, ein, vouchers, bmf, pinned, now }) {
  if (!Array.isArray(vouchers)) {
    throw new TypeError("verifyBinding: vouchers must be an array");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("verifyBinding: now must be a valid Date");
  }
  const ctx = { issuerOrigin, issuerNetwork, ein, pinned, nowMs: now.getTime() };
  /** @type {{ index: number, why: IgnoredWhy }[]} */
  const ignored = [];
  // Distinct pinned KEYS, not ids: one key pinned under two ids must not stand in for two signers.
  /** @type {Set<string>} */
  const bindingKeys = new Set();
  /** @type {Record<string, number>[]} */
  const capacities = [];
  for (let index = 0; index < vouchers.length; index++) {
    const result = await assess(vouchers[index], ctx);
    if ("why" in result) {
      ignored.push({ index, why: result.why });
    } else if (result.voucher.kind === "binding") {
      bindingKeys.add(String(/** @type {any} */ (own(pinned, result.voucher.signer))?.publicJwk?.x));
    } else {
      capacities.push(/** @type {Record<string, number>} */ (result.voucher.capacity_by_period));
    }
  }
  /** @type {string[]} */
  const reasons = [];
  const org = own(bmf, ein);
  if (!isRecord(org) || org.status !== "active") {
    reasons.push("ein_not_in_registry");
  }
  if (bindingKeys.size < MIN_ISSUERS) {
    reasons.push("needs_2_vouchers");
  }
  return { ok: reasons.length === 0, reasons, vouchedCapacity: mergeCapacity(capacities), ignored };
}
