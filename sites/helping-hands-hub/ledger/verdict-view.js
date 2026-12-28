// Verdict view: what a person sees for a verifier verdict, with every word fixed in advance.
//
// A verdict's `reason` strings come from the verifier, and some pass through text that a hostile
// submitter influenced (a key document, a voucher, a head). The UI must never print them. This module
// is the only place that turns a verdict into words: each known check id and each known reason token
// maps to a fixed sentence, `skipped:<id>` is understood only for a known id, and anything else
// becomes one generic sentence. Nothing from a reason is ever copied into the output, so there is
// nothing to escape or truncate. The page still sets the text with `textContent`, never `innerHTML`.
//
// Browser-safe: plain data and string work only.

/**
 * One line of the summary the page shows.
 *
 * @typedef {object} ViewRow
 * @property {string} id - A fixed id: one of the eight check ids, or "subject_binding".
 * @property {string} label - The fixed label for the id.
 * @property {boolean | null} ok - True, false, or null when it has not run yet (the case reference is missing) or cannot be run here (`notChecked`).
 * @property {true} [notChecked] - Set on a row this view cannot honestly call passed.
 * @property {true} [replaced] - Set on the public-log row when a newer statement replaced this one (`ok` stays false).
 * @property {true} [notRun] - Set on a row that did not run because the statement was replaced (`ok` is null).
 * @property {string[]} notes - Fixed sentences: why it failed, or an informational note on a pass.
 */

/**
 * What the page shows for one verification.
 *
 * @typedef {object} VerdictView
 * @property {"pass" | "fail" | "pending" | "superseded" | "held"} state - Green, red, waiting for the case reference, or amber:
 *   replaced by a newer statement, or held because of its network's totals. Neither amber state counts.
 * @property {string} headline - One fixed sentence that names every failing id.
 * @property {string} [note] - Beside a confirmed or pending result only: that the statement replaced earlier ones.
 * @property {ViewRow[]} rows - The eight checks in the verifier's order, then `subject_binding`.
 */

/** The verifier's check ids, in the order it reports them. */
export const CHECK_ORDER = Object.freeze(["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"]);

/** The id of the row for the case-reference match, which is not a verifier check. */
export const SUBJECT_ID = "subject_binding";

/** What a view of one scan says on the rows it cannot fully check. */
const SINGLE_SCAN = Object.freeze({
  replay: "A single scan cannot tell whether this statement was shown before. Counting it for the case, below, compares it with what this browser has counted.",
  plausibility: "Only this statement's hours are compared with the monthly limit. Counting them, below, adds up several statements.",
  subject: "The organization did not check the case reference against the volunteer. It signs whatever reference was given with the volunteer's code.",
  pass: "Confirmed. The statement passed every check this page can make on one scan, and the case reference matches. Reuse is not checked.",
  pending: "The statement passed every check this page can make on one scan; reuse is not checked. Enter the case reference printed on the form to see whether it was made for that reference.",
});

/** What a replaced statement's summary and unrun rows say. */
const REPLACED = Object.freeze({
  headline: "Signed and registered, but a newer statement for this month exists. Ask the member for the new one.",
  notRun: "Not run, because the statement was replaced.",
});

/** The checks a replaced statement leaves unrun, with the only reason each may then carry. */
const AFTER_REPLACED = Object.freeze({ capacity_issuer: "skipped:log_inclusion", capacity_umbrella: "skipped:capacity_issuer" });

/** What a statement says that is held only by the totals of its organization's whole network. */
const HELD = "Not confirmed yet. The organization's own checks passed, but the hours of its whole network could not be read or are above what the network vouched for. Ask the network. This is not a finding against the member.";

/** The sentence for any reason this module does not know. */
export const GENERIC_REASON = "This check failed for a reason this page does not describe.";

/** @type {Readonly<Record<string, string>>} */
const LABELS = Object.freeze({
  signature: "Issuer signature",
  binding: "Organization registration",
  log_inclusion: "Public log",
  capacity_issuer: "Issuer capacity",
  capacity_umbrella: "Network capacity",
  period: "Dates",
  replay: "Not used before",
  plausibility: "Plausible hours",
  [SUBJECT_ID]: "Member match",
});

/** @type {Readonly<Record<string, string>>} */
const REASONS = Object.freeze({
  bad_shape: "The statement is not in the expected form.",
  key_unavailable: "The issuer's public key could not be fetched, or the issuer is not one Juniper recognizes.",
  bad_signature: "The issuer's signature does not match the statement. It may have been changed.",
  bad_sth_signature: "The signature on the issuer's public log head does not match the issuer's key.",
  ein_not_in_registry: "The issuer's registration number is not an active entry in Juniper's list of exempt organizations.",
  needs_2_vouchers: "Fewer than two independent trusted parties have vouched that this website belongs to that organization.",
  issuer_kind_mismatch: "This kind of statement is not one this organization is recognized to give.",
  issuer_kind_unavailable: "Juniper could not tell which kind of statement this organization may give.",
  log_id_mismatch: "The statement points at a different log than the one that was signed.",
  size_mismatch: "The log proof was made for a different log size than the signed head.",
  not_in_log: "The statement is not in the log head that came with it.",
  published_log_unavailable: "The issuer's published log could not be read, so this could not be checked.",
  bad_published_log: "The issuer's published log does not match its own signature or head.",
  not_in_published_log: "The statement is not in the log the issuer publishes.",
  inconsistent_with_published_log: "The log this statement was proved against is not the log the issuer publishes.",
  entry_mismatch: "The issuer's published log records something different for this statement.",
  superseded: "This statement was replaced by a newer statement for the same volunteer and month.",
  totals_mismatch: "The total the issuer signed does not match the entries in its published log.",
  no_vouched_capacity: "No trusted party has vouched for how many hours this issuer can host that month.",
  no_issuer_total: "The issuer's log has no total for that month.",
  capacity_exceeded: "The issuer's logged hours for that month are above the capacity vouched for it.",
  umbrella_policy_unavailable: "Juniper could not tell which network, if any, this issuer belongs to.",
  missing_umbrella_voucher: "The issuer's network has not vouched for its capacity that month.",
  umbrella_unavailable: "The totals for the issuer's whole network could not be read.",
  bad_umbrella_totals: "The totals for the issuer's whole network were not in the expected form.",
  umbrella_capacity_exceeded: "Together the network's members logged more hours that month than the network has vouched for.",
  no_umbrella: "This issuer belongs to no umbrella network, so there is no network total to check.",
  "n/a_exemption": "Does not apply to an exemption statement, which has no hours.",
  bad_program_period: "Juniper's program dates are not in the expected form.",
  bad_now: "This device's clock could not be read.",
  issued_in_future: "The statement is dated in the future.",
  period_spans_months: "The statement covers more than one calendar month.",
  outside_program_period: "The statement's dates are outside the dates this program covers.",
  expired: "The exemption has expired.",
  bad_seen_nonces: "The record of statements already used could not be read.",
  nonce_replayed: "This statement has already been used.",
  bad_hours_limits: "The limit on hours per month is not in the expected form.",
  implausible_hours: "The hours are more than one person can plausibly be credited with in the period.",
  check_error: "This check could not be completed.",
});

/** The check ids as a set, so a lookup cannot be fooled by names such as "constructor". */
const KNOWN_IDS = new Set(CHECK_ORDER);
const MAX_TOKENS = 5;

/**
 * @param {unknown} id - Any value.
 * @returns {string} The fixed label for a known check id (or "subject_binding"), otherwise "Unknown check".
 */
export function checkLabel(id) {
  return typeof id === "string" && Object.hasOwn(LABELS, id) ? LABELS[id] : "Unknown check";
}

/**
 * @param {string} token - One reason token.
 * @returns {string} The fixed sentence, or GENERIC_REASON.
 */
function tokenCopy(token) {
  if (Object.hasOwn(REASONS, token)) {
    return REASONS[token];
  }
  if (token.startsWith("skipped:")) {
    const prerequisite = token.slice("skipped:".length);
    return KNOWN_IDS.has(/** @type {any} */ (prerequisite)) ? `Not run, because an earlier check failed first: ${checkLabel(prerequisite).toLowerCase()}.` : GENERIC_REASON;
  }
  return GENERIC_REASON;
}

/**
 * Turn a verdict's `reason` into fixed sentences. A reason may join several tokens with commas (the
 * binding check does). Each known token becomes its fixed sentence, a repeated sentence appears once,
 * and everything else becomes the one generic sentence. The reason text itself is never returned.
 *
 * @param {unknown} reason - The verdict's `reason`, of any type.
 * @returns {string[]} One to five fixed sentences.
 */
export function reasonCopy(reason) {
  if (typeof reason !== "string" || reason === "") {
    return [GENERIC_REASON];
  }
  /** @type {string[]} */
  const lines = [];
  for (const token of reason.slice(0, 300).split(",").slice(0, MAX_TOKENS)) {
    const line = tokenCopy(token);
    if (!lines.includes(line)) {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * @param {unknown} verdict - The verifier's result.
 * @returns {import("./verify.js").Check[] | null} The eight checks in the verifier's order, or null when the verdict is not exactly that.
 */
function wellFormedChecks(verdict) {
  const checks = /** @type {any} */ (verdict)?.checks;
  if (!Array.isArray(checks) || checks.length !== CHECK_ORDER.length) {
    return null;
  }
  for (let i = 0; i < CHECK_ORDER.length; i++) {
    const c = checks[i];
    if (typeof c !== "object" || c === null || c.id !== CHECK_ORDER[i] || typeof c.ok !== "boolean") {
      return null;
    }
  }
  // The summary flag must agree with the checks, or the verdict is not one the verifier produced.
  return /** @type {any} */ (verdict).ok === checks.every((/** @type {{ ok: boolean }} */ c) => c.ok) ? checks : null;
}

/**
 * Whether the only thing against a statement is that a newer one replaced it. The verifier reaches that finding only
 * after the statement's signature, its place in the log and the published entry have all checked out.
 *
 * @param {import("./verify.js").Check[]} checks - The eight checks.
 * @returns {boolean} True when every other check passed or did not run for that reason alone.
 */
function onlyReplaced(checks) {
  const log = checks.find((c) => c.id === "log_inclusion");
  return (
    log?.ok === false &&
    log.reason === "superseded" &&
    checks.every((c) => c.ok || c === log || (Object.hasOwn(AFTER_REPLACED, c.id) && c.reason === AFTER_REPLACED[/** @type {keyof typeof AFTER_REPLACED} */ (c.id)]))
  );
}

/**
 * Whether the only thing against a statement is its network's totals: a sister organization's site is down, or the
 * network's members together logged too much. The statement does not count, and neither the member nor the organization
 * has been shown to have done anything wrong.
 *
 * @param {unknown} checks - The verdict's checks.
 * @returns {boolean} True when every other check passed.
 */
export function heldByNetwork(checks) {
  return (
    Array.isArray(checks) &&
    checks.filter((c) => c?.ok !== true).length === 1 &&
    checks.some((c) => c?.id === "capacity_umbrella" && c.ok === false && (c.reason === "umbrella_unavailable" || c.reason === "umbrella_capacity_exceeded"))
  );
}

/**
 * Describe a verdict for the page. The verifier's checks decide: the summary passes only when all
 * eight checks are ok and the case reference matched. A verdict that is not exactly the eight checks
 * in order is a failure with a fixed message, and nothing from it is shown.
 *
 * @param {unknown} verdict - The result of `verifyBundle`.
 * @param {"match" | "mismatch" | "pending"} subject - Whether the typed case reference matches the statement, does not, or has not been entered.
 * @param {{ singleScan?: boolean }} [options] - `singleScan` for a page that checks one statement and keeps nothing: a
 *   passing replay check is shown as not checked, and the headline and notes claim only what one scan can show.
 * @returns {VerdictView} The view.
 */
export function describeVerdict(verdict, subject, { singleScan = false } = {}) {
  const checks = wellFormedChecks(verdict);
  if (checks === null) {
    return {
      state: "fail",
      headline: "The verification result could not be read, so nothing can be confirmed.",
      rows: [{ id: SUBJECT_ID, label: checkLabel(SUBJECT_ID), ok: null, notes: [] }],
    };
  }
  /** @type {ViewRow[]} */
  const rows = checks.map((c) => ({
    id: c.id,
    label: checkLabel(c.id),
    ok: c.ok,
    notes: c.ok ? (c.reason === undefined ? [] : reasonCopy(c.reason)) : reasonCopy(c.reason),
  }));
  /** @type {boolean | null} */
  let subjectOk = null;
  /** @type {string[]} */
  let subjectNotes = [];
  if (subject === "match") {
    subjectOk = true;
  } else if (subject === "mismatch") {
    subjectOk = false;
    subjectNotes = ["The case reference does not match this statement, so it may belong to someone else."];
  } else if (subject !== "pending") {
    subjectOk = false;
    subjectNotes = [GENERIC_REASON];
  }
  rows.push({ id: SUBJECT_ID, label: checkLabel(SUBJECT_ID), ok: subjectOk, notes: subjectNotes });
  if (singleScan) {
    for (const row of rows) {
      if (row.id === "replay" && row.ok === true) {
        Object.assign(row, { label: "Reuse", ok: null, notChecked: true, notes: [SINGLE_SCAN.replay] });
      } else if (row.id === "plausibility" && row.ok === true && row.notes.length === 0) {
        Object.assign(row, { label: "Hours within the monthly limit", notes: [SINGLE_SCAN.plausibility] });
      } else if (row.id === SUBJECT_ID && row.ok === true) {
        row.notes = [SINGLE_SCAN.subject];
      }
    }
  }
  if (subjectOk !== false && onlyReplaced(checks)) {
    for (const row of rows) {
      if (row.id === "log_inclusion") {
        row.replaced = true;
      } else if (Object.hasOwn(AFTER_REPLACED, row.id) && row.ok === false) {
        Object.assign(row, { ok: null, notRun: true, notes: [REPLACED.notRun] });
      }
    }
    return { state: "superseded", headline: REPLACED.headline, rows };
  }
  const failed = rows.filter((r) => r.ok === false).map((r) => r.id);
  if (subjectOk !== false && heldByNetwork(checks)) {
    return { state: "held", headline: HELD, rows };
  }
  if (failed.length > 0) {
    return { state: "fail", headline: `Not confirmed. Failed: ${failed.join(", ")}.`, rows };
  }
  const replaces = /** @type {any} */ (verdict).replaces;
  const note = Number.isSafeInteger(replaces) && replaces > 0 ? { note: `This replaces ${replaces} earlier ${replaces === 1 ? "statement" : "statements"} for the same volunteer and month.` } : {};
  if (subjectOk === null) {
    return { state: "pending", headline: singleScan ? SINGLE_SCAN.pending : "All eight checks on the statement passed. Enter the case reference printed on the form to confirm it belongs to this member.", rows, ...note };
  }
  return { state: "pass", headline: singleScan ? SINGLE_SCAN.pass : "Confirmed. All eight checks passed and the case reference matches.", rows, ...note };
}

const MAX_VALUE_CHARS = 80;

/**
 * Make one claimed value safe to show as plain text: only a string or a finite number is accepted,
 * control, format (including right-to-left override), unassigned and lone-surrogate characters are
 * dropped, runs of space become one space, and the result is shortened. Markup is not removed: the page
 * sets every value with `textContent`, so it stays text.
 *
 * @param {unknown} value - Any value.
 * @param {number} [max] - The longest result, with the ellipsis. Default 80.
 * @returns {string} The cleaned text, or "" for anything that is not a string or a finite number.
 */
export function cleanText(value, max = MAX_VALUE_CHARS) {
  const text = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  const clean = text.replace(/[\t\n\r\f\v]/gu, " ").replace(/\p{C}/gu, "").replace(/\s+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * One labelled line of what a statement claims.
 *
 * @typedef {object} ClaimRow
 * @property {string} label - A fixed label.
 * @property {string} value - The claimed value, cleaned and shortened. Never trusted: show it as text only.
 */

/**
 * List what a statement claims, for a caseworker to read beside the checks. Every value comes from the
 * statement except the organization name, which the caller takes from its own pinned anchors. The
 * statement is not confirmed until every check passes, and the page says so.
 *
 * @param {unknown} attestation - The statement's attestation (any value; garbage gives a short list).
 * @param {string | null} organizationName - The pinned name for the issuer, or null when Juniper does not recognize it.
 * @returns {ClaimRow[]} The rows, with fixed labels, in a fixed order.
 */
export function describeClaim(attestation, organizationName) {
  const a = typeof attestation === "object" && attestation !== null && !Array.isArray(attestation) ? /** @type {Record<string, any>} */ (attestation) : {};
  const period = typeof a.period === "object" && a.period !== null ? a.period : {};
  const contact = typeof a.point_of_contact === "object" && a.point_of_contact !== null ? a.point_of_contact : {};
  /** @type {ClaimRow[]} */
  const rows = [
    { label: "Organization", value: organizationName === null ? "Not an organization Juniper recognizes" : cleanText(organizationName) },
    { label: "Website", value: cleanText(a.issuer_origin) },
    { label: "Registration number", value: cleanText(a.ein) },
    { label: "Kind", value: a.kind === "hours" ? "Hours" : a.kind === "exemption" ? "Exemption" : "Unknown" },
  ];
  if (a.kind === "exemption") {
    rows.push({ label: "Exemption category", value: cleanText(a.exemption_category) }, { label: "Valid until", value: cleanText(a.valid_until) });
  } else {
    rows.push({ label: "Activity", value: cleanText(a.activity_type) }, { label: "Hours", value: cleanText(a.hours) });
  }
  rows.push(
    { label: "Dates", value: `${cleanText(period.start, 10)} to ${cleanText(period.end, 10)}` },
    { label: "Contact", value: [cleanText(contact.name, 40), cleanText(contact.phone, 20)].filter((part) => part !== "").join(", ") },
    { label: "Issued", value: cleanText(a.issued_at, 30) },
  );
  return rows;
}
