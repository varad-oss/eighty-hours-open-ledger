// Fixed questions about who does not need hours, from the federal rule of 3 June 2026 (42 CFR 435.551 to 435.554).
// No AI, nothing is sent and nothing is decided: a "yes" means the member MAY be exempt and says what to tell the state.

/**
 * @typedef {object} Question
 * @property {string} id - Its id; the words are in the dictionaries under `check.q.<id>`.
 * @property {string} rule - Where it is in the rule.
 * @property {"excluded" | "met"} means - "excluded": the hours rule may not apply. "met": the rule may be met without counting hours.
 * @property {string | null} category - The state's category it falls under, when it is an exemption.
 * @property {boolean} clinic - True when a clinic can confirm it.
 */

/** @type {readonly Question[]} */
export const QUESTIONS = Object.freeze([
  { id: "pregnant", rule: "435.554(c)(10)", means: "excluded", category: "pregnant_or_postpartum", clinic: true },
  { id: "child", rule: "435.554(c)(3)", means: "excluded", category: "caregiver_of_young_child", clinic: false },
  { id: "disabled_person", rule: "435.554(c)(3)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "health", rule: "435.554(c)(5)", means: "excluded", category: "medically_frail", clinic: true },
  { id: "treatment", rule: "435.554(c)(8)", means: "excluded", category: "in_treatment_program", clinic: true },
  { id: "veteran", rule: "435.554(c)(4)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "tribe", rule: "435.554(c)(2)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "foster", rule: "435.554(c)(1)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "snap", rule: "435.554(c)(6), (7)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "jail", rule: "435.553(b)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "medicare", rule: "435.551(b)(3)", means: "excluded", category: "other_statutory", clinic: false },
  { id: "school", rule: "435.552(a)(4)", means: "met", category: null, clinic: false },
  { id: "income", rule: "435.552(a)(6)", means: "met", category: null, clinic: false },
]);

/** @typedef {"yes" | "no" | "unsure"} Answer */

/**
 * @param {Record<string, Answer | undefined>} answers - The answers by question id.
 * @returns {{ complete: boolean, unanswered: string[], may: Question[], ask: Question[] }} What may apply (yes) and what to ask about (not sure).
 */
export function readAnswers(answers) {
  const unanswered = QUESTIONS.filter((q) => !["yes", "no", "unsure"].includes(answers[q.id] ?? "")).map((q) => q.id);
  return {
    complete: unanswered.length === 0,
    unanswered,
    may: QUESTIONS.filter((q) => answers[q.id] === "yes"),
    ask: QUESTIONS.filter((q) => answers[q.id] === "unsure"),
  };
}
