// The federal 80-hour rule in plain words, for this page's assistant and for any other site that asks.
// The words are the public "The rule and your rights" page's own (i18n/en.json, `rights.*`), so there is one text to
// keep right. Nothing here reads the vault, the page or anything about a visitor.

/** The page that shows the same words, and the rule they come from. */
const PAGE = new URL("./rights.html", import.meta.url).href;
const WORDS = new URL("./i18n/en.json", import.meta.url).href;
const SOURCE = "https://www.govinfo.gov/content/pkg/FR-2026-06-03/html/2026-11094.htm";

/** What each fact is called, and the public text it comes from. */
const FACTS = Object.freeze({
  who_it_is_for: "rights.who",
  volunteering: "rights.vol",
  no_papers: "rights.proof",
  time_to_answer: "rights.time",
  if_refused: "rights.no",
  source: "rights.source.rule",
  read_on: "rights.source.date",
});

/**
 * @param {typeof globalThis.fetch} [fetchImpl] - For tests.
 * @returns {Promise<Record<string, unknown>>} The rule's facts, their source and this site's page. Throws Error when
 *   the text cannot be read: an answer with a fact missing would look complete.
 */
export async function readHoursRule(fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(WORDS);
  if (!response.ok) {
    throw new Error(`The rule's text answered ${response.status}.`);
  }
  const words = await response.json();
  /** @param {string} key - A text's key. @returns {string} Its words. */
  const say = (key) => {
    if (typeof words[key] !== "string" || words[key] === "") {
      throw new Error(`The rule's text has no ${key}.`);
    }
    return words[key];
  };
  return {
    ok: true,
    rule: "Medicaid work requirement (community engagement): the US federal rule",
    ...Object.fromEntries(Object.entries(FACTS).map(([name, key]) => [name, say(key)])),
    what_counts: [1, 2, 3].map((n) => say(`rights.count.${n}`)),
    source_url: SOURCE,
    page: PAGE,
    note: "The rule is real. States add their own steps, so a person follows their own notice. General information, not legal advice. The state, the organizations and the people in this site's demonstration are fictional.",
  };
}

/** The action, without who may call it: the page and the bridge register it under the same name with the same input. */
export const HOURS_RULE_ACTION = Object.freeze({
  name: "get_hours_rule",
  description: "Read the real US federal Medicaid 80-hour rule in plain words: who it is for, what counts, when volunteering counts, what to do without papers, how long a person has to answer, and how to appeal, with the source and its date. Says nothing about any person. Changes nothing. Call it before answering about the rule.",
  effect: "read",
  inputSchema: Object.freeze({ type: "object", additionalProperties: false, properties: {} }),
  execute: () => readHoursRule(),
});
