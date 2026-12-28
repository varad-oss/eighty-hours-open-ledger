// Verifier v2.1: the single deterministic function that decides whether a bundle is genuine.
//
// A bundle carries one signed attestation, a proof that it sits in the issuer's transparency log,
// and the vouchers that bind the issuer to a registered exempt organization. `verifyBundle`
// runs eight independent checks and reports each, so a reviewer can see exactly which one failed.
// Nothing here consults a model or the network except through the caller's `ctx` functions; the
// result depends only on the bundle and the context.
//
// v2 adds two checks to v1 (frozen in verify-v1.js): `capacity_umbrella`, which stops sibling
// pantries of one umbrella network from each staying under their own capacity while together
// exceeding the umbrella's, and `plausibility`, which caps one member's hours per period.
//
// v2.1 keeps the same eight checks and changes what two of them believe: the issuer's published log,
// not the bundle. `log_inclusion` requires the statement's leaf to be in that log and not replaced, and
// `capacity_issuer` recomputes the month's total from its entries (published-log.js).
//
// `verifyBundle` never throws. A thrown error from any crypto, key or context operation becomes a
// failed check with a reason. It never mutates `ctx.seenNonces`; the caller adds the nonce after
// it accepts the bundle.
//
// Browser-safe: only the lower-level ledger modules are used.

import { validateAttestationShape, verifyAttestationSignature, attestationLeaf } from "./attest.js";
import { verifyBinding } from "./binding.js";
import { hashLeaf, verifyInclusion } from "./merkle.js";
import { monthTotals, readPublishedLog } from "./published-log.js";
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
 * @property {(origin: string, network: string) => Promise<{ publicJwk: Ed25519Jwk }>} fetchKeys - The issuer's current key, by identity: its origin and its `issuer_network` (several issuers may share one origin).
 * @property {Date} now - The time to judge windows against.
 * @property {Record<string, { name: string, status: string }>} bmf - Pinned registry snapshot.
 * @property {Record<string, { publicJwk: Ed25519Jwk }>} pinned - Trusted voucher signers.
 * @property {Set<string>} seenNonces - Nonces already accepted. Read only.
 * @property {(issuerOrigin: string, issuerNetwork: string) => { origin: string, signer: string } | null | Promise<{ origin: string, signer: string } | null>} umbrellaOf - From the relying party's pinned trust anchors: the umbrella the issuer identified by origin and `issuer_network` belongs to (its origin and the pinned signer id that speaks for it), or null when it belongs to none. Required: without it `capacity_umbrella` fails.
 * @property {(issuerOrigin: string, issuerNetwork: string) => "hours" | "exemption" | null | Promise<"hours" | "exemption" | null>} issuerKind - From the relying party's pinned trust anchors (never from the bundle): the one kind of statement the issuer identified by origin and `issuer_network` may attest. Required: without it, or when it throws, returns null or returns anything but "hours" or "exemption", the `binding` check fails.
 * @property {(issuerOrigin: string, issuerNetwork: string) => Promise<unknown>} publishedLog - The issuer's published log document (`attest-entries.v1`), fetched by the relying party from the issuer's pinned address. Required: without it `log_inclusion` fails.
 * @property {(umbrellaOrigin: string, monthKey: string) => Promise<{ total: number, vouchedCapacity: number }>} umbrellaTotals - The umbrella's total across all members for the month and its vouched capacity.
 * @property {number} maxHoursPerPeriod - The most hours one member may be credited for one period.
 * @property {number} [priorHours] - Hours already accepted in this packet for the same member and period. Default 0.
 * @property {{ start: string, end: string }} programPeriod - Inclusive `YYYY-MM-DD` UTC dates the program covers.
 */

/**
 * @typedef {"signature" | "binding" | "log_inclusion" | "capacity_issuer" | "capacity_umbrella" | "period" | "replay" | "plausibility"} CheckId
 */

/**
 * One check's outcome.
 *
 * @typedef {object} Check
 * @property {CheckId} id - Which check.
 * @property {boolean} ok - Whether it passed.
 * @property {string} [reason] - Why it failed, or why it did not apply (`n/a_...`, `no_umbrella`).
 */

/**
 * The verifier's decision.
 *
 * @typedef {object} Verdict
 * @property {boolean} ok - True only when every check is ok.
 * @property {string} version - The verifier version that produced it.
 * @property {Check[]} checks - Every check, in a fixed order.
 * @property {number} [replaces] - Only when `log_inclusion` passed for a replacement statement: how many earlier statements it
 *   replaces, counted along the `supersedes` chain of the issuer's published log. It is information, not a check.
 */

/** The version stamped on every verdict from this module. */
export const VERIFIER_VERSION = "2.1";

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
 * @property {Ed25519Jwk | null} publicJwk - The issuer's key, once the signature check has used it.
 * @property {import("./published-log.js").PublishedLog | null} published - The issuer's published log, when `log_inclusion` passed.
 * @property {number} replaces - How many earlier statements the passing one replaces.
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
 * @param {unknown} value - The value to test.
 * @returns {value is number} True for a finite number that is not negative.
 */
function isNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * @param {unknown} value - The value to test.
 * @returns {value is number} True for a non-negative integer.
 */
function isCount(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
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
    key = (await ctx.fetchKeys(attestation.issuer_origin, attestation.issuer_network))?.publicJwk;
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
  state.publicJwk = publicJwk;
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
    issuerNetwork: bundle.attestation.issuer_network,
    ein: bundle.attestation.ein,
    vouchers: bundle.vouchers,
    bmf: ctx.bmf,
    pinned: ctx.pinned,
    now: ctx.now,
  });
  state.binding = result;
  const reasons = [...result.reasons];
  // Ruling 14: the relying party, not the bundle, says which kind this issuer may attest. Without this an
  // hours-only pantry could sign an exemption, which skips the capacity and plausibility checks.
  let allowed;
  try {
    allowed = typeof ctx.issuerKind === "function" ? await ctx.issuerKind(bundle.attestation.issuer_origin, bundle.attestation.issuer_network) : undefined;
  } catch {
    allowed = undefined;
  }
  if (allowed !== "hours" && allowed !== "exemption") {
    reasons.push("issuer_kind_unavailable");
  } else if (allowed !== bundle.attestation.kind) {
    reasons.push("issuer_kind_mismatch");
  }
  return result.ok && reasons.length === result.reasons.length ? { ok: true } : fail(reasons.join(","));
}

/**
 * Check the attestation's leaf against the signed tree head in the bundle, and then against the log the
 * issuer publishes: the bundle's head is only the issuer's word about one moment, and could belong to a
 * private log. Call only after the signature check passed: `size` and `root` come from the head whose
 * signature was verified, never from the bundle.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @param {RunState} state - Run state; `published` is set here.
 * @returns {Promise<Outcome>} The outcome. `superseded` means a newer statement replaced this one.
 */
async function checkLogInclusion(bundle, ctx, state) {
  const { log, attestation, sig } = bundle;
  const head = log.sth.head;
  if (head.log_id !== log.log_id) {
    return fail("log_id_mismatch");
  }
  if (log.size !== head.size) {
    return fail("size_mismatch");
  }
  const leafHash = await hashLeaf(attestationLeaf(attestation, sig));
  if (!(await verifyInclusion({ leafHash, index: log.leaf_index, size: head.size, proof: log.proof, root: head.root }))) {
    return fail("not_in_log");
  }

  /** @type {unknown} */
  let doc;
  try {
    doc = await ctx.publishedLog(attestation.issuer_origin, attestation.issuer_network);
  } catch {
    doc = undefined;
  }
  if (doc === undefined || doc === null) {
    return fail("published_log_unavailable");
  }
  const published = await readPublishedLog(/** @type {Ed25519Jwk} */ (state.publicJwk), doc);
  if (published === null) {
    return fail("bad_published_log");
  }
  if (published.head.log_id !== log.log_id) {
    return fail("log_id_mismatch");
  }
  const entry = published.entries[log.leaf_index];
  if (entry === undefined || entry.leaf_hash !== leafHash) {
    return fail("not_in_published_log");
  }
  if (head.size > published.head.size || (await published.tree.root(head.size)) !== head.root) {
    return fail("inconsistent_with_published_log");
  }
  if (
    entry.month !== attestation.period.start.slice(0, 7) ||
    entry.hours !== (attestation.kind === "hours" ? attestation.hours : 0) ||
    entry.supersedes !== (attestation.supersedes ?? null)
  ) {
    return fail("entry_mismatch");
  }
  if (published.superseded.has(log.leaf_index)) {
    return fail("superseded");
  }
  state.published = published;
  // Every link points at an earlier entry (readPublishedLog checks it), so this ends.
  for (let earlier = entry.supersedes; earlier !== null; earlier = published.entries[earlier].supersedes) {
    state.replaces += 1;
  }
  return { ok: true };
}

/**
 * Check that the issuer's logged hours for the month are within its vouched capacity. The total is
 * recomputed from the published entries, counting a replaced statement's hours once (in its
 * replacement); the totals the issuer signed, in the bundle and in the published head, must agree.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {string} monthKey - `YYYY-MM` of the attestation's period start.
 * @param {BindingResult} binding - The binding result.
 * @param {import("./published-log.js").PublishedLog} published - The published log that holds the statement.
 * @returns {Outcome} The outcome.
 */
function checkCapacityIssuer(bundle, monthKey, binding, published) {
  const vouched = own(binding.vouchedCapacity, monthKey);
  if (typeof vouched !== "number") {
    return fail("no_vouched_capacity");
  }
  const head = bundle.log.sth.head;
  const stated = own(head.totals_by_period, monthKey);
  if (typeof stated !== "number") {
    return fail("no_issuer_total");
  }
  const total = (/** @type {unknown} */ totals) => /** @type {number} */ (own(totals, monthKey) ?? 0);
  const recomputed = total(monthTotals(published.entries));
  const reasons = [];
  if (stated !== total(monthTotals(published.entries, head.size)) || total(published.head.totals_by_period) !== recomputed) {
    reasons.push("totals_mismatch");
  }
  if (recomputed > vouched || stated > vouched) {
    reasons.push("capacity_exceeded");
  }
  return reasons.length === 0 ? { ok: true } : fail(reasons.join(","));
}

/**
 * The capacity vouchers the binding check counted (those not in its `ignored` list).
 *
 * @param {unknown} vouchers - The submitted vouchers.
 * @param {BindingResult} binding - The binding result.
 * @returns {Record<string, any>[]} The counted capacity vouchers' statements.
 */
function countedCapacityVouchers(vouchers, binding) {
  const ignored = new Set(binding.ignored.map((entry) => entry.index));
  /** @type {Record<string, any>[]} */
  const counted = [];
  if (Array.isArray(vouchers)) {
    vouchers.forEach((entry, index) => {
      const voucher = isRecord(entry) ? entry.voucher : undefined;
      if (!ignored.has(index) && isRecord(voucher) && voucher.kind === "capacity") {
        counted.push(voucher);
      }
    });
  }
  return counted;
}

/**
 * Check the umbrella's total across all members against its vouched capacity.
 *
 * Which umbrella a member belongs to comes from the relying party (`ctx.umbrellaOf`), never from
 * the vouchers the submitter chose to present, so leaving a voucher out cannot hide an umbrella.
 * When the relying party names an umbrella, a counted capacity voucher from that umbrella's pinned
 * signer, naming that umbrella and covering the month, must be present. Any umbrella named by a
 * counted voucher is also checked.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @param {string} monthKey - `YYYY-MM` of the attestation's period start.
 * @param {BindingResult} binding - The binding result.
 * @returns {Promise<Outcome>} The outcome.
 */
async function checkCapacityUmbrella(bundle, ctx, monthKey, binding) {
  if (typeof ctx.umbrellaOf !== "function") {
    return fail("umbrella_policy_unavailable");
  }
  /** @type {unknown} */
  let policy;
  try {
    policy = await ctx.umbrellaOf(bundle.attestation.issuer_origin, bundle.attestation.issuer_network);
  } catch {
    return fail("umbrella_policy_unavailable");
  }
  const counted = countedCapacityVouchers(bundle.vouchers, binding);
  /** @type {Set<string>} */
  const origins = new Set();
  if (policy !== null) {
    const required = isRecord(policy) && typeof policy.origin === "string" && typeof policy.signer === "string" ? policy : null;
    if (required === null) {
      return fail("umbrella_policy_unavailable");
    }
    const present = counted.some(
      (v) => v.signer === required.signer && v.umbrella_origin === required.origin && typeof own(v.capacity_by_period, monthKey) === "number",
    );
    if (!present) {
      return fail("missing_umbrella_voucher");
    }
    origins.add(required.origin);
  }
  for (const voucher of counted) {
    if (typeof voucher.umbrella_origin === "string") {
      origins.add(voucher.umbrella_origin);
    }
  }
  if (origins.size === 0) {
    return { ok: true, reason: "no_umbrella" };
  }
  for (const origin of origins) {
    /** @type {unknown} */
    let totals;
    try {
      totals = await ctx.umbrellaTotals(origin, monthKey);
    } catch {
      return fail("umbrella_unavailable");
    }
    const total = own(totals, "total");
    const vouched = own(totals, "vouchedCapacity");
    if (!isNonNegative(total) || !isNonNegative(vouched)) {
      return fail("bad_umbrella_totals");
    }
    if (total > vouched) {
      return fail("umbrella_capacity_exceeded");
    }
  }
  return { ok: true };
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
 * Check that this attestation's hours added to the hours already accepted stay within the cap.
 *
 * @param {Record<string, any>} bundle - The bundle.
 * @param {VerifyContext} ctx - The context.
 * @returns {Outcome} The outcome.
 */
function checkPlausibility(bundle, ctx) {
  const prior = ctx.priorHours === undefined ? 0 : ctx.priorHours;
  const max = ctx.maxHoursPerPeriod;
  if (!isCount(max) || !isCount(prior)) {
    return fail("bad_hours_limits");
  }
  return prior + bundle.attestation.hours <= max ? { ok: true } : fail("implausible_hours");
}

/**
 * Verify a bundle. Always returns all eight checks in the order signature, binding, log_inclusion,
 * capacity_issuer, capacity_umbrella, period, replay, plausibility. A check whose prerequisite
 * failed is `ok: false` with reason `skipped:<prerequisite>`. Never throws and never mutates `ctx`.
 *
 * Prerequisites: every check but `signature` needs a well-formed attestation (`skipped:signature`
 * otherwise); `log_inclusion` needs `signature`; `capacity_issuer` needs `log_inclusion` and
 * `binding`; `capacity_umbrella` needs `capacity_issuer`. An exemption has no hours to cap, so the
 * capacity and plausibility checks pass with reason `n/a_exemption`.
 *
 * @param {Bundle} bundle - The bundle to verify.
 * @param {VerifyContext} ctx - The verification context.
 * @returns {Promise<Verdict>} The verdict.
 */
export async function verifyBundle(bundle, ctx) {
  /** @type {Record<string, any>} */
  const candidate = isRecord(bundle) ? bundle : {};
  /** @type {RunState} */
  const state = { shapeOk: false, binding: null, publicJwk: null, published: null, replaces: 0 };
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
  await step("log_inclusion", ["signature"], () => checkLogInclusion(candidate, ctx, state));
  await step("capacity_issuer", ["log_inclusion", "binding"], () =>
    isExemption()
      ? { ok: true, reason: "n/a_exemption" }
      : checkCapacityIssuer(candidate, monthKey(), /** @type {BindingResult} */ (state.binding), /** @type {import("./published-log.js").PublishedLog} */ (state.published)),
  );
  await step("capacity_umbrella", ["capacity_issuer"], () =>
    isExemption() ? { ok: true, reason: "n/a_exemption" } : checkCapacityUmbrella(candidate, ctx, monthKey(), /** @type {BindingResult} */ (state.binding)),
  );
  await step("period", [], () => checkPeriod(candidate, ctx));
  await step("replay", [], () => checkReplay(candidate, ctx));
  await step("plausibility", [], () => (isExemption() ? { ok: true, reason: "n/a_exemption" } : checkPlausibility(candidate, ctx)));

  return { ok: checks.every((c) => c.ok), version: VERIFIER_VERSION, checks, ...(state.replaces === 0 ? {} : { replaces: state.replaces }) };
}
