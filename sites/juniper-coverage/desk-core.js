// The caseworker desk's logic, with no DOM: find the codes in what was scanned, pasted or opened, check every statement
// with the same verifier as the one-statement page (verify-core.js), and add up what is confirmed.
//
// What it sends is what verify-core.js sends: requests for Juniper's own list and for the public keys and logs of the
// organizations on it. Browser-safe: ledger modules and web-standard APIs only.

import { describeVerdict } from "./ledger/verdict-view.js";
import { matchCase, runVerification } from "./verify-core.js";

/** More than any report holds. A longer list is cut, and the page says so. */
export const MAX_CODES = 12;
const CODE = /(?:verify|desk)\.html#([A-Za-z0-9_.-]{40,65536})/g;

/**
 * Find the statements in scanned links, pasted text or a downloaded form.
 *
 * @param {string} text - Any text.
 * @returns {string[]} Each statement's fragment once, in order, all of them.
 */
export function readCodes(text) {
  const parts = [...text.matchAll(CODE)].flatMap((m) => m[1].split(".")).filter((f) => f.length >= 40);
  return [...new Set(parts)];
}

/**
 * One statement's result.
 *
 * @typedef {object} DeskItem
 * @property {string} fragment - The statement's code.
 * @property {import("./verify-core.js").VerificationResult} result - What the verifier said.
 * @property {import("./ledger/verdict-view.js").VerdictView | null} view - The words for it; null when it could not be checked.
 * @property {boolean} ok - True only when every check passed and the case reference matches.
 * @property {boolean} signed - True when the signature check passed, so that its seal may be drawn.
 */

/**
 * The confirmed total of a report.
 *
 * @typedef {object} DeskTotal
 * @property {Array<{ month: string, hours: number, statements: number }>} months - Confirmed hours for each month, `YYYY-MM`, in order.
 * @property {number} exemptions - Confirmed exemptions.
 * @property {number} refused - Statements that do not count.
 */

/**
 * Check a whole report. Statements are checked one after another, so that a statement shown twice counts once and the
 * monthly limit is judged on the hours confirmed so far. Never throws.
 *
 * @param {object} args - The inputs.
 * @param {string[]} args.fragments - From `readCodes`.
 * @param {string} args.caseRef - The case reference on the form.
 * @param {string} args.pageOrigin - The page's origin.
 * @param {(url: string) => Promise<any>} args.fetchJson - Fetches one public JSON document.
 * @param {Date} args.now - The time to judge dates against.
 * @returns {Promise<{ items: DeskItem[], total: DeskTotal }>} Every result, in order, and the total.
 */
export async function checkReport({ fragments, caseRef, pageOrigin, fetchJson, now }) {
  /** @type {Set<string>} */
  const seenNonces = new Set();
  /** @type {Map<string, { month: string, hours: number, statements: number }>} */
  const months = new Map();
  /** @type {DeskItem[]} */
  const items = [];
  let exemptions = 0;
  for (const fragment of fragments.slice(0, MAX_CODES)) {
    const run = (/** @type {number} */ priorHours) => runVerification({ fragment, pageOrigin, fetchJson, now, seenNonces, priorHours });
    let result = await run(0);
    const month = result.state === "checked" ? String(result.bundle.attestation?.period?.start ?? "").slice(0, 7) : "";
    const prior = months.get(month)?.hours ?? 0;
    if (prior > 0) {
      result = await run(prior);
    }
    if (result.state !== "checked") {
      items.push({ fragment, result, view: null, ok: false, signed: false });
      continue;
    }
    const view = describeVerdict(result.verdict, await matchCase(result.parsed, caseRef));
    const ok = view.state === "pass";
    items.push({ fragment, result, view, ok, signed: result.verdict.checks.some((c) => c.id === "signature" && c.ok) });
    if (!ok) {
      continue;
    }
    const { attestation } = result.bundle;
    seenNonces.add(attestation.nonce);
    if (attestation.kind === "hours") {
      const sum = months.get(month) ?? { month, hours: 0, statements: 0 };
      months.set(month, { month, hours: sum.hours + attestation.hours, statements: sum.statements + 1 });
    } else {
      exemptions += 1;
    }
  }
  return {
    items,
    total: { months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)), exemptions, refused: items.filter((i) => !i.ok).length },
  };
}

/** @param {string} month - `YYYY-MM`. @returns {string} Such as "October 2026". */
export function monthName(month) {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));
}

/**
 * The total in words.
 *
 * @param {DeskTotal} total - From `checkReport`.
 * @param {number | null} required - The hours the published rule asks for in a month, or null when it could not be read.
 * @returns {{ headline: string, note: string }} The headline and the line under it.
 */
export function totalInWords(total, required) {
  const refused = total.refused === 0 ? "" : ` ${total.refused} ${total.refused === 1 ? "statement does" : "statements do"} not count.`;
  if (total.months.length === 0) {
    return total.exemptions > 0
      ? { headline: "An exemption is confirmed", note: `With an exemption, no hours are needed.${refused}` }
      : { headline: "Nothing is confirmed", note: `Each result below says why.${refused}` };
  }
  const list = total.months.map((m) => `${m.hours} ${m.hours === 1 ? "hour" : "hours"}`);
  const headline = total.months.length === 1 ? `${list[0]} confirmed for ${monthName(total.months[0].month)}` : `${total.months.map((m, i) => `${list[i]} in ${monthName(m.month)}`).join(", ")}`;
  const rule = required === null ? "" : `The rule asks for ${required} a month, or an exemption.`;
  return { headline, note: `${rule}${total.exemptions > 0 ? " An exemption is confirmed too." : ""}${refused}`.trim() };
}
