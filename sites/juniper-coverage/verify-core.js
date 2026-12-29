// The caseworker verify page's logic, with no DOM: take the fragment of a form's QR code, check the
// statement it carries and, when the caseworker types the case reference, check that it belongs to
// that member. The page (verify.js) only shows the result.
//
// What this code sends: GET requests for Juniper's own pinned anchors, and for the public key and the
// published log of issuers that those anchors list. Nothing derived from the fragment, the
// statement or the case reference is ever put in a URL, a header or a body. It reads no storage,
// sends no analytics and makes no other request.
//
// Browser-safe: ledger modules and web-standard APIs only.

import { anchorsMatchPin, createVerifyContext, validateAnchors, vouchersFor, findIssuer } from "./ledger/anchors.js";
import { parseQrFragment, verifySubjectBinding } from "./ledger/qr.js";
import { verifyBundle } from "./ledger/verify.js";
import { describeClaim } from "./ledger/verdict-view.js";

/**
 * @typedef {import("./ledger/verdict-view.js").ClaimRow} ClaimRow
 * @typedef {import("./ledger/qr.js").QrPayload} QrPayload
 * @typedef {import("./ledger/verify.js").Verdict} Verdict
 */

/**
 * The outcome of `runVerification`.
 *
 * @typedef {{ state: "error", code: string, message: string }
 *   | { state: "checked", parsed: QrPayload, verdict: Verdict, bundle: any, ctx: import("./ledger/verify.js").VerifyContext, claim: ClaimRow[] }} VerificationResult
 */

/** The longest case reference accepted; the page's input has the same limit. */
export const MAX_CASE_REF_CHARS = 64;

/** Fixed sentences for what can go wrong before a verdict exists. Nothing from the failure is added to them. */
export const ERROR_COPY = Object.freeze({
  no_fragment: "There is no statement in this link. Scan the QR code printed on the member's form.",
  unreadable_fragment: "This link does not hold a readable statement. It may be damaged or cut short. Scan the QR code again.",
  anchors_unavailable: "Juniper's list of trusted organizations could not be loaded, so nothing can be confirmed. Try again.",
  anchors_invalid: "Juniper's list of trusted organizations is not in the expected form, so nothing can be confirmed.",
  anchors_wrong_origin: "Juniper's list of trusted organizations is for a different website than this one, so nothing can be confirmed.",
  anchors_changed: "Juniper's list of trusted organizations is not the one this page was built with, so nothing can be confirmed.",
  internal: "Something went wrong while checking, so nothing can be confirmed.",
});

/**
 * @param {string} code - A key of ERROR_COPY.
 * @returns {{ state: "error", code: string, message: string }} The error result.
 */
function failure(code) {
  return { state: "error", code, message: ERROR_COPY[/** @type {keyof typeof ERROR_COPY} */ (code)] };
}

/**
 * Which anchors file a page uses: the hosted one on https, the local demo one otherwise.
 *
 * @param {string} pageOrigin - The page's origin.
 * @returns {"hosted" | "local"} The profile.
 */
export function profileFor(pageOrigin) {
  return new URL(pageOrigin).protocol === "https:" ? "hosted" : "local";
}

/**
 * Load and check Juniper's pinned anchors for this page.
 *
 * @param {string} pageOrigin - The page's origin.
 * @param {(url: string) => Promise<any>} fetchJson - Fetches one public JSON document.
 * @returns {Promise<{ anchors: any } | { error: ReturnType<typeof failure> }>} The anchors, or the fixed error.
 */
async function loadAnchors(pageOrigin, fetchJson) {
  /** @type {any} */
  let anchors;
  try {
    anchors = await fetchJson(new URL(`trust/anchors.${profileFor(pageOrigin)}.json`, `${pageOrigin}/`).href);
  } catch {
    return { error: failure("anchors_unavailable") };
  }
  if (!validateAnchors(anchors).ok) {
    return { error: failure("anchors_invalid") };
  }
  if (anchors.juniper_origin !== pageOrigin) {
    return { error: failure("anchors_wrong_origin") };
  }
  if (!(await anchorsMatchPin(anchors, profileFor(pageOrigin)))) {
    return { error: failure("anchors_changed") };
  }
  return { anchors };
}

/**
 * Check the statement in a QR fragment against Juniper's pinned anchors. Never throws.
 *
 * The vouchers come from Juniper's own anchors for the issuer the statement names, never from the
 * fragment. The verifier context is built from the anchors, so only issuers they list are contacted.
 *
 * @param {object} args - The inputs.
 * @param {string | undefined} args.fragment - The URL fragment without "#".
 * @param {string} args.pageOrigin - The page's origin.
 * @param {(url: string) => Promise<any>} args.fetchJson - Fetches one public JSON document (`fetchPublicJson` in the page).
 * @param {Date} args.now - The time to judge dates against.
 * @param {Set<string>} [args.seenNonces] - Statements already used in this session.
 * @param {number} [args.priorHours] - Hours already confirmed in the same report for the same month.
 * @returns {Promise<VerificationResult>} The verdict and what the statement claims, or a fixed error.
 */
export async function runVerification({ fragment, pageOrigin, fetchJson, now, seenNonces, priorHours }) {
  if (typeof fragment !== "string" || fragment === "") {
    return failure("no_fragment");
  }
  /** @type {QrPayload} */
  let parsed;
  try {
    parsed = await parseQrFragment(fragment);
  } catch {
    return failure("unreadable_fragment");
  }
  try {
    const loaded = await loadAnchors(pageOrigin, fetchJson);
    if ("error" in loaded) {
      return loaded.error;
    }
    const { anchors } = loaded;
    const attestation = parsed.bundle.attestation;
    const origin = attestation?.issuer_origin;
    const network = attestation?.issuer_network;
    const known = typeof origin === "string" && typeof network === "string" ? findIssuer(anchors, origin, network) : null;
    const bundle = /** @type {any} */ ({ ...parsed.bundle, vouchers: known === null ? [] : vouchersFor(anchors, origin, network) });
    const ctx = createVerifyContext({ anchors, fetchJson, now, seenNonces, priorHours });
    const verdict = await verifyBundle(bundle, ctx);
    return { state: "checked", parsed, verdict, bundle, ctx, claim: describeClaim(attestation, known === null ? null : known.name) };
  } catch {
    return failure("internal");
  }
}

/**
 * Check that a typed case reference belongs to the statement. The text is trimmed first.
 *
 * @param {QrPayload} parsed - The parsed fragment.
 * @param {unknown} caseRef - What the caseworker typed.
 * @returns {Promise<"pending" | "match" | "mismatch">} "pending" when nothing was typed, otherwise whether the salted commitment matches.
 */
export async function matchCase(parsed, caseRef) {
  const typed = typeof caseRef === "string" ? caseRef.trim() : "";
  if (typed === "") {
    return "pending";
  }
  if (typed.length > MAX_CASE_REF_CHARS) {
    return "mismatch";
  }
  return (await verifySubjectBinding(parsed, typed)) ? "match" : "mismatch";
}

/**
 * A counter that lets only the newest request of its kind show its answer. `next()` starts a request and
 * makes every earlier one stale; `invalidate()` makes all running ones stale (the typed text changed).
 *
 * @returns {{ next: () => number, invalidate: () => void, isCurrent: (ticket: unknown) => boolean }} The gate.
 */
export function createLatestGate() {
  let latest = 0;
  return {
    next: () => ++latest,
    invalidate: () => {
      latest += 1;
    },
    isCurrent: (ticket) => ticket === latest,
  };
}
