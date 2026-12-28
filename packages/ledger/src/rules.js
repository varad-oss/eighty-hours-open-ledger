// Rules engine: a published rules bundle, pinned by hash, and a pure evaluator over verified facts.
//
// A bundle (`rules-bundle.v1`) states what a program requires: hours per month, which activity
// types count, which exemption categories exist, an optional income alternative and the evidence
// standard. Its identity is `sha256Hex(canonicalize(bundle))`. A wallet pins that hash after the
// member consents to a bundle, and `loadBundle` reports `changed: true` when the bytes differ from
// the pin, which is the signal to ask for consent again. A mismatch never throws.
//
// `evaluate` is a pure function of its two arguments: it calls no model, fetches nothing and never
// reads the clock (the caller supplies `period`, which is carried for the caller and not used to
// compute anything). Its input is untrusted-shaped: bad entries are ignored and named in `reasons`
// as `bad_entry:<index>`, never thrown. `reasons` are stable machine strings for the UI to map.
//
// Browser-safe: only canonical.js and crypto.js helpers are used.

import { canonicalize } from "./canonical.js";
import { sha256Hex } from "./crypto.js";

/**
 * How the income alternative is computed: `hourly_rate * multiplier` equals `monthly_threshold`.
 *
 * @typedef {object} IncomeAlternative
 * @property {number} hourly_rate - Dollars per hour, such as 7.25.
 * @property {number} multiplier - Hours the rate is multiplied by, such as 80.
 * @property {number} monthly_threshold - Monthly income in dollars at or above which the alternative is met.
 */

/**
 * A published rules bundle.
 *
 * @typedef {object} RulesBundle
 * @property {"rules-bundle.v1"} v - Format tag.
 * @property {"medicaid" | "snap"} program - Which program the bundle describes.
 * @property {string} name - Human-readable name.
 * @property {string} version - Publication date, "YYYY-MM-DD".
 * @property {number} requirement_hours_per_month - Hours required per month.
 * @property {IncomeAlternative | null} income_alternative - The income test, or null when the program has none.
 * @property {string[]} counted_activity_types - Activity types whose hours count.
 * @property {string[]} exemption_categories - Exemption categories the bundle recognises.
 * @property {{ self_attestation_allowed_through: string, documentation_required_from: string }} evidence_standard - Dates for the evidence standard.
 * @property {string} [_note] - Fixture-only note. Ignored by `evaluate`, but part of the hash.
 */

/**
 * One verified fact for `evaluate`.
 *
 * @typedef {object} VerifiedEntry
 * @property {string} kind - "hours" or "exemption".
 * @property {number} [hours] - Whole hours, for kind "hours".
 * @property {string} [activity_type] - Activity type, for kind "hours".
 * @property {string} [exemption_category] - Category, for kind "exemption".
 */

/**
 * Input to `evaluate`.
 *
 * @typedef {object} EvaluateInput
 * @property {{ start: string, end: string }} period - The reporting period. Carried for the caller; not read by the engine.
 * @property {VerifiedEntry[]} verified - Verified facts, from attestations whose signatures and logs checked out.
 * @property {{ income_monthly?: number, exemption_on_file?: string }} stateRecords - What the state already knows.
 */

/**
 * The outcome of an evaluation.
 *
 * @typedef {object} Evaluation
 * @property {boolean} met - True when an exemption, the income alternative or enough hours satisfy the bundle.
 * @property {number} hours_total - Verified, counted hours.
 * @property {number} shortfall - Hours still missing, or 0 when met.
 * @property {{ applies: boolean, category?: string }} exemption - Whether an exemption applies and which.
 * @property {boolean} income_alternative - True when state income meets the bundle's threshold.
 * @property {string[]} reasons - Stable reason strings, in a fixed order.
 */

const PROGRAMS = ["medicaid", "snap"];
const TOP_LEVEL_KEYS = new Set([
  "v",
  "program",
  "name",
  "version",
  "requirement_hours_per_month",
  "income_alternative",
  "counted_activity_types",
  "exemption_categories",
  "evidence_standard",
  "_note",
]);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Test for a non-null, non-array object.
 *
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, unknown>} True for a plain-looking object.
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Test for an array of distinct non-empty strings.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True when it is such an array.
 */
function isDistinctStrings(value) {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0) &&
    new Set(value).size === value.length
  );
}

/**
 * Test for a finite number greater than zero.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True when it is such a number.
 */
function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Check a bundle's shape. Errors are stable strings of the form `<field>:invalid`, plus
 * `bundle:not_object` and `unknown_key:<key>`, listed in a fixed order.
 *
 * @param {unknown} b - The candidate bundle.
 * @returns {{ ok: boolean, errors: string[] }} The result.
 */
export function validateBundleShape(b) {
  if (!isObject(b)) {
    return { ok: false, errors: ["bundle:not_object"] };
  }
  /** @type {string[]} */
  const errors = [];
  if (b.v !== "rules-bundle.v1") {
    errors.push("v:invalid");
  }
  if (typeof b.program !== "string" || !PROGRAMS.includes(b.program)) {
    errors.push("program:invalid");
  }
  if (typeof b.name !== "string" || b.name.length === 0) {
    errors.push("name:invalid");
  }
  if (typeof b.version !== "string" || !DATE_PATTERN.test(b.version)) {
    errors.push("version:invalid");
  }
  if (!Number.isSafeInteger(b.requirement_hours_per_month) || /** @type {number} */ (b.requirement_hours_per_month) <= 0) {
    errors.push("requirement_hours_per_month:invalid");
  }
  const income = b.income_alternative;
  if (income === null) {
    // No income alternative for this program.
  } else if (!isObject(income)) {
    errors.push("income_alternative:invalid");
  } else {
    for (const key of ["hourly_rate", "multiplier", "monthly_threshold"]) {
      if (!isPositiveFinite(income[key])) {
        errors.push(`income_alternative.${key}:invalid`);
      }
    }
  }
  if (!isDistinctStrings(b.counted_activity_types) || /** @type {unknown[]} */ (b.counted_activity_types).length === 0) {
    errors.push("counted_activity_types:invalid");
  }
  if (!isDistinctStrings(b.exemption_categories)) {
    errors.push("exemption_categories:invalid");
  }
  const evidence = b.evidence_standard;
  if (!isObject(evidence)) {
    errors.push("evidence_standard:invalid");
  } else {
    for (const key of ["self_attestation_allowed_through", "documentation_required_from"]) {
      if (typeof evidence[key] !== "string" || !DATE_PATTERN.test(evidence[key])) {
        errors.push(`evidence_standard.${key}:invalid`);
      }
    }
  }
  if ("_note" in b && typeof b._note !== "string") {
    errors.push("_note:invalid");
  }
  for (const key of Object.keys(b)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unknown_key:${key}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Hash a bundle: `sha256Hex(canonicalize(bundle))`. Key order does not matter.
 *
 * @param {unknown} bundle - The bundle (any canonicalizable JSON; the shape is not checked here).
 * @returns {Promise<string>} 64 lowercase hex characters.
 */
export async function bundleHash(bundle) {
  return sha256Hex(canonicalize(bundle));
}

/**
 * Validate a bundle and hash it. A mismatch with `pinnedHash` is not an error: `changed` is true
 * when a pin is given and differs, which is how the wallet knows to ask for consent again.
 *
 * @param {unknown} bundle - The candidate bundle.
 * @param {string} [pinnedHash] - The hash the member consented to, if any.
 * @returns {Promise<{ bundle: RulesBundle, hash: string, changed: boolean }>} The bundle, its hash and whether it differs from the pin.
 * @throws {TypeError} When the bundle fails `validateBundleShape`; the message lists the problems.
 */
export async function loadBundle(bundle, pinnedHash) {
  const shape = validateBundleShape(bundle);
  if (!shape.ok) {
    throw new TypeError(`invalid rules bundle: ${shape.errors.join(", ")}`);
  }
  const hash = await bundleHash(bundle);
  return {
    bundle: /** @type {RulesBundle} */ (bundle),
    hash,
    changed: pinnedHash !== undefined && pinnedHash !== hash,
  };
}

/**
 * Sort strings by UTF-16 code unit order, without mutating the input.
 *
 * @param {Iterable<string>} items - The strings.
 * @returns {string[]} A sorted copy.
 */
function sorted(items) {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Evaluate verified facts against a bundle. Pure: no model, no network, no clock.
 *
 * Counted hours are the whole-number `hours` of verified `kind: "hours"` entries whose
 * `activity_type` the bundle counts. An exemption applies when the state has one on file or a
 * verified `kind: "exemption"` entry names a category in the bundle. The income alternative is met
 * when the bundle has one and the state's monthly income is a finite number at or above its
 * threshold. Malformed entries are ignored and reported as `bad_entry:<index>`.
 *
 * @param {RulesBundle} bundle - A bundle that passes `validateBundleShape`.
 * @param {EvaluateInput} input - The facts to evaluate. Treated as untrusted in shape.
 * @returns {Evaluation} The outcome.
 * @throws {TypeError} When `bundle` fails `validateBundleShape` (a programming error, not hostile input).
 */
export function evaluate(bundle, input) {
  const shape = validateBundleShape(bundle);
  if (!shape.ok) {
    throw new TypeError(`invalid rules bundle: ${shape.errors.join(", ")}`);
  }
  const counted = new Set(bundle.counted_activity_types);
  const categories = new Set(bundle.exemption_categories);

  /** @type {string[]} */
  const badInput = [];
  /** @type {Record<string, unknown>} */
  let safeInput = {};
  if (isObject(input)) {
    safeInput = input;
  } else {
    badInput.push("bad_input:input_not_object");
  }
  let verified = /** @type {unknown[]} */ ([]);
  if (Array.isArray(safeInput.verified)) {
    verified = safeInput.verified;
  } else if (isObject(input)) {
    badInput.push("bad_input:verified_not_array");
  }
  let state = /** @type {Record<string, unknown>} */ ({});
  if (isObject(safeInput.stateRecords)) {
    state = safeInput.stateRecords;
  } else if (safeInput.stateRecords !== undefined && safeInput.stateRecords !== null) {
    badInput.push("bad_input:state_records_not_object");
  }

  let hoursTotal = 0;
  /** @type {Map<string, number>} */
  const hoursByType = new Map();
  /** @type {Set<string>} */
  const unknownTypes = new Set();
  /** @type {Set<string>} */
  const unknownCategories = new Set();
  /** @type {string[]} */
  const badEntries = [];
  /** @type {string | undefined} */
  let verifiedCategory;

  verified.forEach((entry, index) => {
    if (!isObject(entry)) {
      badEntries.push(`bad_entry:${index}`);
      return;
    }
    if (entry.kind === "hours") {
      const h = entry.hours;
      const type = entry.activity_type;
      if (typeof type !== "string" || type.length === 0 || typeof h !== "number" || !Number.isSafeInteger(h) || h < 0) {
        badEntries.push(`bad_entry:${index}`);
        return;
      }
      if (!counted.has(type)) {
        unknownTypes.add(type);
        return;
      }
      hoursTotal += h;
      hoursByType.set(type, (hoursByType.get(type) ?? 0) + h);
    } else if (entry.kind === "exemption") {
      const category = entry.exemption_category;
      if (typeof category !== "string" || category.length === 0) {
        badEntries.push(`bad_entry:${index}`);
        return;
      }
      if (categories.has(category)) {
        verifiedCategory ??= category;
      } else {
        unknownCategories.add(category);
      }
    } else {
      badEntries.push(`bad_entry:${index}`);
    }
  });

  // The state's own record wins: it is the authority on what it has on file.
  const onFile = state.exemption_on_file;
  /** @type {string | undefined} */
  let exemptionCategory;
  if (typeof onFile === "string" && onFile.length > 0) {
    exemptionCategory = onFile;
  } else {
    exemptionCategory = verifiedCategory;
    if (onFile !== undefined && onFile !== null) {
      badInput.push("bad_input:exemption_on_file_not_string");
    }
  }
  const exemption = exemptionCategory === undefined ? { applies: false } : { applies: true, category: exemptionCategory };

  const income = state.income_monthly;
  const incomeAlternative =
    bundle.income_alternative !== null &&
    typeof income === "number" &&
    Number.isFinite(income) &&
    income >= bundle.income_alternative.monthly_threshold;

  const requirement = bundle.requirement_hours_per_month;
  const hoursMet = hoursTotal >= requirement;
  const met = exemption.applies || incomeAlternative || hoursMet;
  const shortfall = met ? 0 : requirement - hoursTotal;

  /** @type {string[]} */
  const reasons = [];
  if (exemptionCategory !== undefined) {
    reasons.push(`exemption:${exemptionCategory}`);
  }
  if (incomeAlternative) {
    reasons.push("income_threshold_met");
  }
  if (hoursMet) {
    reasons.push("hours_met");
  } else if (!met) {
    reasons.push(`hours_short:${shortfall}`);
  }
  for (const type of sorted(hoursByType.keys())) {
    const total = hoursByType.get(type) ?? 0;
    if (total > 0) {
      reasons.push(`hours_by_type:${type}=${total}`);
    }
  }
  for (const type of sorted(unknownTypes)) {
    reasons.push(`unknown_activity_type:${type}`);
  }
  for (const category of sorted(unknownCategories)) {
    reasons.push(`unknown_exemption_category:${category}`);
  }
  reasons.push(...badEntries, ...badInput);

  return { met, hours_total: hoursTotal, shortfall, exemption, income_alternative: incomeAlternative, reasons };
}
