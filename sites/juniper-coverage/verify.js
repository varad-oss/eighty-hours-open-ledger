// The caseworker verify page: read the statement from the link's fragment, check it, show the result.
//
// The fragment is read here once and handed to `runVerification`. It is never used to build a URL,
// stored, logged or sent anywhere. The case reference is typed by the caseworker, trimmed, checked
// locally and shown only as a yes or no. All text is set with textContent (see verify-ui.js).
//
// What this page does not do, stated plainly (the page says the same, and `singleScan` keeps the result honest):
// * The eight checks see ONE statement per scan (plausibility sees priorHours = 0). Adding up hours and refusing hours
//   used before happen only when the caseworker presses "Count", and only in this browser (desk-memory.js).
// * The issuer did not check the case reference against the volunteer: a match shows which reference the
//   statement was made for, not whose hours they are.
// * The issuer's published log is what is believed, but no monitor keeps earlier copies: an issuer that
//   shows different logs to different people is not caught, and neither are false hours within the
//   vouched capacity.
// * It decides nothing about eligibility. A green result is evidence for a caseworker to weigh.
// * The shared ledger code (binding.js) counts a signer's key once even when pinned under two ids. That
//   is stricter than the frozen v1 verifier's source, which is untouched.

import { fetchPublicJson } from "./ledger/anchors.js";
import { describeVerdict } from "./ledger/verdict-view.js";
import { countStatement, forgetAll } from "./desk-memory.js";
import { DRILL, runCapacityDrill } from "./drill.js";
import { createLatestGate, matchCase, runVerification } from "./verify-core.js";
import { renderChecked, renderMessage } from "./verify-ui.js";

const slots = {
  summary: /** @type {HTMLElement} */ (document.querySelector("#summary")),
  headline: /** @type {HTMLElement} */ (document.querySelector("#headline")),
  note: /** @type {HTMLElement} */ (document.querySelector("#result-note")),
  checks: /** @type {HTMLElement} */ (document.querySelector("#checks")),
  claimBox: /** @type {HTMLElement} */ (document.querySelector("#claim-box")),
  claimList: /** @type {HTMLElement} */ (document.querySelector("#claim")),
};
/** The drill has its own slots: nothing it shows can be mistaken for the scanned statement's result. */
const drillSlots = {
  summary: /** @type {HTMLElement} */ (document.querySelector("#drill-summary")),
  headline: /** @type {HTMLElement} */ (document.querySelector("#drill-headline")),
  checks: /** @type {HTMLElement} */ (document.querySelector("#drill-checks")),
  claimBox: /** @type {HTMLElement} */ (document.querySelector("#drill-claim-box")),
  claimList: /** @type {HTMLElement} */ (document.querySelector("#drill-claim")),
};
const caseInput = /** @type {HTMLInputElement} */ (document.querySelector("#case-ref"));
const caseButton = /** @type {HTMLButtonElement} */ (document.querySelector("#check-case"));
const countButton = /** @type {HTMLButtonElement} */ (document.querySelector("#count"));
const countOut = /** @type {HTMLElement} */ (document.querySelector("#count-out"));
const main = /** @type {HTMLElement} */ (document.querySelector("#main"));

/** The checks see one statement at a time (verdict-view.js). */
const ONE_SCAN = Object.freeze({ singleScan: true });

/** The latest verification, once it has finished; null while working or after an error. */
let current = /** @type {import("./verify-core.js").VerificationResult | null} */ (null);
/** Counts statement loads, so an answer that arrives after a newer fragment replaced it is dropped. */
let generation = 0;
/** Lets only the newest case check show its answer, and lets an edit void one that is running. */
const caseGate = createLatestGate();

/**
 * Nothing can be counted until the whole result is confirmed again.
 *
 * @returns {void}
 */
function clearCount() {
  countButton.disabled = true;
  countOut.textContent = "";
}

/**
 * Show the current result without any case match: the member row waits and the summary is not green.
 *
 * @returns {void}
 */
function showPending() {
  clearCount();
  if (current !== null && current.state === "checked") {
    renderChecked(document, slots, describeVerdict(current.verdict, "pending", ONE_SCAN), current.claim);
  }
}

/**
 * Show the current result with the current case reference. An older check that finishes after a newer one
 * started, or after the text was edited, shows nothing.
 *
 * @returns {Promise<void>} Resolves when the page is updated.
 */
async function show() {
  if (current === null || current.state !== "checked") {
    return;
  }
  const result = current;
  const ticket = caseGate.next();
  const subject = await matchCase(result.parsed, caseInput.value);
  if (current === result && caseGate.isCurrent(ticket)) {
    const view = describeVerdict(result.verdict, subject, ONE_SCAN);
    renderChecked(document, slots, view, result.claim);
    clearCount();
    countButton.disabled = view.state !== "pass";
  }
}

/**
 * Count the confirmed statement for the case reference that matched, and say what this browser has counted.
 *
 * @returns {Promise<void>} Resolves when the line is shown.
 */
async function count() {
  if (current === null || current.state !== "checked" || countButton.disabled) {
    return;
  }
  const result = current;
  countButton.disabled = true;
  const caseRef = caseInput.value.trim();
  // The page may have been open for a while: the log is read again, so a statement replaced since is not counted.
  const now = await check();
  const text = now.state === "checked" && now.verdict.ok ? (await countStatement(localStorage, now, caseRef)).text : "Not counted. The statement did not pass when it was checked again. Reload this page to see why.";
  if (current === result && caseInput.value.trim() === caseRef) {
    countOut.textContent = text;
  }
}

/** @returns {Promise<import("./verify-core.js").VerificationResult>} The statement in the link, checked against the issuer's log as it is now. */
async function check() {
  return runVerification({
    fragment: location.hash.slice(1),
    pageOrigin: location.origin,
    fetchJson: fetchPublicJson,
    now: new Date(),
    seenNonces: new Set(),
  });
}

/**
 * Check the statement in the link and show the result.
 *
 * @returns {Promise<void>} Resolves when the page shows the result.
 */
async function load() {
  const mine = ++generation;
  current = null;
  caseGate.invalidate();
  caseInput.value = "";
  clearCount();
  renderMessage(document, slots, "working", "Checking the statement…");
  const result = await check();
  if (mine !== generation) {
    return;
  }
  if (result.state === "error") {
    renderMessage(document, slots, result.code === "no_fragment" ? "empty" : "error", result.message);
    return;
  }
  current = result;
  await show();
}

/**
 * Run the capacity drill and show its verdict in the drill's own section (drill.js).
 *
 * @returns {Promise<void>} Resolves when the section is updated.
 */
async function showDrill() {
  renderMessage(document, drillSlots, "working", "Building the test organization and checking it…");
  try {
    const drill = await runCapacityDrill({ now: new Date() });
    const subject = await matchCase(/** @type {any} */ (drill), DRILL.caseRef);
    renderChecked(document, drillSlots, describeVerdict(drill.verdict, subject, ONE_SCAN), drill.claim);
  } catch {
    renderMessage(document, drillSlots, "error", "The drill could not run in this browser.");
  }
}

document.querySelector("#run-drill")?.addEventListener("click", () => void showDrill());
caseButton.addEventListener("click", () => void show());
countButton.addEventListener("click", () => void count());
document.querySelector("#forget")?.addEventListener("click", () => {
  countOut.textContent = forgetAll(localStorage);
});
caseInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    void show();
  }
});
// Any edit clears a green result at once: what is shown must never describe text that is no longer there.
caseInput.addEventListener("input", () => {
  caseGate.invalidate();
  showPending();
});
// The skip link must not change the hash: the hash IS the scanned statement. Move focus instead.
document.querySelector(".skip")?.addEventListener("click", (event) => {
  event.preventDefault();
  main.focus();
});
window.addEventListener("hashchange", () => {
  const name = location.hash.slice(1);
  // A hash that names an element of this page is a jump inside the page, not a new statement.
  if (name !== "" && document.getElementById(name) !== null) {
    return;
  }
  void load();
});
await load();
