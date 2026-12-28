// Verifier v1: FROZEN. Do not edit after Task 7.
//
// This is the first verifier, kept exactly as shipped so the stress lab can attack it and show
// the exploit v2 closes. It is self-contained on purpose: it imports only the lower-level ledger
// modules and never the current verifier module, so later edits to v2 cannot change v1. Those
// lower-level dependencies (attest, binding, merkle, sth, crypto, canonical) must be treated as
// frozen too: a change to one of them changes what v1 accepts.
// Its checks are the original six plus replay: signature, binding, log_inclusion, capacity_issuer,
// period, replay. It has no `capacity_umbrella` or `plausibility`, so sibling pantries that each
// stay under their own vouched capacity but together exceed their umbrella's are all accepted.
//
// `verifyBundle` never throws. A thrown error from any crypto, key or context operation becomes a
// failed check with a reason. It never mutates `ctx.seenNonces`.
//
// Browser-safe: only the lower-level ledger modules are used.

import { validateAttestationShape, verifyAttestationSignature, attestationLeaf } from "./attest.js";
import { verifyBinding } from "./binding.js";
import { hashLeaf, verifyInclusion } from "./merkle.js";
import { verifyTreeHead } from "./sth.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 * @typedef {import("./attest.js").Attestation} Attestation
 * @typedef {import("./binding.js").SignedVoucher} SignedVoucher
 * @typedef {import("./binding.js").BindingResult} BindingResult
 * @typedef {import("./sth.js").SignedTreeHead} SignedTreeHead
 */

/**
 * Where a bundle's attestation sits in the issuer's log.
 *
 * @typedef {object} LogEvidence
 * @property {string} log_id - Which log.
 * @property {number} leaf_index - The attestation's leaf position.
 * @property {number} size - The tree size the proof was made against; must equal the signed head's size.
 * @property {string[]} proof - Inclusion proof hashes, lowercase hex.
 * @property {SignedTreeHead} sth - The signed tree head the proof is checked against.
 */

/**
 * What a wallet submits for verification.
 *
 * @typedef {object} Bundle
 * @property {Attestation} attestation - The signed statement.
 * @property {string} sig - Its signature, unpadded base64url.
 * @property {LogEvidence} log - Log inclusion evidence.
 * @property {SignedVoucher[]} vouchers - Vouchers for the issuer.
 */

/**
 * What the verifier needs from its caller.
 *
 * @typedef {object} VerifyContext
 * @property {(origin: string) => Promise<{ publicJwk: Ed25519Jwk }>} fetchKeys - The issuer's current key, by origin.
 * @property {Date} now - The time to judge windows against.
 * @property {Record<string, { name: string, status: string }>} bmf - Pinned registry snapshot.
 * @property {Record<string, { publicJwk: Ed25519Jwk }>} pinned - Trusted voucher signers.
 * @property {Set<string>} seenNonces - Nonces already accepted. Read only.
 * @property {{ start: string, end: string }} programPeriod - Inclusive `YYYY-MM-DD` UTC dates the program covers.
 */

/**
 * @typedef {"signature" | "binding" | "log_inclusion" | "capacity_issuer" | "period" | "replay"} CheckId
 */

/**
 * One check's outcome.
 *
 * @typedef {object} Check
 * @property {CheckId} id - Which check.
 * @property {boolean} ok - Whether it passed.
 * @property {string} [reason] - Why it failed, or why it did not apply (`n/a_exemption`).
 */

/**
 * The verifier's decision.
 *
 * @typedef {object} Verdict
 * @property {boolean} ok - True only when every check is ok.
 * @property {string} version - The verifier version that produced it.
 * @property {Check[]} checks - Every check, in a fixed order.
 */

/** The version stamped on every verdict from this module. */
export const VERIFIER_VERSION = "1";

const MS_PER_MINUTE = 60_000;
const FUTURE_SKEW_MS = 5 * MS_PER_MINUTE;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @typedef {{ ok: boolean, reason?: string }} Outcome
 */

/**
 * Mutable facts shared between the checks of one run.
 *
 * @typedef {object} RunState
 * @property {boolean} shapeOk - The attestation passed shape validation.
 * @property {BindingResult | null} binding - The binding result, when it ran.
 */

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Own-property lookup that cannot be fooled by names such as "constructor".
 *
 * @param {unknown} table - The table to read.
 * @param {string} key - The key to find.
 * @returns {unknown} The own value, or undefined.
 */
function own(table, key) {
  return isRecord(table) && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * @param {string} reason - The failure reason.
 * @returns {Outcome} A failed outcome.
 */
function fail(reason) {
  return { ok: false, reason };
}

/**
 * Run one check, turning any thrown error into a failed outcome.
 *
 * @param {CheckId} id - The check id.
 * @param {() => Promise<Outcome> | Outcome} run - The check body.
 * @returns {Promise<Check>} The check result.
 */
async function guarded(id, run) {
  try {
    const outcome = await run();
    return outcome.reason === undefined ? { id, ok: outcome.ok } : { id, ok: outcome.ok, reason: outcome.reason };
  } catch {
    return { id, ok: false, reason: "check_error" };
  }
}

/**
 * Check the attestation shape, its signature and the tree head's signature against the issuer's key.
 *
 * @param {Record<string, any>} bundle - The bundle (not yet trusted).
 * @param {VerifyContext} ctx - The context.
 * @param {RunState} state - Run state; `shapeOk` is set here.
 * @returns {Promise<Outcome>} The outcome.
 */
async function checkSignature(bundle, ctx, state) {
  const attestation = bundle.attestation;
  if (!validateAttestationShape(attestation).ok) {
    return fail("bad_shape");
  }
  state.shapeOk = true;
  /** @type {unknown} */
  let key;
  try {
    key = (await ctx.fetchKeys(attestation.issuer_origin))?.publicJwk;
  } catch {
    key = undefined;
  }
  if (key === undefined || key === null) {
    return fail("key_unavailable");
  }
  const publicJwk = /** @type {Ed25519Jwk} */ (key);
  if (!(await verifyAttestationSignature(publicJwk, { attestation, sig: bundle.sig }))) {
    return fail("bad_signature");
  }
  const sth = isRecord(bundle.log) ? bundle.log.sth : undefined;
  if (!(await verifyTreeHead(publicJwk, sth))) {
    return fail("bad_sth_signature");
  }
  return { ok: true };
}

/**
 * Check the issuer-to-EIN binding, keeping the result for the capacity checks.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @param {RunState} state - Run state; `binding` is set here.
 * @returns {Promise<Outcome>} The outcome.
 */
async function checkBinding(bundle, ctx, state) {
  const result = await verifyBinding({
    issuerOrigin: bundle.attestation.issuer_origin,
    ein: bundle.attestation.ein,
    vouchers: bundle.vouchers,
    bmf: ctx.bmf,
    pinned: ctx.pinned,
    now: ctx.now,
  });
  state.binding = result;
  return result.ok ? { ok: true } : fail(result.reasons.join(","));
}

/**
 * Check the attestation's leaf against the signed tree head. Call only after the signature check
 * passed: `size` and `root` come from the head whose signature was verified, never from the bundle.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @returns {Promise<Outcome>} The outcome.
 */
async function checkLogInclusion(bundle) {
  const { log, attestation, sig } = bundle;
  const head = log.sth.head;
  if (head.log_id !== log.log_id) {
    return fail("log_id_mismatch");
  }
  if (log.size !== head.size) {
    return fail("size_mismatch");
  }
  const leafHash = await hashLeaf(attestationLeaf(attestation, sig));
  const included = await verifyInclusion({ leafHash, index: log.leaf_index, size: head.size, proof: log.proof, root: head.root });
  return included ? { ok: true } : fail("not_in_log");
}

/**
 * Check that the issuer's logged total for the month is within its vouched capacity.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {string} monthKey - `YYYY-MM` of the attestation's period start.
 * @param {BindingResult} binding - The binding result.
 * @returns {Outcome} The outcome.
 */
function checkCapacityIssuer(bundle, monthKey, binding) {
  const vouched = own(binding.vouchedCapacity, monthKey);
  if (typeof vouched !== "number") {
    return fail("no_vouched_capacity");
  }
  const total = own(bundle.log.sth.head.totals_by_period, monthKey);
  if (typeof total !== "number") {
    return fail("no_issuer_total");
  }
  return total <= vouched ? { ok: true } : fail("capacity_exceeded");
}

/**
 * Check the attestation's dates. For every kind: `issued_at` may not be later than `now` plus five
 * minutes, and the period may not span two UTC calendar months (the capacity checks attribute a
 * period to its start month). Hours must lie inside the program period (inclusive). An exemption
 * must not have lapsed and must overlap the program period.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @returns {Outcome} The outcome.
 */
function checkPeriod(bundle, ctx) {
  const att = bundle.attestation;
  const program = ctx.programPeriod;
  if (!isRecord(program) || !DATE.test(program.start) || !DATE.test(program.end)) {
    return fail("bad_program_period");
  }
  const nowMs = ctx.now.getTime();
  if (Number.isNaN(nowMs)) {
    return fail("bad_now");
  }
  if (Date.parse(att.issued_at) > nowMs + FUTURE_SKEW_MS) {
    return fail("issued_in_future");
  }
  if (att.period.start.slice(0, 7) !== att.period.end.slice(0, 7)) {
    return fail("period_spans_months");
  }
  if (att.kind === "hours") {
    return att.period.start >= program.start && att.period.end <= program.end ? { ok: true } : fail("outside_program_period");
  }
  if (att.valid_until < ctx.now.toISOString().slice(0, 10)) {
    return fail("expired");
  }
  return att.period.start <= program.end && att.period.end >= program.start ? { ok: true } : fail("outside_program_period");
}

/**
 * Check that the nonce has not been accepted before. Reads `seenNonces`; never changes it.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @returns {Outcome} The outcome.
 */
function checkReplay(bundle, ctx) {
  if (!(ctx.seenNonces instanceof Set)) {
    return fail("bad_seen_nonces");
  }
  return ctx.seenNonces.has(bundle.attestation.nonce) ? fail("nonce_replayed") : { ok: true };
}

/**
 * Verify a bundle. Always returns six checks in the order signature, binding, log_inclusion,
 * capacity_issuer, period, replay. A check whose prerequisite failed is `ok: false` with reason
 * `skipped:<prerequisite>`. Never throws and never mutates `ctx`.
 *
 * Prerequisites: every check but `signature` needs a well-formed attestation (`skipped:signature`
 * otherwise); `log_inclusion` needs `signature`; `capacity_issuer` needs `log_inclusion` and
 * `binding`. An exemption has no hours to cap, so `capacity_issuer` passes with reason
 * `n/a_exemption`.
 *
 * @param {Bundle} bundle - The bundle to verify.
 * @param {VerifyContext} ctx - The verification context.
 * @returns {Promise<Verdict>} The verdict.
 */
export async function verifyBundle(bundle, ctx) {
  /** @type {Record<string, any>} */
  const candidate = isRecord(bundle) ? bundle : {};
  /** @type {RunState} */
  const state = { shapeOk: false, binding: null };
  /** @type {Check[]} */
  const checks = [];
  /** @type {(id: CheckId, prerequisites: CheckId[], run: () => Promise<Outcome> | Outcome) => Promise<void>} */
  const step = async (id, prerequisites, run) => {
    const blocker = prerequisites.map((p) => checks.find((c) => c.id === p)).find((c) => c && !c.ok);
    if (id !== "signature" && !state.shapeOk) {
      checks.push({ id, ok: false, reason: "skipped:signature" });
    } else if (blocker) {
      checks.push({ id, ok: false, reason: `skipped:${blocker.id}` });
    } else {
      checks.push(await guarded(id, run));
    }
  };
  const att = () => candidate.attestation;
  const isExemption = () => att().kind === "exemption";
  const monthKey = () => att().period.start.slice(0, 7);

  await step("signature", [], () => checkSignature(candidate, ctx, state));
  await step("binding", [], () => checkBinding(candidate, ctx, state));
  await step("log_inclusion", ["signature"], () => checkLogInclusion(candidate));
  await step("capacity_issuer", ["log_inclusion", "binding"], () =>
    isExemption() ? { ok: true, reason: "n/a_exemption" } : checkCapacityIssuer(candidate, monthKey(), /** @type {BindingResult} */ (state.binding)),
  );
  await step("period", [], () => checkPeriod(candidate, ctx));
  await step("replay", [], () => checkReplay(candidate, ctx));

  return { ok: checks.every((c) => c.ok), version: VERIFIER_VERSION, checks };
}
