// Strings for the page, in English and Spanish.
//
// The page's own words come from i18n/en.json and i18n/es.json. The words for a failed check come from the
// ledger's fixed copy (verdict-view.js) in English, and from the table under "verdict." in es.json in Spanish.
// In both languages a verifier's own text is never shown: only a known token maps to a sentence, and
// everything else becomes one generic sentence.

/** Keys that start with this belong to the Spanish verdict copy and have no English twin (English comes from the ledger). */
export const VERDICT_PREFIX = "verdict.";

/** The languages the page offers. */
export const LANGS = Object.freeze(["en", "es"]);

/** @typedef {"passed" | "failed" | "not_checked" | "replaced" | "not_run"} RowStatus - `replaced` and `not_run` are a replaced statement's rows: not failures. */

/** A set of dictionaries and the current language. */
export class I18n {
  #dicts;

  #lang;

  /**
   * @param {Record<string, Record<string, string>>} dicts - The dictionaries by language.
   * @param {string} lang - The first language.
   */
  constructor(dicts, lang) {
    this.#dicts = dicts;
    this.#lang = Object.hasOwn(dicts, lang) ? lang : "en";
  }

  /** @returns {string} The current language code. */
  get lang() {
    return this.#lang;
  }

  /** @param {string} lang - A language code. Unknown codes are ignored. */
  setLang(lang) {
    if (Object.hasOwn(this.#dicts, lang)) {
      this.#lang = lang;
    }
  }

  /**
   * @param {string} key - A string key.
   * @param {Record<string, string | number>} [params] - Values for `{name}` placeholders. A value is never scanned again.
   * @returns {string} The string in the current language, else in English, else the key.
   */
  t(key, params = {}) {
    const text = this.#dicts[this.#lang]?.[key] ?? this.#dicts.en?.[key] ?? key;
    return text.replace(/\{([a-z_]+)\}/g, (whole, name) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
  }

  /**
   * @param {string} key - A string key.
   * @returns {boolean} True when the current language (or English) has it.
   */
  has(key) {
    return Object.hasOwn(this.#dicts[this.#lang] ?? {}, key) || Object.hasOwn(this.#dicts.en ?? {}, key);
  }

  /**
   * @param {string} id - A check id or "subject_binding".
   * @param {string} englishLabel - The ledger's label.
   * @returns {string} The label in the current language.
   */
  checkLabel(id, englishLabel) {
    return this.#lang === "en" ? englishLabel : this.#dicts[this.#lang]?.[`${VERDICT_PREFIX}check.${id}`] ?? englishLabel;
  }

  /**
   * The rows of a verification result, worded in the current language from fixed copy only.
   *
   * @param {{ view: { rows: Array<{ id: string, label: string, ok: boolean | null, notes: string[], replaced?: boolean, notRun?: boolean }> }, verdictChecks: Array<{ id: string, ok: boolean, tokens: string[], status?: RowStatus }> }} result - A wallet result.
   * @returns {Array<{ id: string, label: string, ok: boolean | null, status: RowStatus, notes: string[] }>} The rows.
   */
  rows(result) {
    return result.view.rows.map((row) => {
      /** @type {RowStatus} */
      const status = row.replaced
        ? "replaced"
        : row.notRun
          ? "not_run"
          : row.id === "subject_binding"
            ? row.ok === true ? "passed" : row.ok === false ? "failed" : "not_checked"
            : (result.verdictChecks.find((c) => c.id === row.id)?.status ?? (row.ok ? "passed" : "failed"));
      if (this.#lang === "en") {
        return { id: row.id, label: row.label, ok: row.ok, status, notes: [...row.notes] };
      }
      const label = this.checkLabel(row.id, row.label);
      if (row.id === "subject_binding") {
        return { id: row.id, label, ok: row.ok, status, notes: row.ok === false ? [this.t(`${VERDICT_PREFIX}subject.mismatch`)] : [] };
      }
      const tokens = result.verdictChecks.find((c) => c.id === row.id)?.tokens ?? [];
      const notes = row.notes.length === 0 ? [] : row.notRun ? [this.t(`${VERDICT_PREFIX}reason.replaced_not_run`)] : [...new Set((tokens.length === 0 ? ["?"] : tokens).map((token) => this.#token(token)))];
      return { id: row.id, label, ok: row.ok, status, notes };
    });
  }

  /**
   * @param {string} token - One sanitized reason token.
   * @returns {string} Its fixed sentence, or the generic one.
   */
  #token(token) {
    if (token.startsWith("skipped:")) {
      const id = token.slice("skipped:".length);
      const known = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"].includes(id);
      return known ? this.t(`${VERDICT_PREFIX}reason.skipped`, { check: this.checkLabel(id, id).toLowerCase() }) : this.t(`${VERDICT_PREFIX}reason.generic`);
    }
    const key = `${VERDICT_PREFIX}reason.${token}`;
    return Object.hasOwn(this.#dicts[this.#lang] ?? {}, key) ? this.t(key) : this.t(`${VERDICT_PREFIX}reason.generic`);
  }
}

/**
 * Load both dictionaries in a browser.
 *
 * @param {typeof fetch} [fetchImpl] - Used to load the two JSON files.
 * @returns {Promise<Record<string, Record<string, string>>>} The dictionaries.
 */
export async function loadDictionaries(fetchImpl = globalThis.fetch.bind(globalThis)) {
  const entries = await Promise.all(LANGS.map(async (lang) => [lang, await (await fetchImpl(new URL(`./i18n/${lang}.json`, import.meta.url))).json()]));
  return Object.fromEntries(entries);
}

/**
 * @param {I18n} i18n - The page's words.
 * @param {number | undefined} seconds - How long an organization asked to be left alone (its Retry-After), if it said.
 * @returns {string} When to try again, in whole minutes, or just "later".
 */
export function waitWords(i18n, seconds) {
  return seconds === undefined ? i18n.t("gap.wait.later") : i18n.t("gap.wait.minutes", { minutes: Math.max(1, Math.ceil(seconds / 60)) });
}
