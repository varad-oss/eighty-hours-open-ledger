// The caseworker desk: a whole report at once. It reads the codes, shows each statement's result with its checks, and one
// total. Rules and privacy are those of the one-statement page (verify.js, verify-core.js, desk-memory.js). A link may
// carry the codes after the # sign; they are read here and never sent, stored or logged.
import { seal } from "./design/seal.js";
import { countStatement, forgetAll } from "./desk-memory.js";
import { MAX_CODES, checkReport, monthName, readCodes, totalInWords } from "./desk-core.js";
import { fetchPublicJson } from "./ledger/anchors.js";
import { renderChecked } from "./verify-ui.js";

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const caseInput = /** @type {HTMLInputElement} */ ($("case-ref"));
const codes = /** @type {HTMLTextAreaElement} */ ($("codes"));
const file = /** @type {HTMLInputElement} */ ($("file"));
const checkButton = /** @type {HTMLButtonElement} */ ($("check"));
const countButton = /** @type {HTMLButtonElement} */ ($("count"));
const MAX_FILE = 2_000_000;

/** What is on the screen now: the report's codes, the case and the results. */
let shown = /** @type {{ caseRef: string, fragments: string[], items: import("./desk-core.js").DeskItem[] } | null} */ (null);
/** Counts changes, so that an answer for an older report is dropped. */
let turn = 0;

/** @param {string} tag @param {string} [name] @param {string} [text] @returns {HTMLElement} */
function el(tag, name, text) {
  const node = document.createElement(tag);
  if (name) node.className = name;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Say how many codes were found; an edit takes the old result off the screen. */
function changed() {
  turn += 1;
  shown = null;
  $("desk-result").hidden = true;
  $("form-error").hidden = true;
  checkButton.disabled = false;
  checkButton.textContent = "Check the report";
  const n = readCodes(codes.value).length;
  $("no-report").hidden = n > 0;
  $("codes-found").textContent = n === 0 ? (codes.value.trim() === "" ? "No codes yet." : "No code found in this text.") : `${n} ${n === 1 ? "code" : "codes"} found.${n > MAX_CODES ? ` Only the first ${MAX_CODES} are checked.` : ""}`;
}

/** @param {string} text @param {HTMLElement} [field] */
function problem(text, field) {
  $("form-error").textContent = text;
  $("form-error").hidden = false;
  field?.focus();
}

/** @param {import("./desk-core.js").DeskItem} item @returns {HTMLElement} One statement's card. */
function card(item) {
  const box = el("li", `result ${item.ok ? "cert stamped" : "panel"}`);
  box.dataset.state = item.view?.state ?? "error";
  if (item.result.state !== "checked" || item.view === null) {
    box.append(el("h3", undefined, "A code that could not be checked"), el("p", "result-line", item.result.state === "error" ? item.result.message : ""));
    return box;
  }
  const { attestation } = item.result.bundle;
  const value = (/** @type {string} */ label) => item.result.state === "checked" ? (item.result.claim.find((r) => r.label === label)?.value ?? "") : "";
  const words = el("div");
  words.append(el("h3", undefined, value("Organization")), el("p", "quiet", value("Contact")));
  const amount = el("p", "result-hours", value("Hours") || "Exempt");
  if (value("Hours")) amount.append(el("small", undefined, "hours"));
  words.append(amount);
  const top = el("div", "result-top");
  top.append(words);
  if (item.signed) top.append(seal(String(item.result.bundle.sig), { small: true }));
  const line = el("p", "result-line", item.ok ? "Counts. Every check passed." : item.view.headline);
  const details = document.createElement("details");
  const checks = el("ol", "checks ticks-in");
  const list = el("dl");
  const claim = el("div", "claim");
  claim.append(list);
  renderChecked(document, { summary: el("div"), headline: el("p"), checks, claimBox: claim, claimList: list }, item.view, item.result.claim);
  details.append(el("summary", undefined, "Checks and details"), checks, claim);
  const month = /^\d{4}-\d{2}/.exec(String(attestation?.period?.start))?.[0];
  box.append(top, el("p", "quiet", month ? monthName(month) : ""), line, details);
  return box;
}

/** @returns {Promise<number | null>} The hours the published rule asks for, or null when it cannot be read. */
async function required() {
  try {
    const hours = (await fetchPublicJson(new URL("rules/medicaid-ce.json", document.baseURI).href)).requirement_hours_per_month;
    return Number.isSafeInteger(hours) ? hours : null;
  } catch {
    return null;
  }
}

const verify = (/** @type {string[]} */ fragments, /** @type {string} */ caseRef) => checkReport({ fragments, caseRef, pageOrigin: location.origin, fetchJson: fetchPublicJson, now: new Date() });

async function check() {
  const fragments = readCodes(codes.value);
  const caseRef = caseInput.value.trim();
  $("form-error").hidden = true;
  if (caseRef === "") return problem("Type the case reference printed on the form.", caseInput);
  if (fragments.length === 0) return problem("Add at least one code from the report.", codes);
  const mine = ++turn;
  checkButton.disabled = true;
  checkButton.textContent = "Checking…";
  const [{ items, total }, hours] = await Promise.all([verify(fragments, caseRef), required()]);
  if (mine !== turn) return;
  checkButton.disabled = false;
  checkButton.textContent = "Check the report";
  shown = { caseRef, fragments, items };
  const words = totalInWords(total, hours);
  $("total").textContent = words.headline;
  $("total-note").textContent = words.note;
  $("results").replaceChildren(...items.map(card));
  $("count-out").replaceChildren();
  countButton.disabled = !items.some((i) => i.ok);
  $("desk-result").hidden = false;
  $("total").focus({ preventScroll: true });
  $("desk-result").scrollIntoView({ block: "start" });
}

/** Count every confirmed statement for this case, after checking the organizations' logs once more. */
async function count() {
  if (shown === null) return;
  const { caseRef, fragments } = shown;
  const mine = turn;
  countButton.disabled = true;
  const { items } = await verify(fragments, caseRef);
  if (mine !== turn) return;
  /** @type {HTMLElement[]} */
  const lines = [];
  for (const item of items) {
    if (item.result.state !== "checked") continue;
    const name = item.result.claim.find((r) => r.label === "Organization")?.value ?? "";
    const text = item.ok ? (await countStatement(localStorage, item.result, caseRef)).text : "Not counted. It did not pass the checks.";
    lines.push(el("li", undefined, `${name}: ${text}`));
  }
  if (mine === turn) $("count-out").replaceChildren(...lines);
}

checkButton.addEventListener("click", () => void check());
countButton.addEventListener("click", () => void count());
caseInput.addEventListener("input", changed);
caseInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") void check();
});
codes.addEventListener("input", changed);
file.addEventListener("change", async () => {
  const chosen = file.files?.[0];
  if (chosen === undefined) return;
  if (chosen.size > MAX_FILE) return problem("This file is too large to be a form from Hours Wallet.");
  const found = readCodes(await chosen.text());
  codes.value = found.map((f) => `${location.origin}/verify.html#${f}`).join("\n");
  changed();
  if (found.length === 0) problem("This file holds no codes. Use the form downloaded from Hours Wallet, or scan the codes.");
});
$("clear").addEventListener("click", () => {
  caseInput.value = "";
  codes.value = "";
  file.value = "";
  changed();
  caseInput.focus();
});
$("forget").addEventListener("click", () => {
  $("forgotten").textContent = forgetAll(localStorage);
});
document.querySelector(".skip")?.addEventListener("click", (event) => {
  event.preventDefault();
  $("main").focus();
});

const linked = readCodes(`desk.html${location.hash}`);
if (linked.length > 0) {
  codes.value = linked.map((f) => `${location.origin}/verify.html#${f}`).join("\n");
  // The codes are in the box now: take them out of the address bar, so that they do not stay in the history.
  history.replaceState(null, "", location.pathname);
}
changed();
