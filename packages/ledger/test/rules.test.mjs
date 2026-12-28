import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bundleHash, loadBundle, evaluate, validateBundleShape } from "../src/rules.js";

const readJson = async (name) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const MEDICAID = await readJson("medicaid-ce-bundle.json");
const SNAP = await readJson("snap-abawd-bundle.json");

/** Hash of the medicaid fixture, pinned so an accidental fixture edit fails loudly. */
const MEDICAID_GOLDEN_HASH = "052df95394892584dcf7f8d85c32c4a8f9a172332eed291ab91e006b03882947";

const PERIOD = { start: "2026-10-01", end: "2026-10-31" };
const hours = (h, activity_type = "community_service") => ({ kind: "hours", hours: h, activity_type });
const input = (verified = [], stateRecords = {}) => ({ period: PERIOD, verified, stateRecords });

test("84 verified community-service hours meet the requirement", () => {
  const r = evaluate(MEDICAID, input([hours(84)]));
  assert.equal(r.met, true);
  assert.equal(r.hours_total, 84);
  assert.equal(r.shortfall, 0);
  assert.deepEqual(r.exemption, { applies: false });
  assert.equal(r.income_alternative, false);
  assert.deepEqual(r.reasons, ["hours_met", "hours_by_type:community_service=84"]);
});

test("exactly 80 hours meets the requirement; 79 does not", () => {
  assert.equal(evaluate(MEDICAID, input([hours(80)])).met, true);
  const r = evaluate(MEDICAID, input([hours(79)]));
  assert.equal(r.met, false);
  assert.equal(r.shortfall, 1);
});

test("62 hours leave a shortfall of 18 and name the activity type", () => {
  const r = evaluate(MEDICAID, input([hours(62)]));
  assert.equal(r.met, false);
  assert.equal(r.hours_total, 62);
  assert.equal(r.shortfall, 18);
  assert.deepEqual(r.reasons, ["hours_short:18", "hours_by_type:community_service=62"]);
  assert.ok(r.reasons.includes("hours_by_type:community_service=62"));
});

test("hours from several entries and types add up, with per-type reasons sorted by type", () => {
  const r = evaluate(MEDICAID, input([hours(30, "work"), hours(20), hours(10, "work"), hours(0, "work_program")]));
  assert.equal(r.hours_total, 60);
  assert.deepEqual(r.reasons, ["hours_short:20", "hours_by_type:community_service=20", "hours_by_type:work=40"]);
});

test("state income of 580 meets the income alternative with zero attestations", () => {
  const r = evaluate(MEDICAID, input([], { income_monthly: 580 }));
  assert.equal(r.income_alternative, true);
  assert.equal(r.met, true);
  assert.equal(r.shortfall, 0);
  assert.equal(r.hours_total, 0);
  assert.deepEqual(r.reasons, ["income_threshold_met"]);
});

test("state income of 579.99 does not meet the income alternative", () => {
  const r = evaluate(MEDICAID, input([], { income_monthly: 579.99 }));
  assert.equal(r.income_alternative, false);
  assert.equal(r.met, false);
  assert.equal(r.shortfall, 80);
});

test("a non-finite or non-number income never meets the alternative", () => {
  for (const income of [Infinity, NaN, "580", null, undefined, {}]) {
    const r = evaluate(MEDICAID, input([], { income_monthly: income }));
    assert.equal(r.income_alternative, false, String(income));
    assert.equal(r.met, false, String(income));
  }
});

test("an exemption on file applies and meets the requirement regardless of hours", () => {
  const r = evaluate(MEDICAID, input([], { exemption_on_file: "medically_frail" }));
  assert.deepEqual(r.exemption, { applies: true, category: "medically_frail" });
  assert.equal(r.met, true);
  assert.equal(r.hours_total, 0);
  assert.equal(r.shortfall, 0);
  assert.deepEqual(r.reasons, ["exemption:medically_frail"]);
});

test("a verified exemption entry with a listed category applies", () => {
  const r = evaluate(MEDICAID, input([{ kind: "exemption", exemption_category: "in_treatment_program" }]));
  assert.deepEqual(r.exemption, { applies: true, category: "in_treatment_program" });
  assert.equal(r.met, true);
  assert.equal(r.shortfall, 0);
});

test("a verified exemption category outside the bundle's list does not apply", () => {
  const r = evaluate(MEDICAID, input([{ kind: "exemption", exemption_category: "made_up" }]));
  assert.deepEqual(r.exemption, { applies: false });
  assert.equal(r.met, false);
  assert.deepEqual(r.reasons, ["hours_short:80", "unknown_exemption_category:made_up"]);
});

test("an unknown activity type contributes zero hours and adds a reason", () => {
  const r = evaluate(MEDICAID, input([hours(50), hours(40, "gig_delivery")]));
  assert.equal(r.hours_total, 50);
  assert.equal(r.shortfall, 30);
  assert.deepEqual(r.reasons, ["hours_short:30", "hours_by_type:community_service=50", "unknown_activity_type:gig_delivery"]);
});

test("hostile inputs never throw and never inflate the total", () => {
  const bad = [
    hours(NaN),
    hours(-5),
    hours(1.5),
    hours("80"),
    hours(Infinity),
    hours(Number.MAX_SAFE_INTEGER + 1),
    { kind: "hours", hours: 10 },
    { kind: "mystery" },
    null,
    42,
    "hours",
    [],
  ];
  const r = evaluate(MEDICAID, input([hours(10), ...bad]));
  assert.equal(r.hours_total, 10);
  assert.equal(r.met, false);
  assert.equal(r.shortfall, 70);
  for (let i = 1; i <= bad.length; i++) {
    assert.ok(r.reasons.includes(`bad_entry:${i}`), `bad_entry:${i}`);
  }
  assert.ok(!r.reasons.includes("bad_entry:0"));
});

test("a non-array `verified` is handled without throwing", () => {
  for (const verified of [null, undefined, "x", 7, {}, { length: 3 }]) {
    const r = evaluate(MEDICAID, { period: PERIOD, verified, stateRecords: {} });
    assert.equal(r.met, false);
    assert.equal(r.hours_total, 0);
    assert.equal(r.shortfall, 80);
    assert.ok(r.reasons.includes("bad_input:verified_not_array"));
  }
});

test("a missing or malformed input and stateRecords are handled without throwing", () => {
  for (const bad of [undefined, null, 5, "x", []]) {
    const r = evaluate(MEDICAID, bad);
    assert.equal(r.met, false);
    assert.equal(r.shortfall, 80);
  }
  const r = evaluate(MEDICAID, { period: PERIOD, verified: [], stateRecords: "nope" });
  assert.equal(r.met, false);
  assert.equal(r.income_alternative, false);
});

test("prototype-polluting type names are just unknown types", () => {
  const r = evaluate(MEDICAID, input([hours(5, "__proto__"), hours(5, "constructor")]));
  assert.equal(r.hours_total, 0);
  assert.deepEqual(r.reasons, ["hours_short:80", "unknown_activity_type:__proto__", "unknown_activity_type:constructor"]);
});

test("the same inputs on the SNAP bundle differ only where the rules differ", () => {
  const cases = [
    input([hours(84)]),
    input([hours(62)]),
    input([], { income_monthly: 580 }),
    input([], { exemption_on_file: "medically_unfit" }),
    input([{ kind: "exemption", exemption_category: "medically_frail" }]),
  ];
  const [full, short, income, snapExempt, medicaidExempt] = cases.map((c) => [evaluate(MEDICAID, c), evaluate(SNAP, c)]);
  assert.deepEqual(full[1], full[0], "84 h: identical");
  assert.deepEqual(short[1], short[0], "62 h: identical");
  // Income alternative exists only for medicaid.
  assert.equal(income[0].met, true);
  assert.equal(income[0].income_alternative, true);
  assert.equal(income[1].met, false);
  assert.equal(income[1].income_alternative, false);
  assert.equal(income[1].shortfall, 80);
  // Exemption category lists differ.
  assert.equal(snapExempt[1].met, true);
  assert.equal(snapExempt[1].exemption.category, "medically_unfit");
  assert.equal(medicaidExempt[0].met, true);
  assert.equal(medicaidExempt[1].met, false);
  assert.ok(medicaidExempt[1].reasons.includes("unknown_exemption_category:medically_frail"));
});

test("evaluate is pure: it does not mutate its arguments and repeats exactly", () => {
  const inp = input([hours(62), hours(3, "gig")], { income_monthly: 100 });
  const before = JSON.stringify([MEDICAID, inp]);
  const a = evaluate(MEDICAID, inp);
  const b = evaluate(MEDICAID, inp);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify([MEDICAID, inp]), before);
});

test("evaluate rejects a bundle that fails the shape check", () => {
  assert.throws(() => evaluate({ ...MEDICAID, v: "nope" }, input()), TypeError);
});

test("golden: the medicaid fixture hashes to the pinned value", async () => {
  assert.equal(await bundleHash(MEDICAID), MEDICAID_GOLDEN_HASH);
});

test("bundleHash is the sha256 of the canonical JSON and ignores key order", async () => {
  const reordered = Object.fromEntries(Object.entries(MEDICAID).reverse());
  assert.equal(await bundleHash(reordered), await bundleHash(MEDICAID));
  assert.notEqual(await bundleHash(SNAP), await bundleHash(MEDICAID));
  assert.match(await bundleHash(SNAP), /^[0-9a-f]{64}$/);
});

test("loadBundle without a pinned hash reports unchanged", async () => {
  const loaded = await loadBundle(MEDICAID);
  assert.equal(loaded.hash, MEDICAID_GOLDEN_HASH);
  assert.equal(loaded.changed, false);
  assert.equal(loaded.bundle, MEDICAID);
});

test("loadBundle with the matching pinned hash reports unchanged", async () => {
  const loaded = await loadBundle(MEDICAID, MEDICAID_GOLDEN_HASH);
  assert.equal(loaded.changed, false);
});

test("changed bundle bytes against a pinned hash report changed, and never throw", async () => {
  const tampered = { ...MEDICAID, requirement_hours_per_month: 60 };
  const loaded = await loadBundle(tampered, MEDICAID_GOLDEN_HASH);
  assert.equal(loaded.changed, true);
  assert.notEqual(loaded.hash, MEDICAID_GOLDEN_HASH);
  assert.equal(loaded.hash, await bundleHash(tampered));
  // Even a change to the ignored _note changes the hash.
  const noted = await loadBundle({ ...MEDICAID, _note: "edited" }, MEDICAID_GOLDEN_HASH);
  assert.equal(noted.changed, true);
});

test("loadBundle throws a TypeError listing problems for an invalid bundle", async () => {
  await assert.rejects(loadBundle({ ...MEDICAID, program: "snapp", requirement_hours_per_month: 0 }), (e) => {
    assert.ok(e instanceof TypeError);
    assert.match(e.message, /program:invalid/);
    assert.match(e.message, /requirement_hours_per_month:invalid/);
    return true;
  });
  await assert.rejects(loadBundle(null), TypeError);
});

test("both fixtures pass the shape check", () => {
  assert.deepEqual(validateBundleShape(MEDICAID), { ok: true, errors: [] });
  assert.deepEqual(validateBundleShape(SNAP), { ok: true, errors: [] });
});

test("validateBundleShape returns stable error strings", () => {
  const cases = [
    [null, ["bundle:not_object"]],
    [[], ["bundle:not_object"]],
    [{ ...MEDICAID, v: "rules-bundle.v2" }, ["v:invalid"]],
    [{ ...MEDICAID, program: "tanf" }, ["program:invalid"]],
    [{ ...MEDICAID, name: "" }, ["name:invalid"]],
    [{ ...MEDICAID, version: "Nov 19" }, ["version:invalid"]],
    [{ ...MEDICAID, requirement_hours_per_month: 80.5 }, ["requirement_hours_per_month:invalid"]],
    [{ ...MEDICAID, income_alternative: undefined }, ["income_alternative:invalid"]],
    [{ ...MEDICAID, income_alternative: { hourly_rate: 7.25, multiplier: 80 } }, ["income_alternative.monthly_threshold:invalid"]],
    [{ ...MEDICAID, income_alternative: { ...MEDICAID.income_alternative, hourly_rate: -1 } }, ["income_alternative.hourly_rate:invalid"]],
    [{ ...MEDICAID, counted_activity_types: [] }, ["counted_activity_types:invalid"]],
    [{ ...MEDICAID, counted_activity_types: ["work", "work"] }, ["counted_activity_types:invalid"]],
    [{ ...MEDICAID, exemption_categories: "x" }, ["exemption_categories:invalid"]],
    [{ ...MEDICAID, evidence_standard: { self_attestation_allowed_through: "2027-12-31" } }, ["evidence_standard.documentation_required_from:invalid"]],
    [{ ...MEDICAID, _note: 5 }, ["_note:invalid"]],
    [{ ...MEDICAID, extra: 1 }, ["unknown_key:extra"]],
  ];
  for (const [bundle, expected] of cases) {
    assert.deepEqual(validateBundleShape(bundle), { ok: false, errors: expected });
  }
  const missing = { ...MEDICAID };
  delete missing.program;
  assert.deepEqual(validateBundleShape(missing), { ok: false, errors: ["program:invalid"] });
});
