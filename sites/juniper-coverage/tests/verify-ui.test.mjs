// The verify page's DOM code with a recording DOM: every value is set as text, nothing is parsed as
// HTML, only a short list of tags is ever created, and a hostile reason or claim cannot add markup.
import assert from "node:assert/strict";
import test from "node:test";

import { describeClaim, describeVerdict } from "@ohl/ledger/verdict-view";

const { renderChecked, renderMessage } = await import("../verify-ui.js");

const ALLOWED_TAGS = new Set(["p", "ol", "ul", "li", "span", "code", "dl", "dt", "dd", "div", "strong"]);

class FakeNode {
  /** @param {string} tag */
  constructor(tag) {
    this.tag = tag;
    /** @type {any[]} */
    this.children = [];
    /** @type {Record<string, string>} */
    this.attrs = {};
    this.text = "";
  }
  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set innerHTML(_) {
    throw new Error("innerHTML was assigned");
  }
  set outerHTML(_) {
    throw new Error("outerHTML was assigned");
  }
  insertAdjacentHTML() {
    throw new Error("insertAdjacentHTML was called");
  }
  /** @param {string} name @param {string} value */
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  /** @param {string} name */
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  /** @param {string} name */
  removeAttribute(name) {
    delete this.attrs[name];
  }
  /** @param {...any} nodes */
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof FakeNode, "only nodes are appended (a string would be fine, but this code uses elements)");
      this.children.push(node);
    }
  }
  /** @param {...any} nodes */
  replaceChildren(...nodes) {
    this.text = "";
    this.children = [];
    this.append(...nodes);
  }
}

const created = new Set();
const doc = {
  /** @param {string} tag */
  createElement(tag) {
    created.add(tag);
    return new FakeNode(tag);
  },
};

const makeEls = () => ({ summary: new FakeNode("section"), headline: new FakeNode("p"), note: new FakeNode("p"), checks: new FakeNode("ol"), claimBox: new FakeNode("div"), claimList: new FakeNode("dl") });

/** @param {FakeNode} node @param {(n: FakeNode) => void} fn */
function walk(node, fn) {
  fn(node);
  node.children.forEach((c) => walk(c, fn));
}

const IDS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"];
const okVerdict = () => ({ ok: true, version: "2.1", checks: IDS.map((id) => ({ id, ok: true })) });

test("a passing view is shown with a green state, the headline, every check id and a mark that is not colour alone", () => {
  const els = makeEls();
  renderChecked(doc, els, describeVerdict(okVerdict(), "match"), describeClaim({ kind: "hours" }, "Northgate"));
  assert.equal(els.summary.getAttribute("data-state"), "pass");
  assert.match(els.headline.textContent, /Confirmed/);
  assert.equal(els.checks.children.length, 9);
  assert.deepEqual(els.checks.children.map((li) => li.getAttribute("data-check")), [...IDS, "subject_binding"]);
  for (const li of els.checks.children) {
    assert.equal(li.getAttribute("data-ok"), "true");
    assert.match(li.textContent, /✓/);
    assert.match(li.textContent, /passed/);
  }
  assert.match(els.checks.children[0].textContent, /signature/);
});

test("a failing view is red, names the failing id and gives the fixed reason", () => {
  const verdict = okVerdict();
  verdict.ok = false;
  verdict.checks[0] = /** @type {any} */ ({ id: "signature", ok: false, reason: "bad_signature" });
  const els = makeEls();
  renderChecked(doc, els, describeVerdict(verdict, "match"), []);
  assert.equal(els.summary.getAttribute("data-state"), "fail");
  assert.match(els.headline.textContent, /Failed: signature/);
  const row = els.checks.children[0];
  assert.equal(row.getAttribute("data-ok"), "false");
  assert.match(row.textContent, /✗/);
  assert.match(row.textContent, /failed/);
  assert.match(row.textContent, /does not match the statement/);
});

test("pending: the case reference row is waiting and the summary is neither green nor red", () => {
  const els = makeEls();
  renderChecked(doc, els, describeVerdict(okVerdict(), "pending"), []);
  assert.equal(els.summary.getAttribute("data-state"), "pending");
  const last = els.checks.children.at(-1);
  assert.equal(last.getAttribute("data-ok"), "pending");
  assert.match(last.textContent, /waiting/);
});

test("a hostile reason and a hostile claim become text only: no markup, no new tag, no innerHTML", () => {
  const verdict = okVerdict();
  verdict.ok = false;
  verdict.checks[1] = /** @type {any} */ ({ id: "binding", ok: false, reason: '<img src=x onerror="alert(1)">,needs_2_vouchers' });
  const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const claim = describeClaim({ kind: "hours", activity_type: hostile, hours: hostile, ein: hostile, issuer_origin: hostile, point_of_contact: { name: hostile, phone: hostile }, period: { start: hostile, end: hostile } }, hostile);
  const els = makeEls();
  created.clear();
  renderChecked(doc, els, describeVerdict(verdict, "match"), claim);
  for (const tag of created) {
    assert.ok(ALLOWED_TAGS.has(tag), `created <${tag}>`);
  }
  let dump = "";
  walk(els.summary, (n) => (dump += `${n.tag}|${JSON.stringify(n.attrs)}|`));
  walk(els.checks, (n) => (dump += `${n.tag}|${JSON.stringify(n.attrs)}|`));
  walk(els.claimList, (n) => (dump += `${n.tag}|${JSON.stringify(n.attrs)}|`));
  assert.ok(!/onerror|<img|<script/.test(els.checks.textContent.replace(/\s+/g, " ")), "a hostile reason reached the checks");
  assert.ok(!dump.includes("onerror"), "markup reached an attribute");
  // The claim text is shown, as text, shortened by describeClaim.
  assert.ok(els.claimList.textContent.includes("<img"), "the claim is shown literally, as text");
  assert.equal(els.claimBox.getAttribute("data-trust"), "unconfirmed");
});

test("a claim is labelled as unconfirmed unless the summary passed", () => {
  const pass = makeEls();
  renderChecked(doc, pass, describeVerdict(okVerdict(), "match"), describeClaim({ kind: "hours" }, "N"));
  assert.equal(pass.claimBox.getAttribute("data-trust"), "confirmed");
  const pending = makeEls();
  renderChecked(doc, pending, describeVerdict(okVerdict(), "pending"), describeClaim({ kind: "hours" }, "N"));
  assert.equal(pending.claimBox.getAttribute("data-trust"), "unconfirmed");
});

// The page checks one statement per scan and remembers nothing, so it cannot fail a reused statement.
// It must not claim that it checked.
test("on a single scan, reuse is shown as not checked, and nothing claims that eight checks passed", () => {
  for (const subject of /** @type {const} */ (["match", "pending"])) {
    const view = describeVerdict(okVerdict(), subject, { singleScan: true });
    const els = makeEls();
    renderChecked(doc, els, view, []);
    assert.equal(els.summary.getAttribute("data-state"), subject === "match" ? "pass" : "pending");
    assert.doesNotMatch(els.headline.textContent, /eight checks passed/i);
    assert.match(els.headline.textContent, /reuse is not checked/i);
    const row = (/** @type {string} */ id) => els.checks.children.find((li) => li.getAttribute("data-check") === id);
    assert.equal(row("replay").getAttribute("data-ok"), "not_checked");
    assert.match(row("replay").textContent, /not checked/);
    assert.match(row("replay").textContent, /shown before\. Counting it/);
    assert.doesNotMatch(row("replay").textContent, /passed|Not used before/);
    assert.equal(row("plausibility").getAttribute("data-ok"), "true");
    assert.match(row("plausibility").textContent, /only this statement/i);
  }
  // A replay the verifier did report is still shown as a failure.
  const verdict = okVerdict();
  verdict.ok = false;
  verdict.checks[6] = /** @type {any} */ ({ id: "replay", ok: false, reason: "nonce_replayed" });
  const view = describeVerdict(verdict, "match", { singleScan: true });
  assert.equal(view.state, "fail");
  assert.equal(view.rows[6].ok, false);
});

test("renderMessage shows a fixed message with its own state and clears the old result", () => {
  const els = makeEls();
  renderChecked(doc, els, describeVerdict(okVerdict(), "match"), describeClaim({ kind: "hours" }, "N"));
  renderMessage(doc, els, "error", "Nothing can be confirmed.");
  assert.equal(els.summary.getAttribute("data-state"), "error");
  assert.equal(els.headline.textContent, "Nothing can be confirmed.");
  assert.equal(els.checks.children.length, 0);
  assert.equal(els.claimList.children.length, 0);
  assert.equal(els.claimBox.getAttribute("data-trust"), "none");
  assert.throws(() => renderMessage(doc, els, "<x>", "t"), TypeError);
});

/** @returns {any} The verdict of a genuine statement that a newer one for the month has replaced. */
const replacedVerdict = () => ({
  ok: false,
  version: "2.1",
  checks: IDS.map((id) => {
    const failed = { log_inclusion: "superseded", capacity_issuer: "skipped:log_inclusion", capacity_umbrella: "skipped:capacity_issuer" }[id];
    return failed === undefined ? { id, ok: true } : { id, ok: false, reason: failed };
  }),
});

test("a replaced statement is its own amber result: nothing is marked failed, and the checks that could not run say so", () => {
  const els = makeEls();
  renderChecked(doc, els, describeVerdict(replacedVerdict(), "match"), describeClaim({ kind: "hours" }, "Northgate"));
  assert.equal(els.summary.getAttribute("data-state"), "superseded");
  assert.equal(els.headline.textContent, "Signed and registered, but a newer statement for this month exists. Ask the member for the new one.");
  const byId = Object.fromEntries(els.checks.children.map((li) => [li.getAttribute("data-check"), li]));
  assert.equal(byId.log_inclusion.getAttribute("data-ok"), "replaced");
  assert.match(byId.log_inclusion.textContent, /replaced/);
  assert.equal(byId.capacity_issuer.getAttribute("data-ok"), "not_run");
  assert.match(byId.capacity_umbrella.textContent, /not run/);
  for (const li of els.checks.children) {
    assert.notEqual(li.getAttribute("data-ok"), "false");
    assert.doesNotMatch(li.textContent, /failed|✗/);
  }
  assert.equal(els.claimBox.getAttribute("data-trust"), "unconfirmed", "it does not count");
  assert.equal(els.note.textContent, "");
  assert.equal(els.note.getAttribute("hidden"), "");
});

test("a passing statement that replaced earlier ones says how many in one line, and the line goes away with the next result", () => {
  const els = makeEls();
  renderChecked(doc, els, describeVerdict({ ...okVerdict(), replaces: 2 }, "match"), []);
  assert.equal(els.note.textContent, "This replaces 2 earlier statements for the same volunteer and month.");
  assert.equal(els.note.getAttribute("hidden"), null);
  renderChecked(doc, els, describeVerdict(okVerdict(), "match"), []);
  assert.equal(els.note.textContent, "");
  assert.equal(els.note.getAttribute("hidden"), "");
  renderChecked(doc, els, describeVerdict({ ...okVerdict(), replaces: 1 }, "match"), []);
  renderMessage(doc, els, "working", "Checking the statement…");
  assert.equal(els.note.textContent, "");
  assert.equal(els.note.getAttribute("hidden"), "");
});
