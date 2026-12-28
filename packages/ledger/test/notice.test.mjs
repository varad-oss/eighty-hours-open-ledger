import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseNotice } from "../src/notice.js";

const sample = await readFile(new URL("./fixtures/sample-notice.txt", import.meta.url), "utf8");

test("the sample notice yields program, period, deadline and case_ref", () => {
  const r = parseNotice(sample);
  assert.deepEqual(r, {
    ok: true,
    program: "medicaid",
    period: { start: "2026-10-01", end: "2026-10-31" },
    deadline: "2026-11-20",
    case_ref: "JNP-2026-0041873",
    missing: [],
  });
});

test("a notice with no month reports period missing and does not guess", () => {
  const r = parseNotice("Case number: JNP-2026-0041873\nProgram: Medicaid\nRespond by: November 20, 2026\n");
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes("period"));
  assert.equal(r.period, undefined);
});

test("two different months are ambiguous: no period, period_ambiguous", () => {
  const r = parseNotice(
    "JNP-2026-0041873 Medicaid. Review month: October 2026. Also, for the month of September 2026 we need more. Respond by 2026-11-20.",
  );
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes("period_ambiguous"));
  assert.equal(r.period, undefined);
});

test("the same month named twice is not ambiguous", () => {
  const r = parseNotice("Review month: October 2026. For the month of October 2026 please respond.");
  assert.deepEqual(r.period, { start: "2026-10-01", end: "2026-10-31" });
  assert.ok(!r.missing.includes("period_ambiguous"));
});

test("leap-year February ends on the 29th, other Februaries on the 28th", () => {
  assert.deepEqual(parseNotice("Review month: February 2028").period, { start: "2028-02-01", end: "2028-02-29" });
  assert.deepEqual(parseNotice("Review month: February 2027").period, { start: "2027-02-01", end: "2027-02-28" });
  assert.deepEqual(parseNotice("Review month: February 2100").period, { start: "2100-02-01", end: "2100-02-28" });
  assert.deepEqual(parseNotice("Review month: February 2000").period, { start: "2000-02-01", end: "2000-02-29" });
  assert.deepEqual(parseNotice("Review month: December 2026").period, { start: "2026-12-01", end: "2026-12-31" });
});

test("month phrases are matched case-insensitively", () => {
  assert.deepEqual(parseNotice("FOR THE MONTH OF march 2027").period, { start: "2027-03-01", end: "2027-03-31" });
});

test("a month name with no year is not a period", () => {
  const r = parseNotice("Review month: October");
  assert.ok(r.missing.includes("period"));
});

test("program: medicaid, snap, both or neither", () => {
  assert.equal(parseNotice("Medicaid notice").program, "medicaid");
  assert.equal(parseNotice("Supplemental Nutrition Assistance notice").program, "snap");
  assert.equal(parseNotice("SNAP benefits").program, "snap");
  const both = parseNotice("Medicaid and SNAP");
  assert.equal(both.program, undefined);
  assert.ok(both.missing.includes("program"));
  assert.ok(parseNotice("nothing here").missing.includes("program"));
});

test("deadline accepts long and ISO dates after the trigger phrases", () => {
  assert.equal(parseNotice("Respond by: November 20, 2026").deadline, "2026-11-20");
  assert.equal(parseNotice("Due by 2026-11-20").deadline, "2026-11-20");
  assert.equal(parseNotice("no later than January 5, 2027").deadline, "2027-01-05");
  assert.equal(parseNotice("Respond by 2026-11-20").deadline, "2026-11-20");
});

test("an impossible or absent deadline is missing, never guessed", () => {
  assert.ok(parseNotice("Respond by: November 31, 2026").missing.includes("deadline"));
  assert.ok(parseNotice("Respond by soon").missing.includes("deadline"));
  assert.ok(parseNotice("Review month: October 2026").missing.includes("deadline"));
});

test("case_ref is the first match of three letters, year, seven digits", () => {
  assert.equal(parseNotice("x ABC-2026-1234567 and DEF-2026-7654321").case_ref, "ABC-2026-1234567");
  assert.ok(parseNotice("abc-2026-1234567").missing.includes("case_ref"));
  assert.ok(parseNotice("ABCD-2026-1234567").missing.includes("case_ref"));
});

test("ok is true exactly when missing is empty", () => {
  const empty = parseNotice("");
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing.toSorted(), ["case_ref", "deadline", "period", "program"]);
});

test("never throws on odd input", () => {
  for (const input of ["", "\0\0", "🙂".repeat(1000), "a".repeat(2_000_000), 42, null, undefined, {}]) {
    const r = parseNotice(/** @type {any} */ (input));
    assert.equal(r.ok, false);
  }
});

test("scanning stops at 100,000 characters", () => {
  const late = `${" ".repeat(100_000)}Review month: October 2026 JNP-2026-0041873`;
  const r = parseNotice(late);
  assert.equal(r.period, undefined);
  assert.equal(r.case_ref, undefined);
});
