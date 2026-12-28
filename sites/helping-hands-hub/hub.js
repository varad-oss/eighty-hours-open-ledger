// Helping Hands Hub (Test counterfeit: fictional): the page's "get my hours certificate" form.
//
// It asks this site's own issuer (a real issuer with its own key and log, vouched for by nobody) for a signed
// statement, and shows a paste block for Hours Wallet. Nothing here makes a statement by hand: the bundle is whatever
// the issuer route returns.
//
// Paste block format "ohl-paste/v1" (JSON text):
//   { "format": "ohl-paste/v1", "issuer_base": "<origin>/helping-hands", "bundle": { attestation, sig, log, vouchers }, "salt": "<base64url>" }
// `bundle` is the standard bundle `verifyBundle` takes. `salt` is the member's commitment salt:
// attestation.subject_commitment = SHA-256(case reference + salt). `issuer_base` says where the issuer's key and log live.

import { subjectCommitment } from "./ledger/attest.js";
import { certificateSalt } from "./salt.js";

/** The paste block's format name. */
export const PASTE_FORMAT = "ohl-paste/v1";

const ROSTER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CODE = /^\d{4,12}$/;
const MAX_CASE_REF = 64;

const MESSAGES = Object.freeze({
  bad_input: "Check the member ID, code, month and case reference: one of them is missing or not in the right form.",
  bad_code: "That code is not right for this member ID. Ask the person who sent it.",
  unknown_member: "This hub has no member with that ID.",
  no_record_for_period: "The hub has no hours on record for that member in that month.",
  too_many_attempts: "Too many wrong tries. Wait ten minutes and try again.",
  rebind_rate_limited: "The certificate for that month was replaced too many times in a short while. Wait an hour and try again.",
  rebind_limit_reached: "The certificate for that month cannot be replaced any more. Ask the person who sent the code.",
  commitment_not_registered: "That case reference is not the one registered for this member and month. Use the one on the sample notice.",
  unreachable: "The hub's issuing service did not answer.",
  bad_reply: "The hub's issuing service gave an answer this page cannot read.",
  refused: "The hub's issuing service refused the request.",
});

/**
 * @param {string} reason - A reason key.
 * @returns {{ ok: false, reason: string, message: string }} A refusal.
 */
function refuse(reason) {
  return { ok: false, reason, message: Object.hasOwn(MESSAGES, reason) ? MESSAGES[/** @type {keyof typeof MESSAGES} */ (reason)] : MESSAGES.refused };
}

/**
 * Ask the issuer for a statement and build the paste block.
 *
 * @param {object} options - What to ask.
 * @param {string} options.issuerBase - The issuer's base URL, such as "http://127.0.0.1:8085/helping-hands".
 * @param {string} options.rosterId - The member ID.
 * @param {string} options.code - The member's code.
 * @param {string} options.month - `YYYY-MM`.
 * @param {string} options.caseRef - The member's case reference. It stays in this page: only a fingerprint is sent.
 * @param {typeof fetch} [options.fetchImpl] - Replaces fetch in tests.
 * @returns {Promise<{ ok: true, paste: string } | { ok: false, reason: string, message: string }>} The paste text, or a reason. Never throws.
 */
export async function requestCertificate({ issuerBase, rosterId, code, month, caseRef, fetchImpl = globalThis.fetch }) {
  const monthMatch = MONTH.exec(String(month));
  const ref = typeof caseRef === "string" ? caseRef.trim() : "";
  if (!monthMatch || !ROSTER_ID.test(String(rosterId)) || !CODE.test(String(code)) || ref === "" || ref.length > MAX_CASE_REF) {
    return refuse("bad_input");
  }
  const last = new Date(Date.UTC(Number(monthMatch[1]), Number(monthMatch[2]), 0)).getUTCDate();
  const salt = await certificateSalt(rosterId, month);
  const body = JSON.stringify({
    roster_id: rosterId,
    code,
    period: { start: `${month}-01`, end: `${month}-${String(last).padStart(2, "0")}` },
    subject_commitment: await subjectCommitment(ref, salt),
  });
  let reply;
  try {
    reply = await fetchImpl(`${issuerBase}/issue`, { method: "POST", headers: { "content-type": "application/json" }, body, credentials: "omit" });
  } catch {
    return refuse("unreachable");
  }
  /** @type {any} */
  let json;
  try {
    json = await reply.json();
  } catch {
    return refuse("bad_reply");
  }
  if (!reply.ok) {
    return refuse(typeof json?.error === "string" ? json.error : "refused");
  }
  if (typeof json?.bundle !== "object" || json.bundle === null) {
    return refuse("bad_reply");
  }
  return { ok: true, paste: JSON.stringify({ format: PASTE_FORMAT, issuer_base: issuerBase, bundle: json.bundle, salt }, null, 2) };
}

/** Wires the page's form to `requestCertificate`. */
export class CertificateForm {
  /** The promise of the latest submit, for tests. */
  static lastRun = Promise.resolve();

  /**
   * @param {{ issuerBase: string, fetchImpl?: typeof fetch }} options - Where the issuer is.
   */
  static attach({ issuerBase, fetchImpl }) {
    const form = document.querySelector("#certificate-form");
    const output = document.querySelector("#certificate-output");
    const status = document.querySelector("#certificate-status");
    const field = (/** @type {string} */ id) => String(document.querySelector(`#${id}`)?.value ?? "");
    form.addEventListener("submit", (/** @type {any} */ event) => {
      event.preventDefault?.();
      CertificateForm.lastRun = (async () => {
        status.textContent = "Asking the hub's issuing service...";
        const result = await requestCertificate({ issuerBase, rosterId: field("member-id").trim(), code: field("member-code").trim(), month: field("member-month").trim(), caseRef: field("case-ref"), fetchImpl });
        if (result.ok) {
          output.value = result.paste;
          status.textContent = "Done. Copy it, then paste it into Hours Wallet. This certificate comes from a test counterfeit and should be refused.";
        } else {
          output.value = "";
          status.textContent = result.message;
        }
      })();
    });
    document.querySelector("#copy-certificate")?.addEventListener("click", async () => {
      if (output.value && globalThis.navigator?.clipboard) {
        await globalThis.navigator.clipboard.writeText(output.value);
        status.textContent = "Copied. Paste it into Hours Wallet.";
      }
    });
  }
}

// Boot only in a browser. Node tests import this file.
if (typeof window !== "undefined") {
  CertificateForm.attach({ issuerBase: new URL("helping-hands", document.baseURI).href });
}
