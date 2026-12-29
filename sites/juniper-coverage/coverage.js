// The facts this site publishes about the Juniper Coverage Office.
//
// Everything here is FICTIONAL demo data: the State of Juniper, its office, its rules and its
// organizations are invented. index.html shows the same facts as plain HTML, so the page works with
// no script; the tests check that the page, this module, the published rules bundle and the trust
// anchors agree. The assistant reads these facts through the one read action, get_coverage_info
// (site-actions.js). Nothing in this module changes anything, looks up anyone or decides anything:
// the rules run in the member's own browser (Hours Wallet) and the caseworker's check runs in the
// verify page, both from the published files.

import { CHECK_ORDER, checkLabel } from "./ledger/verdict-view.js";

/**
 * Plain words for each activity type the rules bundle counts. The tests check that these ids are
 * exactly the bundle's `counted_activity_types`, in order.
 *
 * @type {ReadonlyArray<Readonly<{ id: string, label: string }>>}
 */
export const ACTIVITY_TYPES = Object.freeze([
  Object.freeze({ id: "work", label: "Work: a job, self-employment or gig work" }),
  Object.freeze({ id: "community_service", label: "Community service: volunteering for an organization" }),
  Object.freeze({ id: "work_program", label: "A work program" }),
  Object.freeze({ id: "education_half_time", label: "School at least half time" }),
]);

/**
 * Plain words for each exemption category. The tests check that these ids are exactly the bundle's
 * `exemption_categories`, in order.
 *
 * @type {ReadonlyArray<Readonly<{ id: string, label: string }>>}
 */
export const EXEMPTION_CATEGORIES = Object.freeze([
  Object.freeze({ id: "medically_frail", label: "Medically frail" }),
  Object.freeze({ id: "caregiver_of_young_child", label: "Caregiver of a young child" }),
  Object.freeze({ id: "pregnant_or_postpartum", label: "Pregnant or postpartum" }),
  Object.freeze({ id: "in_treatment_program", label: "In a treatment program" }),
  Object.freeze({ id: "other_statutory", label: "Another statutory category" }),
]);

/** The Medicaid rules as the published bundle states them (tests compare this with `rules/medicaid-ce.json`). */
export const MEDICAID = Object.freeze({
  name: "Medicaid community engagement (fictional state Juniper)",
  version: "2026-11-19",
  hoursPerMonth: 80,
  income: Object.freeze({ hourlyRate: 7.25, hours: 80, monthlyThreshold: 580 }),
  evidence: Object.freeze({ selfAttestationAllowedThrough: "2027-12-31", documentationRequiredFrom: "2028-01-01" }),
});

/** The verifier's eight checks, with the page's fixed words for each. */
export const VERIFICATION_CHECKS = Object.freeze(
  CHECK_ORDER.map((id) => {
    // The verify page sees one statement and keeps nothing, so two checks claim less here than their names.
    const label = id === "replay" ? "Reuse (not checked on one scan)" : id === "plausibility" ? "Hours within the monthly limit (this statement only)" : checkLabel(id);
    return Object.freeze({ id, label });
  }),
);

/** How a caseworker verifies a form, step by step. */
export const VERIFICATION_STEPS = Object.freeze([
  "The member's form carries one QR code for each organization's statement. Scan them all at the caseworker desk, or scan one with a phone to check that one alone.",
  "The statement travels in the part of the link after the # sign, which a browser never sends to any website.",
  "The page checks each statement in your own browser, against Juniper's list of trusted organizations, and shows each of the eight checks.",
  "The case reference comes from the form. A statement holds only a scrambled form of it, so a match shows it was made for that reference. The organization did not check the reference against the volunteer.",
  "A confirmed result means a recognized organization signed the statement and it is current in its published log. Nothing is kept unless you count it. It is evidence for you to weigh, not a decision about eligibility.",
]);

/** What the verify page asks for over the network, and what it never sends. */
export const VERIFICATION_PRIVACY = Object.freeze({
  asks: [
    "Juniper's list of trusted organizations, from this website.",
    "The public key and published log of organizations on that list, from those organizations' own websites.",
  ],
  neverSends: [
    "the statement or anything from the link after the # sign",
    "the case reference you type",
    "cookies, analytics or any stored data",
  ],
});

/**
 * The voucher signers Juniper pins. Trust is two independent signers from this list; a website cannot
 * add itself. The tests check this list against the published anchors.
 *
 * @type {ReadonlyArray<Readonly<{ id: string, name: string, role: string }>>}
 */
export const TRUSTED_SIGNERS = Object.freeze([
  Object.freeze({ id: "state-coverage-office", name: "Juniper Coverage Office provider registry (fictional)", role: "The state's own registry of nonprofit and provider organizations." }),
  Object.freeze({ id: "primary-care-association", name: "Juniper Primary Care Association (fictional)", role: "A network of community health centers; vouches for clinics." }),
  Object.freeze({ id: "tri-river-food", name: "Tri-River Food Network (fictional)", role: "A regional food bank; states how many volunteer hours its member sites can host." }),
]);

/**
 * The organizations Juniper recognizes. The tests check this list against the published anchors.
 *
 * @type {ReadonlyArray<Readonly<{ network: string, name: string, ein: string, role: string }>>}
 */
export const RECOGNIZED_ORGANIZATIONS = Object.freeze([
  Object.freeze({ network: "northgate_pantry", name: "Northgate Community Pantry (fictional)", ein: "99-1000001", role: "A food pantry that confirms volunteer hours." }),
  Object.freeze({ network: "riverside_kitchen", name: "Riverside Community Kitchen (fictional)", ein: "99-1000002", role: "A community kitchen that confirms volunteer hours." }),
  Object.freeze({ network: "riverbend_health", name: "Riverbend Care Clinic (fictional)", ein: "99-1000003", role: "A clinic that confirms one exemption category." }),
]);

/** What this site and its assistant cannot do. */
export const LIMITS = Object.freeze([
  "This website and its assistant cannot look up, decide or change anyone's eligibility, case, coverage or exemption, and cannot accept documents.",
  "The rules are applied on the member's own device by Hours Wallet. This site publishes the rules and the form; it does not run them for anyone.",
  "A caseworker's check cannot tell that a statement was shown before, that its hours are false but within the vouched capacity, or whose case reference was given. It does not decide a case.",
  "The state's records lookup is a separate service that Hours Wallet calls with a case reference. This website and its assistant never see a case.",
]);

/**
 * @param {string} baseUrl - The site's base URL, with a trailing slash.
 * @param {string} path - A path inside the site.
 * @returns {string} The absolute URL.
 */
function at(baseUrl, path) {
  return new URL(path, baseUrl).href;
}

/**
 * Read the facts. Pure: it changes nothing and returns fresh plain data on every call.
 *
 * @param {Record<string, unknown>} args - The action's arguments, which are empty.
 * @param {string} baseUrl - The site's base URL, such as "https://juniper-coverage.pages.dev/".
 * @returns {Record<string, unknown>} The facts, or `{ok: false, reason}` when given arguments.
 */
export function getCoverageInfo(args, baseUrl) {
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length > 0) {
    return { ok: false, reason: "This action takes no arguments." };
  }
  return structuredClone({
    ok: true,
    fictional: "The State of Juniper and everything on this site are fictional demo data.",
    office: {
      name: "Juniper Coverage Office",
      state: "State of Juniper (fictional)",
      networkName: "juniper_coverage",
      pageUrl: baseUrl,
      promise: "The rules are published, and your own device runs them.",
    },
    medicaid: {
      name: MEDICAID.name,
      version: MEDICAID.version,
      hoursPerMonth: MEDICAID.hoursPerMonth,
      countedActivities: ACTIVITY_TYPES,
      exemptionCategories: EXEMPTION_CATEGORIES,
      incomeAlternative: { hourlyRate: MEDICAID.income.hourlyRate, hours: MEDICAID.income.hours, monthlyThreshold: MEDICAID.income.monthlyThreshold },
      evidenceStandard: { ...MEDICAID.evidence },
      rulesUrl: at(baseUrl, "rules/medicaid-ce.json"),
    },
    snap: { status: "stub", note: "SNAP rules are a placeholder: no SNAP evaluation is offered yet.", rulesUrl: at(baseUrl, "rules/snap-abawd.json") },
    form: { name: "Community Engagement Report", url: at(baseUrl, "forms/community-engagement-report.html"), note: "The state's own form. Hours Wallet fills it in on the member's device and adds one QR code for each statement." },
    verification: {
      url: at(baseUrl, "verify.html"),
      checks: VERIFICATION_CHECKS,
      steps: VERIFICATION_STEPS,
      asks: VERIFICATION_PRIVACY.asks,
      neverSends: VERIFICATION_PRIVACY.neverSends,
    },
    trust: {
      rule: "An organization counts only when its registration number is in Juniper's exempt-organization list and at least two independent trusted signers have vouched for its website. A website cannot vouch for itself.",
      signers: TRUSTED_SIGNERS,
      organizations: RECOGNIZED_ORGANIZATIONS,
    },
    limits: LIMITS,
  });
}
