// The facts this site publishes about Riverbend Community Health.
//
// Everything here is FICTIONAL demo data. index.html shows the same facts as plain HTML, so the
// page works with no script; the tests check that the two agree. The assistant reads these facts
// through the one read action, get_clinic_info (site-actions.js). Nothing in this module changes
// anything, and nothing in it is about any patient: the clinic's exemption roster, with its
// private notes, lives with the issuing service and never in this folder.

/**
 * One exemption category the state recognises.
 *
 * @typedef {object} ExemptionCategory
 * @property {string} id - The state's id for the category, as it appears in the rules bundle's `exemption_categories`.
 * @property {string} label - Plain words for a visitor.
 * @property {boolean} clinicConfirms - Whether this clinic can confirm it. The others come from other sources.
 * @property {string} meaning - One plain sentence.
 */

/**
 * The state's exemption categories, in the rules bundle's order. The tests check that this list
 * and the issuer config's allowed list equal the bundle's `exemption_categories`.
 *
 * @type {ReadonlyArray<Readonly<ExemptionCategory>>}
 */
export const EXEMPTION_CATEGORIES = Object.freeze([
  Object.freeze({ id: "medically_frail", label: "Medically frail", clinicConfirms: true, meaning: "A clinician at this clinic has assessed that you are medically frail." }),
  Object.freeze({ id: "caregiver_of_young_child", label: "Caregiver of a young child", clinicConfirms: false, meaning: "Confirmed by the child's records or the state, not by this clinic." }),
  Object.freeze({ id: "pregnant_or_postpartum", label: "Pregnant or postpartum", clinicConfirms: true, meaning: "You are pregnant or recently gave birth, as known to a clinician at this clinic." }),
  Object.freeze({ id: "in_treatment_program", label: "In a treatment program", clinicConfirms: true, meaning: "You are enrolled in a treatment program that this clinic runs or oversees." }),
  Object.freeze({ id: "other_statutory", label: "Another statutory category", clinicConfirms: false, meaning: "Confirmed by the state or another body, not by this clinic." }),
]);

/**
 * How a patient gets an exemption confirmation. Plain steps, no one's data.
 *
 * @type {Readonly<{ steps: string[], shared: string[], neverShared: string[], limits: string[] }>}
 */
export const EXEMPTION_CONFIRMATION = Object.freeze({
  steps: [
    "Ask your clinician or the front desk whether the clinic can confirm an exemption category for you.",
    "If a clinician agrees, the front desk adds you to the clinic's exemption roster with that one category and a date it is valid until.",
    "The front desk gives you an exemption ID and a code.",
    "Open Hours Wallet, choose this clinic and the month, and enter your exemption ID and code. Hours Wallet asks this clinic's issuing service for your signed statement.",
    "If the ID and code match and the roster has an exemption that is still valid for that month, you get a signed statement. Asking again for the same month returns the same statement.",
    "Each statement is also written to the clinic's public log, so anyone holding it can check that the clinic really issued it.",
  ],
  shared: [
    "the exemption category, such as \"medically frail\"",
    "the date the exemption is valid until",
    "the month the statement covers",
    "the clinic's name, EIN and front-desk phone number",
  ],
  neverShared: [
    "your diagnosis or any medical condition",
    "your medical record, visit dates, test results or medicines",
    "any note a clinician made",
    "your name, date of birth or address",
  ],
  limits: [
    "This website and its assistant cannot issue, look up, check or reveal anyone's exemption, record or diagnosis. Hours Wallet makes the request, using the front desk's code.",
    "A code is private to one patient. Never give it to the assistant or to anyone else.",
    "If a code is refused, or no exemption is found for a month, ask the front desk. The issuing service pauses an ID for a while after several wrong codes.",
  ],
});

/**
 * The clinic.
 *
 * @type {Readonly<{ id: string, name: string, networkName: string, kind: string, whatItDoes: string, address: string, ein: string, contact: { name: string, role: string, phone: string }, frontDeskHours: Array<{ days: string, open: string, close: string }>, services: string[], promise: string, declared: string }>}
 */
export const CLINIC = Object.freeze({
  id: "riverbend",
  name: "Riverbend Community Health",
  networkName: "riverbend_health",
  kind: "community health clinic",
  whatItDoes: "A community health clinic that offers primary care, women's health and chronic-care support to neighbours, whatever their coverage. When a clinician agrees, the front desk can also confirm one exemption category for a patient's coverage paperwork, and nothing more.",
  address: "301 Willow Court, Riverbend",
  ein: "99-1000003",
  contact: Object.freeze({ name: "Priya Anand", role: "patient services coordinator", phone: "555-0163" }),
  frontDeskHours: Object.freeze([
    Object.freeze({ days: "Monday to Thursday", open: "08:30", close: "17:00" }),
    Object.freeze({ days: "Friday", open: "08:30", close: "13:00" }),
  ]),
  services: Object.freeze(["Primary care visits", "Women's health and prenatal care", "Chronic-care support", "Treatment-program check-ins"]),
  promise: "We confirm a category, never your diagnosis.",
  declared: "The clinic's issuing service holds a short roster of patients who asked for a confirmation. It is private to the clinic.",
});

/**
 * Deep-copy plain data so a caller can never change this module's own facts.
 *
 * @template T
 * @param {T} value - Plain data.
 * @returns {T} A fresh copy.
 */
function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Read the facts for the assistant.
 *
 * @param {Record<string, unknown>} [args] - The validated arguments. There are none.
 * @param {string} [baseUrl] - The site's own address with a trailing slash, to build the page link.
 * @returns {{ ok: true, fictional: string, clinic: object, exemptions: object } | { ok: false, reason: string, field?: string }} The facts as fresh plain data, or a refusal.
 */
export function getClinicInfo(args = {}, baseUrl = "./") {
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length > 0) {
    return { ok: false, reason: "This action takes no arguments." };
  }
  return {
    ok: true,
    fictional: "Riverbend Community Health is a fictional clinic with made-up demo data. Its people, address, phone numbers and EIN do not belong to any real organization.",
    clinic: {
      name: CLINIC.name,
      networkName: CLINIC.networkName,
      kind: CLINIC.kind,
      whatItDoes: CLINIC.whatItDoes,
      address: CLINIC.address,
      ein: CLINIC.ein,
      frontDesk: copy(CLINIC.contact),
      frontDeskHours: copy(CLINIC.frontDeskHours),
      services: copy(CLINIC.services),
      promise: CLINIC.promise,
      pageUrl: baseUrl,
    },
    exemptions: {
      categories: copy(EXEMPTION_CATEGORIES),
      howItWorks: copy(EXEMPTION_CONFIRMATION.steps),
      statementContains: copy(EXEMPTION_CONFIRMATION.shared),
      neverShared: copy(EXEMPTION_CONFIRMATION.neverShared),
      limits: copy(EXEMPTION_CONFIRMATION.limits),
    },
  };
}
