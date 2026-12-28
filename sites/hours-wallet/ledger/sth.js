// Signed tree heads: the log operator's Ed25519 signature over a canonical-JSON tree head.
//
// The signature covers `new TextEncoder().encode(canonicalize(head))`. A head must have exactly the
// fields of `TreeHead`; an unknown extra field is rejected (not merely unsigned), so a verifier
// never accepts a head that carries data the shape does not define.
//
// Size binding: the inclusion and consistency verifiers in merkle.js do not authenticate the tree
// size a proof is checked against. Take `size` and `root` for them from a head whose signature
// `verifyTreeHead` accepted, never from an unauthenticated receipt or bundle.
//
// Browser-safe: only TextEncoder and the crypto.js helpers are used.

import { canonicalize } from "./canonical.js";
import { signDetached, verifyDetached } from "./crypto.js";
import { MAX_TREE_SIZE } from "./merkle.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 */

/**
 * The signed statement about a log: its size and root at a time, plus money totals per period.
 *
 * @typedef {object} TreeHead
 * @property {string} log_id - Which log this head describes.
 * @property {number} size - Number of leaves in the tree, 0 to 2^31 - 1 (the verifiers' limit).
 * @property {string} root - Merkle root, 64 lowercase hex characters.
 * @property {string} ts - ISO-8601 UTC timestamp, such as "2026-11-19T12:00:00.000Z".
 * @property {Record<string, number>} totals_by_period - Amounts recorded per period key.
 * @property {Record<string, number>} capacity_by_period - Capacity per period key.
 */

/**
 * A tree head with its detached signature.
 *
 * @typedef {object} SignedTreeHead
 * @property {TreeHead} head - The tree head.
 * @property {string} sig - Ed25519 signature over the canonical JSON of `head`, unpadded base64url.
 */

const HEAD_KEYS = ["capacity_by_period", "log_id", "root", "size", "totals_by_period", "ts"];
const ROOT_HEX = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, unknown>} True for a plain, non-array object.
 */
function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, number>} True for a plain object whose values are all finite numbers.
 */
function isNumberMap(value) {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "number" && Number.isFinite(v));
}

/**
 * Check the exact shape of a tree head.
 *
 * @param {unknown} head - The value to test.
 * @returns {head is TreeHead} True when it has exactly the TreeHead fields, each well formed.
 */
function isTreeHead(head) {
  if (!isRecord(head)) {
    return false;
  }
  const keys = Object.keys(head).sort();
  if (keys.length !== HEAD_KEYS.length || keys.some((k, i) => k !== HEAD_KEYS[i])) {
    return false;
  }
  return (
    typeof head.log_id === "string" &&
    typeof head.size === "number" &&
    Number.isInteger(head.size) &&
    head.size >= 0 &&
    head.size <= MAX_TREE_SIZE &&
    typeof head.root === "string" &&
    ROOT_HEX.test(head.root) &&
    typeof head.ts === "string" &&
    ISO_UTC.test(head.ts) &&
    !Number.isNaN(Date.parse(head.ts)) &&
    isNumberMap(head.totals_by_period) &&
    isNumberMap(head.capacity_by_period)
  );
}

/**
 * Sign a tree head.
 *
 * @param {Ed25519Jwk} privateJwk - The log's Ed25519 private key. Throws TypeError if it is not one.
 * @param {TreeHead} head - The head to sign. Throws TypeError if it is malformed or has extra fields.
 * @returns {Promise<SignedTreeHead>} The head and its signature.
 */
export async function signTreeHead(privateJwk, head) {
  if (!isTreeHead(head)) {
    throw new TypeError("signTreeHead: malformed tree head");
  }
  const sig = await signDetached(privateJwk, new TextEncoder().encode(canonicalize(head)));
  return { head, sig };
}

/**
 * Verify a signed tree head.
 *
 * @param {Ed25519Jwk} publicJwk - The log's Ed25519 public key.
 * @param {SignedTreeHead} sth - The signed head to check.
 * @returns {Promise<boolean>} True only for a well-formed head with a valid signature. False for a malformed STH or key; never throws.
 */
export async function verifyTreeHead(publicJwk, sth) {
  try {
    if (!isRecord(sth) || typeof sth.sig !== "string" || !isTreeHead(sth.head)) {
      return false;
    }
    return await verifyDetached(publicJwk, new TextEncoder().encode(canonicalize(sth.head)), sth.sig);
  } catch {
    return false;
  }
}
