import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyBundle } from "../src/verify.js";
import { CHECK_ORDER, GENERIC_REASON, checkLabel, cleanText, describeClaim, describeVerdict, reasonCopy } from "../src/verdict-view.js";
import { buildWorld } from "./helpers/world.mjs";

const world = await buildWorld();
const IDS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"];

const okVerdict = () => ({ ok: true, version: "2", checks: IDS.map((id) => ({ id, ok: true })) });
const failing = (id, reason) => {
  const v = okVerdict();
  v.ok = false;
  v.checks = v.checks.map((c) => (c.id === id ? { id, ok: false, reason } : c));
  return v;
};

test("CHECK_ORDER is the verifier's eight ids in its order, each with a fixed label", () => {
  assert.deepEqual([...CHECK_ORDER], IDS);
  for (const id of IDS) {
    assert.match(checkLabel(id), /^[A-Z][A-Za-z ,'-]+$/, id);
  }
  assert.equal(checkLabel("<b>nope</b>"), "Unknown check");
  assert.equal(checkLabel(undefined), "Unknown check");
});

test("a verdict and a matching case reference give a pass naming every check", () => {
  const view = describeVerdict(okVerdict(), "match");
  assert.equal(view.state, "pass");
  assert.deepEqual(view.rows.map((r) => r.id), [...IDS, "subject_binding"]);
  assert.ok(view.rows.every((r) => r.ok === true));
  assert.match(view.headline, /checks passed/i);
  assert.ok(view.rows.every((r) => typeof r.label === "string" && r.label.length > 0));
});

test("without a case reference yet the state is pending, never pass", () => {
  const view = describeVerdict(okVerdict(), "pending");
  assert.equal(view.state, "pending");
  assert.equal(view.rows.at(-1).id, "subject_binding");
  assert.equal(view.rows.at(-1).ok, null);
  assert.match(view.headline, /case reference/i);
});

test("a wrong case reference fails subject_binding and the summary", () => {
  const view = describeVerdict(okVerdict(), "mismatch");
  assert.equal(view.state, "fail");
  assert.equal(view.rows.at(-1).id, "subject_binding");
  assert.equal(view.rows.at(-1).ok, false);
  assert.match(view.headline, /subject_binding/);
});

test("a failed check fails the summary and the headline names its id", () => {
  const view = describeVerdict(failing("signature", "bad_signature"), "match");
  assert.equal(view.state, "fail");
  assert.match(view.headline, /signature/);
  const row = view.rows.find((r) => r.id === "signature");
  assert.equal(row.ok, false);
  assert.deepEqual(row.notes, ["The issuer's signature does not match the statement. It may have been changed."]);
  // A failure outranks a pending case reference.
  assert.equal(describeVerdict(failing("binding", "needs_2_vouchers"), "pending").state, "fail");
});

test("every failing id is named when several fail", () => {
  const v = okVerdict();
  v.ok = false;
  v.checks = v.checks.map((c) => (["binding", "replay"].includes(c.id) ? { id: c.id, ok: false, reason: "nonce_replayed" } : c));
  const view = describeVerdict(v, "match");
  assert.match(view.headline, /binding/);
  assert.match(view.headline, /replay/);
});

test("reasonCopy maps every reason the verifier can produce to fixed copy", async () => {
  const source = await readFile(new URL("../src/verify.js", import.meta.url), "utf8");
  const found = new Set([...source.matchAll(/fail\("([a-z0-9_]+)"\)/g)].map((m) => m[1]));
  for (const extra of ["check_error", "no_umbrella", "n/a_exemption", "skipped:signature", "ein_not_in_registry", "needs_2_vouchers"]) {
    found.add(extra);
  }
  assert.ok(found.size >= 25);
  for (const reason of found) {
    const copy = reasonCopy(reason);
    assert.equal(copy.length, 1, reason);
    assert.notEqual(copy[0], GENERIC_REASON, `${reason} has no fixed copy`);
    assert.doesNotMatch(copy[0], /[<>&"`]/, reason);
    assert.ok(copy[0].length < 200);
  }
});

test("a binding reason that joins several tokens gives one line per known token", () => {
  assert.deepEqual(reasonCopy("ein_not_in_registry,needs_2_vouchers").length, 2);
  assert.deepEqual(reasonCopy("needs_2_vouchers,needs_2_vouchers").length, 1);
});

test("skipped:<id> names the prerequisite only when it is a known check id", () => {
  assert.match(reasonCopy("skipped:signature")[0], /signature|issuer/i);
  assert.deepEqual(reasonCopy("skipped:<img src=x onerror=alert(1)>"), [GENERIC_REASON]);
  assert.deepEqual(reasonCopy("skipped:"), [GENERIC_REASON]);
});

test("hostile reason text is never echoed: only fixed copy comes out", () => {
  const hostile = [
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    "bad_signature<script>",
    "javascript:alert(1)",
    `${"A".repeat(5000)}`,
    "ein_not_in_registry,<b>x</b>",
    "‮evil",
    "../../etc/passwd",
    "constructor",
    "__proto__",
    "toString",
    "",
    null,
    undefined,
    42,
    { reason: "bad_signature" },
  ];
  for (const reason of hostile) {
    const lines = reasonCopy(/** @type {any} */ (reason));
    assert.ok(Array.isArray(lines) && lines.length >= 1 && lines.length <= 5);
    for (const line of lines) {
      assert.ok(typeof line === "string" && line.length < 200);
      assert.doesNotMatch(line, /[<>]/);
      assert.ok(!line.includes("alert") && !line.includes("AAAA") && !line.includes("etc/passwd") && !line.includes("evil"));
    }
  }
  assert.deepEqual(reasonCopy("constructor"), [GENERIC_REASON]);
  assert.deepEqual(reasonCopy("<img src=x onerror=alert(1)>"), [GENERIC_REASON]);
});

test("a hostile reason inside a verdict is rendered as fixed copy in the view model", () => {
  const view = describeVerdict(failing("binding", "<img src=x onerror=alert(1)>"), "match");
  const row = view.rows.find((r) => r.id === "binding");
  assert.deepEqual(row.notes, [GENERIC_REASON]);
  assert.ok(!JSON.stringify(view).includes("onerror"));
});

test("a verdict with unknown or duplicate or missing ids is a failure, with no raw ids", () => {
  const odd = { ok: true, version: "2", checks: [{ id: "<b>x</b>", ok: true }, ...okVerdict().checks.slice(1)] };
  const view = describeVerdict(odd, "match");
  assert.equal(view.state, "fail");
  assert.ok(!JSON.stringify(view).includes("<b>"));
  for (const bad of [null, undefined, {}, { checks: "no" }, { ok: true, checks: [] }, { ok: true, checks: okVerdict().checks.slice(0, 7) }, { ok: true, checks: [...okVerdict().checks, { id: "signature", ok: true }] }]) {
    const v = describeVerdict(/** @type {any} */ (bad), "match");
    assert.equal(v.state, "fail");
    assert.match(v.headline, /could not be read|unexpected/i);
  }
});

test("a check that says ok but whose verdict.ok is false is still a failure (the checks decide)", () => {
  const v = okVerdict();
  v.ok = false;
  assert.equal(describeVerdict(v, "match").state, "fail");
  const w = okVerdict();
  w.checks[0].ok = "yes";
  assert.equal(describeVerdict(/** @type {any} */ (w), "match").state, "fail");
});

test("a bad subject state is a failure, never a pass", () => {
  assert.equal(describeVerdict(okVerdict(), /** @type {any} */ ("whatever")).state, "fail");
});

test("informational reasons on passing checks become notes", () => {
  const v = okVerdict();
  v.checks = v.checks.map((c) => (c.id === "capacity_umbrella" ? { id: c.id, ok: true, reason: "no_umbrella" } : c));
  const row = describeVerdict(v, "match").rows.find((r) => r.id === "capacity_umbrella");
  assert.equal(row.ok, true);
  assert.equal(row.notes.length, 1);
});

test("end to end: a real genuine verdict is a pass and a counterfeit's is a fail with its ids", async () => {
  const genuine = await verifyBundle(await world.bundle("northgate"), world.ctx());
  assert.equal(describeVerdict(genuine, "match").state, "pass");
  const counterfeit = await verifyBundle(await world.bundle("northgate", { vouchers: [] }), world.ctx());
  const view = describeVerdict(counterfeit, "match");
  assert.equal(view.state, "fail");
  assert.match(view.headline, /binding/);
  assert.ok(view.rows.find((r) => r.id === "binding").notes[0].length > 0);
});

test("cleanText strips control, format and bidi characters, collapses space and truncates", () => {
  assert.equal(cleanText("  Pat\u0000 \u202eExample\u200b\n\tName  ", 80), "Pat Example Name");
  assert.equal(cleanText("x".repeat(100), 10), "xxxxxxxxx…");
  assert.equal(cleanText("<b>bold</b>", 80), "<b>bold</b>", "markup is kept as text; the page sets it with textContent");
  assert.equal(cleanText(undefined, 10), "");
  assert.equal(cleanText({ toString: () => "evil" }, 10), "");
  assert.equal(cleanText(12.5, 10), "12.5");
  assert.equal(cleanText(Number.NaN, 10), "");
  assert.equal(cleanText("a\ud800b", 10), "ab", "a lone surrogate is dropped");
});

test("describeClaim lists what the statement says, labelled, cleaned and shortened", async () => {
  const b = await world.bundle("northgate");
  const rows = describeClaim(b.attestation, "Northgate (fictional)");
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.value]));
  assert.equal(byLabel.Organization, "Northgate (fictional)");
  assert.equal(byLabel["Registration number"], b.attestation.ein);
  assert.equal(byLabel.Kind, "Hours");
  assert.match(byLabel.Dates, /2026-11-01 to 2026-11-15/);
  assert.equal(byLabel.Hours, "20");
  assert.match(byLabel.Contact, /Pat Example/);
  for (const r of rows) {
    assert.ok(typeof r.label === "string" && typeof r.value === "string" && r.value.length <= 90);
  }
});

test("describeClaim is safe for exemptions, hostile text and garbage", () => {
  const exemption = describeClaim({ kind: "exemption", issuer_origin: "https://x.example", ein: "99-1000003", exemption_category: "medically_frail", valid_until: "2027-03-31", period: { start: "2026-11-01", end: "2026-11-30" }, point_of_contact: { name: "Priya", phone: "555-0163" } }, null);
  const labels = exemption.map((r) => r.label);
  assert.ok(labels.includes("Exemption category") && labels.includes("Valid until"));
  assert.ok(!labels.includes("Hours"));
  assert.equal(exemption.find((r) => r.label === "Organization")?.value, "Not an organization Juniper recognizes");
  const hostile = describeClaim({ kind: "hours", activity_type: `<img src=x onerror=alert(1)>${"A".repeat(500)}`, hours: "<script>", ein: "\u202e99", issuer_origin: "javascript:alert(1)", period: null, point_of_contact: "no" }, "Fine Name");
  for (const r of hostile) {
    assert.ok(r.value.length <= 90, r.label);
    assert.doesNotMatch(r.value, /[\u202e\u0000]/);
  }
  for (const garbage of [null, undefined, 7, "x", [], {}]) {
    const rows = describeClaim(/** @type {any} */ (garbage), null);
    assert.ok(Array.isArray(rows) && rows.every((r) => typeof r.value === "string" && r.value.length <= 90));
  }
});

/** A verdict on a statement that is genuine and registered, but replaced: the shape the verifier gives. */
const replacedVerdict = () => {
  const v = failing("log_inclusion", "superseded");
  v.checks = v.checks.map((c) =>
    c.id === "capacity_issuer" ? { id: c.id, ok: false, reason: "skipped:log_inclusion" } : c.id === "capacity_umbrella" ? { id: c.id, ok: false, reason: "skipped:capacity_issuer" } : c,
  );
  return v;
};

test("a replaced statement is its own result: plain words, the dependent checks not run, and nothing passes", () => {
  for (const subject of ["match", "pending"]) {
    const view = describeVerdict(replacedVerdict(), subject, { singleScan: true });
    assert.equal(view.state, "superseded", subject);
    assert.equal(view.headline, "Signed and registered, but a newer statement for this month exists. Ask the member for the new one.");
    const row = (id) => view.rows.find((r) => r.id === id);
    assert.equal(row("log_inclusion").ok, false, "it still does not count");
    assert.equal(row("log_inclusion").replaced, true);
    for (const id of ["capacity_issuer", "capacity_umbrella"]) {
      assert.equal(row(id).ok, null, id);
      assert.equal(row(id).notRun, true, id);
      assert.deepEqual(row(id).notes, ["Not run, because the statement was replaced."], id);
    }
    assert.equal(row("signature").ok, true);
  }
});

test("anything else wrong with a replaced statement keeps it a failure", () => {
  assert.equal(describeVerdict(replacedVerdict(), "mismatch").state, "fail", "not this case");
  for (const [id, reason] of [["binding", "needs_2_vouchers"], ["period", "outside_program_period"], ["replay", "nonce_replayed"], ["capacity_issuer", "capacity_exceeded"]]) {
    const v = replacedVerdict();
    v.checks = v.checks.map((c) => (c.id === id ? { id, ok: false, reason } : c));
    assert.equal(describeVerdict(v, "match").state, "fail", id);
  }
  assert.equal(describeVerdict(failing("log_inclusion", "not_in_published_log"), "match").state, "fail");
});

test("a confirmed statement that replaced earlier ones says how many, in one fixed line", () => {
  const one = describeVerdict({ ...okVerdict(), replaces: 1 }, "match", { singleScan: true });
  assert.equal(one.note, "This replaces 1 earlier statement for the same volunteer and month.");
  assert.equal(describeVerdict({ ...okVerdict(), replaces: 3 }, "pending").note, "This replaces 3 earlier statements for the same volunteer and month.");
  for (const replaces of [undefined, 0, -1, 1.5, "<b>7</b>"]) {
    assert.equal("note" in describeVerdict({ ...okVerdict(), replaces }, "match"), false, String(replaces));
  }
  assert.equal("note" in describeVerdict({ ...failing("signature", "bad_signature"), replaces: 2 }, "match"), false);
});
