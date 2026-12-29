// Three short letters, filled in from facts this wallet has checked. The wording is fixed (in the dictionaries): no AI writes it.

/** The letters, and what each needs before it can be written. */
export const LETTERS = Object.freeze(["correction", "reply", "hearing"]);

/**
 * @typedef {object} LetterFacts
 * @property {string} name - The member's name, or "".
 * @property {string} caseRef - The case number.
 * @property {string} month - The month, in words.
 * @property {string} today - Today, in words.
 * @property {string} deadline - The reply date, in words.
 * @property {number} required - Hours required.
 * @property {number} total - Hours that count.
 * @property {boolean} exempt - True when a confirmed exemption applies.
 * @property {Array<{ name: string, hours: number }>} counted - The statements that count.
 * @property {{ org: string, contact: string, noted: number, signed: number | null, days: string[] } | null} mismatch - The organization whose signed hours are lower than the diary.
 */

/**
 * @param {string} kind - One of LETTERS.
 * @param {LetterFacts} facts - The facts.
 * @returns {string | null} The reason it cannot be written yet (a dictionary suffix), or null when it can.
 */
export function letterBlocked(kind, facts) {
  if (facts.name === "") {
    return "name";
  }
  if (kind === "correction") {
    return facts.mismatch === null ? "mismatch" : null;
  }
  return kind === "reply" && facts.counted.length === 0 ? "counted" : null;
}

/**
 * @param {string} kind - One of LETTERS.
 * @param {LetterFacts} facts - The facts.
 * @param {(key: string, params?: Record<string, string | number>) => string} t - The dictionary.
 * @returns {{ to: string, about: string, body: string[], items: string[], after: string[] }} The letter's parts, in order.
 */
export function writeLetter(kind, facts, t) {
  const p = (/** @type {string} */ part, /** @type {Record<string, string | number>} */ params = {}) => t(`letter.${kind}.${part}`, { month: facts.month, case: facts.caseRef, required: facts.required, total: facts.total, deadline: facts.deadline, ...params });
  if (kind === "correction") {
    const m = /** @type {NonNullable<LetterFacts["mismatch"]>} */ (facts.mismatch);
    const both = { org: m.org, noted: m.noted, signed: m.signed ?? 0 };
    // The organization does not know the case number, and this letter does not tell it.
    return { to: m.contact === "" ? m.org : `${m.contact}\n${m.org}`, about: p("about", both), body: [p(m.signed === null ? "none" : "less", both), p("days")], items: m.days, after: [p("ask")] };
  }
  const items = facts.counted.map((s) => t("letter.item", { name: s.name, hours: s.hours }));
  if (kind === "reply") {
    return { to: t("letter.state"), about: p("about"), body: [p(facts.exempt ? "exempt" : facts.total >= facts.required ? "met" : "short")], items, after: [p("codes"), p("confirm")] };
  }
  return { to: t("letter.state"), about: p("about"), body: [p("ask"), ...(items.length > 0 ? [p("have")] : [])], items, after: [p("keep"), p("send")] };
}
