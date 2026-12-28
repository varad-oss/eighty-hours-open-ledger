// The log an issuer publishes, and the only one a verifier believes: one public entry per leaf, in leaf
// order, under a signed tree head. An entry says the leaf's hash, the month it counts in, its hours and,
// for a replacement statement, the leaf it replaces. Nothing in it names or commits to a person.
//
// A statement proves it is in this log, so a statement signed into a private log is refused, and the
// month's hours are added up here from the entries, so a signed total that understates them is caught.
// What this cannot catch: an issuer that shows different logs to different people, or removes entries
// later (no monitor keeps earlier heads), and hours that are false but within vouched capacity.
//
// Browser-safe: only the lower-level ledger modules are used.

import { canonicalize } from "./canonical.js";
import { signDetached, verifyDetached } from "./crypto.js";
import { MerkleLog } from "./merkle.js";
import { verifyTreeHead } from "./sth.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 * @typedef {import("./sth.js").SignedTreeHead} SignedTreeHead
 */

/**
 * The public record of one leaf.
 *
 * @typedef {object} LogEntry
 * @property {string} leaf_hash - The leaf's Merkle hash, 64 lowercase hex characters.
 * @property {string} month - `YYYY-MM` the statement counts in.
 * @property {number} hours - Its hours; 0 for an exemption.
 * @property {number | null} supersedes - The index of the earlier entry this one replaces, or null.
 */

/**
 * The published document.
 *
 * @typedef {object} PublishedLogDocument
 * @property {"attest-entries.v1"} v - Format version.
 * @property {SignedTreeHead} sth - The signed head over every entry.
 * @property {LogEntry[]} entries - One per leaf, in leaf order.
 * @property {string} sig - The issuer's signature over `canonicalize({v, sth, entries})`.
 */

/**
 * A published document that has been checked.
 *
 * @typedef {object} PublishedLog
 * @property {SignedTreeHead["head"]} head - The signed head.
 * @property {LogEntry[]} entries - The entries.
 * @property {MerkleLog} tree - The tree built from the entries' leaf hashes; its root is the head's.
 * @property {Set<number>} superseded - The indexes of entries that a later entry replaces.
 */

export const ENTRIES_VERSION = "attest-entries.v1";
/** Where an issuer publishes the document, under its base path. */
export const ENTRIES_PATH = "/.well-known/attest-entries.json";
/** The most entries a verifier reads. A larger log is refused: P0 has no paging. */
export const MAX_LOG_ENTRIES = 20_000;
/** The most bytes of the document a verifier downloads. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

const ENTRY_FIELDS = "hours,leaf_hash,month,supersedes";
const HEX64 = /^[0-9a-f]{64}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is number} True for a non-negative safe integer. */
function isCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {Record<string, any>} doc - `{v, sth, entries}`.
 * @returns {Uint8Array} The bytes the issuer signs.
 */
function signedBytes({ v, sth, entries }) {
  return new TextEncoder().encode(canonicalize({ v, sth, entries }));
}

/**
 * Sign the published document.
 *
 * @param {Ed25519Jwk} privateJwk - The issuer's private key.
 * @param {{ sth: SignedTreeHead, entries: LogEntry[] }} content - The signed head over the entries, and the entries.
 * @returns {Promise<PublishedLogDocument>} The document.
 */
export async function signPublishedLog(privateJwk, { sth, entries }) {
  const doc = { v: /** @type {"attest-entries.v1"} */ (ENTRIES_VERSION), sth, entries };
  return { ...doc, sig: await signDetached(privateJwk, signedBytes(doc)) };
}

/**
 * The indexes that entries within the first `size` replace.
 *
 * @param {LogEntry[]} entries - The entries.
 * @param {number} size - How many to read.
 * @returns {Set<number>} The replaced indexes.
 */
function replacedIn(entries, size) {
  const replaced = new Set();
  for (let i = 0; i < size; i++) {
    const target = entries[i].supersedes;
    if (target !== null) {
      replaced.add(target);
    }
  }
  return replaced;
}

/**
 * Add up the hours of each month in the log as it stood at `size` entries, leaving out every entry that
 * an entry within that size replaces.
 *
 * @param {LogEntry[]} entries - Checked entries.
 * @param {number} [size] - How many entries to read. Default all.
 * @returns {Record<string, number>} Hours per `YYYY-MM`.
 */
export function monthTotals(entries, size = entries.length) {
  const count = Math.min(size, entries.length);
  const replaced = replacedIn(entries, count);
  /** @type {Record<string, number>} */
  const totals = {};
  for (let i = 0; i < count; i++) {
    if (!replaced.has(i)) {
      totals[entries[i].month] = (totals[entries[i].month] ?? 0) + entries[i].hours;
    }
  }
  return totals;
}

/**
 * Check one entry against the ones before it.
 *
 * @param {unknown} entry - The entry.
 * @param {number} index - Its position.
 * @param {LogEntry[]} earlier - The entries already checked.
 * @param {Set<number>} replaced - Indexes already replaced.
 * @returns {boolean} True when the entry has exactly the four fields and replaces, if anything, an earlier entry of the same month that nothing else replaced.
 */
function isEntry(entry, index, earlier, replaced) {
  if (!isRecord(entry) || Object.keys(entry).sort().join() !== ENTRY_FIELDS) {
    return false;
  }
  const { leaf_hash, month, hours, supersedes } = entry;
  if (typeof leaf_hash !== "string" || !HEX64.test(leaf_hash) || typeof month !== "string" || !MONTH.test(month) || !isCount(hours)) {
    return false;
  }
  return supersedes === null || (isCount(supersedes) && supersedes < index && earlier[supersedes].month === month && !replaced.has(supersedes));
}

/**
 * Check a published document: its shape, the issuer's signatures on the head and on the whole, and that
 * the entries are exactly the leaves the head commits to. Never throws.
 *
 * @param {Ed25519Jwk} publicJwk - The issuer's key.
 * @param {unknown} doc - The document.
 * @returns {Promise<PublishedLog | null>} The checked log, or null when anything is wrong.
 */
export async function readPublishedLog(publicJwk, doc) {
  try {
    if (!isRecord(doc) || doc.v !== ENTRIES_VERSION || Object.keys(doc).sort().join() !== "entries,sig,sth,v") {
      return null;
    }
    const { sth, entries, sig } = doc;
    if (!(await verifyTreeHead(publicJwk, sth)) || !Array.isArray(entries) || entries.length > MAX_LOG_ENTRIES || entries.length !== sth.head.size) {
      return null;
    }
    if (!(await verifyDetached(publicJwk, signedBytes(doc), sig))) {
      return null;
    }
    /** @type {LogEntry[]} */
    const checked = [];
    /** @type {Set<number>} */
    const superseded = new Set();
    for (let i = 0; i < entries.length; i++) {
      if (!isEntry(entries[i], i, checked, superseded)) {
        return null;
      }
      checked.push(entries[i]);
      if (entries[i].supersedes !== null) {
        superseded.add(entries[i].supersedes);
      }
    }
    const tree = new MerkleLog(checked.map((e) => e.leaf_hash));
    return (await tree.root()) === sth.head.root ? { head: sth.head, entries: checked, tree, superseded } : null;
  } catch {
    return null;
  }
}
