// The desk's memory: what one statement at a time cannot show.
//
// `verifyBundle` judges one statement against the issuer's published log as it is now. A state office that keeps
// nothing between two statements can be shown the same hours twice: a replaced statement was good when it was shown, and
// so is its replacement. This module is the memory that closes that, for whoever accepts statements:
//
// 1. One line of statements counts for one case. A statement and everything it replaces are one line; a line already
//    counted for another case is refused, and for the same case its hours are counted once, not added.
// 2. An issuer's log may only grow. The desk keeps the last head it saw and refuses a log that no longer contains it.
// 3. The desk adds up what it has accepted itself, for each issuer and for each umbrella, and stops at the vouched
//    capacity, whatever the issuer's log says by then.
//
// What it does not do: hours that nobody worked still pass while they fit the vouched capacity; two offices that do not
// share this memory can be shown two different logs; and an exemption has no capacity, so only rules 1 and 2 bound it.
//
// It keeps no name and no case reference: a case is kept as a keyed hash, with a key that stays in the memory.
// Browser-safe: web-standard APIs and ledger modules only.

import { attestationLeaf } from "./attest.js";
import { verifyBinding } from "./binding.js";
import { b64u, sha256Hex } from "./crypto.js";
import { hashLeaf } from "./merkle.js";
import { readPublishedLog } from "./published-log.js";

/**
 * One line of statements the desk has counted.
 *
 * @typedef {object} CountedLine
 * @property {string} subject - The keyed hash of the case it counted for.
 * @property {string} issuer - `origin|network`.
 * @property {string | null} umbrella - The umbrella's origin, or null.
 * @property {string} month - `YYYY-MM`.
 * @property {number} hours - The hours counted; 0 for an exemption.
 */

/**
 * The memory, plain JSON so that the caller can store it.
 *
 * @typedef {object} DeskState
 * @property {"desk.v1"} v - Format version.
 * @property {string} key - The random key for the case hashes, base64url.
 * @property {Record<string, CountedLine>} lines - By issuer and the first statement's leaf hash.
 * @property {Record<string, { log_id: string, size: number, root: string }>} heads - The last log head seen, by issuer.
 */

/**
 * @typedef {{ ok: true, already: number } | { ok: false, reason: "log_unavailable" | "not_in_published_log" | "log_rewritten" | "counted_for_another_case" | "capacity_unavailable" | "desk_capacity_exceeded" | "desk_umbrella_exceeded" }} DeskAnswer
 *   `already` is how many of the statement's hours this case had been credited with before, through this line.
 */

/** @returns {DeskState} An empty memory with a fresh key. */
export function emptyDesk() {
  return { v: "desk.v1", key: b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(32))), lines: {}, heads: {} };
}

/**
 * Judge a statement that has just passed `verifyBundle`, and remember it when it counts. Call it once, at the moment
 * the desk accepts, and never for a statement that failed a check. Calls must not overlap on one state.
 *
 * @param {DeskState} state - The memory. Changed only when the answer is ok, except that a newer log head is kept.
 * @param {object} args - The statement.
 * @param {any} args.bundle - The bundle, with the vouchers the desk's own trust list holds.
 * @param {string} args.caseRef - The case it is accepted for.
 * @param {import("./verify.js").VerifyContext} args.ctx - The context it was verified with.
 * @returns {Promise<DeskAnswer>} Whether it counts.
 */
export async function acceptAtDesk(state, { bundle, caseRef, ctx }) {
  const att = bundle.attestation;
  const issuer = `${att.issuer_origin}|${att.issuer_network}`;
  let published;
  try {
    const { publicJwk } = await ctx.fetchKeys(att.issuer_origin, att.issuer_network);
    published = await readPublishedLog(publicJwk, await ctx.publishedLog(att.issuer_origin, att.issuer_network));
  } catch {
    published = null;
  }
  if (published === null) {
    return { ok: false, reason: "log_unavailable" };
  }
  const index = bundle.log.leaf_index;
  if (published.entries[index]?.leaf_hash !== (await hashLeaf(attestationLeaf(att, bundle.sig)))) {
    return { ok: false, reason: "not_in_published_log" };
  }

  const seen = Object.hasOwn(state.heads, issuer) ? state.heads[issuer] : null;
  if (seen !== null && (seen.log_id !== published.head.log_id || seen.size > published.head.size || (await published.tree.root(seen.size)) !== seen.root)) {
    return { ok: false, reason: "log_rewritten" };
  }
  state.heads[issuer] = { log_id: published.head.log_id, size: published.head.size, root: published.head.root };

  let first = index;
  for (let earlier = published.entries[first].supersedes; earlier !== null; earlier = published.entries[earlier].supersedes) {
    first = earlier;
  }
  const line = `${issuer}|${published.entries[first].leaf_hash}`;
  const subject = await sha256Hex(`${state.key}|${caseRef}`);
  const counted = Object.hasOwn(state.lines, line) ? state.lines[line] : null;
  if (counted !== null && counted.subject !== subject) {
    return { ok: false, reason: "counted_for_another_case" };
  }

  const month = att.period.start.slice(0, 7);
  const hours = att.kind === "hours" ? att.hours : 0;
  /** @type {string | null} */
  let umbrella = null;
  if (att.kind === "hours") {
    /** @type {number | undefined} */
    let vouched;
    /** @type {number | undefined} */
    let shared;
    try {
      const binding = await verifyBinding({ issuerOrigin: att.issuer_origin, issuerNetwork: att.issuer_network, ein: att.ein, vouchers: bundle.vouchers, bmf: ctx.bmf, pinned: ctx.pinned, now: ctx.now });
      vouched = binding.vouchedCapacity?.[month];
      umbrella = (await ctx.umbrellaOf(att.issuer_origin, att.issuer_network))?.origin ?? null;
      shared = umbrella === null ? Infinity : (await ctx.umbrellaTotals(umbrella, month)).vouchedCapacity;
    } catch {
      vouched = undefined;
    }
    if (typeof vouched !== "number" || typeof shared !== "number") {
      return { ok: false, reason: "capacity_unavailable" };
    }
    const others = Object.entries(state.lines).filter(([id, l]) => id !== line && l.month === month);
    const sum = (/** @type {(l: CountedLine) => boolean} */ which) => others.reduce((total, [, l]) => total + (which(l) ? l.hours : 0), hours);
    if (sum((l) => l.issuer === issuer) > vouched) {
      return { ok: false, reason: "desk_capacity_exceeded" };
    }
    if (umbrella !== null && sum((l) => l.umbrella === umbrella) > shared) {
      return { ok: false, reason: "desk_umbrella_exceeded" };
    }
  }
  state.lines[line] = { subject, issuer, umbrella, month, hours };
  return { ok: true, already: counted?.hours ?? 0 };
}

/**
 * What the desk has counted for one case.
 *
 * @param {DeskState} state - The memory.
 * @param {string} caseRef - The case.
 * @param {string} month - `YYYY-MM`.
 * @returns {Promise<{ hours: number, statements: number }>} The hours and how many lines they come from (an exemption is a line of 0 hours).
 */
export async function countedFor(state, caseRef, month) {
  const subject = await sha256Hex(`${state.key}|${caseRef}`);
  const mine = Object.values(state.lines).filter((l) => l.subject === subject && l.month === month);
  return { hours: mine.reduce((sum, l) => sum + l.hours, 0), statements: mine.length };
}

/**
 * Check a memory that was read back from storage.
 *
 * @param {any} value - The parsed value.
 * @returns {value is DeskState} True when it has the form this module writes.
 */
export function isDesk(value) {
  const record = (/** @type {any} */ v) => typeof v === "object" && v !== null && !Array.isArray(v);
  const count = (/** @type {any} */ v) => Number.isSafeInteger(v) && v >= 0;
  return (
    record(value) && value.v === "desk.v1" && typeof value.key === "string" && value.key.length >= 43 && record(value.lines) && record(value.heads) &&
    Object.values(value.lines).every((l) => record(l) && typeof l.subject === "string" && typeof l.issuer === "string" && (l.umbrella === null || typeof l.umbrella === "string") && typeof l.month === "string" && count(l.hours)) &&
    Object.values(value.heads).every((h) => record(h) && typeof h.log_id === "string" && count(h.size) && typeof h.root === "string")
  );
}
