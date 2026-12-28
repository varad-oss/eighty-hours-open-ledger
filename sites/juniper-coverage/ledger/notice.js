// Notice parser: pull the few facts a person needs out of the text of an agency notice.
//
// This is deterministic regex and keyword code, never a model. It reads only what the notice says
// and never guesses: a fact that is absent, malformed or contradictory is reported in `missing`
// and left out of the result. The caller (a person) then fills it in by hand.
//
// Browser-safe: plain string and RegExp work only.

/**
 * An inclusive UTC date range.
 *
 * @typedef {object} NoticePeriod
 * @property {string} start - First day of the month, `YYYY-MM-DD`.
 * @property {string} end - Last day of the month, `YYYY-MM-DD`.
 */

/**
 * What the parser found.
 *
 * @typedef {object} ParsedNotice
 * @property {boolean} ok - True exactly when `missing` is empty.
 * @property {"medicaid" | "snap"} [program] - Present when the notice names exactly one of the programs.
 * @property {NoticePeriod} [period] - The one review month the notice names.
 * @property {string} [deadline] - The response deadline as `YYYY-MM-DD`.
 * @property {string} [case_ref] - The case reference, such as `JNP-2026-0041873`.
 * @property {string[]} missing - What could not be read: "program", "period", "period_ambiguous", "deadline" or "case_ref".
 */

const MAX_SCAN_CHARS = 100_000;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_NAMES = MONTHS.join("|");

const CASE_REF = /\b[A-Z]{3}-\d{4}-\d{7}\b/;
const PERIOD = new RegExp(
  `\\b(?:review\\s+month|for\\s+the\\s+month|month\\s+of)[\\s:,-]*(?:of\\s+)?(${MONTH_NAMES})\\s+([12]\\d{3})\\b`,
  "gi",
);
const DEADLINE = new RegExp(
  `\\b(?:respond\\s+by|due\\s+by|no\\s+later\\s+than)[\\s:,-]*(?:(${MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})|(\\d{4})-(\\d{2})-(\\d{2}))\\b`,
  "gi",
);

/**
 * Days in a month of the proleptic Gregorian calendar.
 *
 * @param {number} year - The year.
 * @param {number} month - The month, 1 to 12.
 * @returns {number} 28, 29, 30 or 31.
 */
function daysInMonth(year, month) {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Format a calendar date as `YYYY-MM-DD`.
 *
 * @param {number} year - Four-digit year.
 * @param {number} month - The month, 1 to 12.
 * @param {number} day - The day of the month.
 * @returns {string} The ISO date.
 */
function iso(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Read the review month. Two different months named after the trigger words are ambiguous.
 *
 * @param {string} text - The notice text.
 * @returns {{ period?: NoticePeriod, flag?: "period" | "period_ambiguous" }} The period, or the reason there is none.
 */
function findPeriod(text) {
  /** @type {Map<string, [number, number]>} */
  const found = new Map();
  for (const m of text.matchAll(PERIOD)) {
    const month = MONTHS.indexOf(m[1].toLowerCase()) + 1;
    found.set(`${m[2]}-${month}`, [Number(m[2]), month]);
  }
  if (found.size === 0) {
    return { flag: "period" };
  }
  if (found.size > 1) {
    return { flag: "period_ambiguous" };
  }
  const [year, month] = /** @type {[number, number]} */ (found.values().next().value);
  return { period: { start: iso(year, month, 1), end: iso(year, month, daysInMonth(year, month)) } };
}

/**
 * Read the response deadline: the first date after a trigger phrase that is a real calendar date.
 *
 * @param {string} text - The notice text.
 * @returns {string | undefined} The ISO date, or undefined when there is none.
 */
function findDeadline(text) {
  for (const m of text.matchAll(DEADLINE)) {
    const long = m[1] !== undefined;
    const year = Number(long ? m[3] : m[4]);
    const month = long ? MONTHS.indexOf(m[1].toLowerCase()) + 1 : Number(m[5]);
    const day = Number(long ? m[2] : m[6]);
    if (year >= 1000 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
      return iso(year, month, day);
    }
  }
  return undefined;
}

/**
 * Parse the text of a notice. Only the first 100,000 characters are read. Never throws: input that
 * is not a string reads as an empty notice.
 *
 * `program` is "medicaid" when the text mentions Medicaid and not SNAP (the word, or "supplemental
 * nutrition"), "snap" for the reverse, and missing when it names both or neither. `period` is the
 * month and four-digit year after "review month", "month of" or "for the month"; two different ones
 * give `missing: ["period_ambiguous"]` and no period. `deadline` follows "respond by", "due by" or
 * "no later than". `case_ref` is the first `AAA-YYYY-NNNNNNN`.
 *
 * @param {string} text - The notice text.
 * @returns {ParsedNotice} The facts found and the list of facts not found.
 */
export function parseNotice(text) {
  const scan = typeof text === "string" ? text.slice(0, MAX_SCAN_CHARS) : "";
  /** @type {string[]} */
  const missing = [];
  /** @type {ParsedNotice} */
  const result = { ok: false, missing };

  const medicaid = /medicaid/i.test(scan);
  const snap = /\bsnap\b|supplemental\s+nutrition/i.test(scan);
  if (medicaid !== snap) {
    result.program = medicaid ? "medicaid" : "snap";
  } else {
    missing.push("program");
  }

  const { period, flag } = findPeriod(scan);
  if (period) {
    result.period = period;
  } else {
    missing.push(/** @type {string} */ (flag));
  }

  const deadline = findDeadline(scan);
  if (deadline) {
    result.deadline = deadline;
  } else {
    missing.push("deadline");
  }

  const caseRef = CASE_REF.exec(scan)?.[0];
  if (caseRef) {
    result.case_ref = caseRef;
  } else {
    missing.push("case_ref");
  }

  result.ok = missing.length === 0;
  return result;
}
