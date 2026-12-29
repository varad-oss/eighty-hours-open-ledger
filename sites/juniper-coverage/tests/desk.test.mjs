// The caseworker desk, end to end in Node: a whole report through the real issuers, anchors and verifier.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { WORLD } from "../../../scripts/world-config.mjs";
import { CASE_REF, FIXED_NOW, startWorld } from "./world_harness.mjs";

const { MAX_CODES, checkReport, readCodes, totalInWords } = await import("../desk-core.js");

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
/** @type {string} */
let northgate;
/** @type {string} */
let riverside;
before(async () => {
  world = await startWorld();
  northgate = await world.fragment(await world.issue("/northgate", "maria-alvarez-ng"));
  riverside = await world.fragment(await world.issue("/riverside", "maria-alvarez-rk"));
});
after(async () => {
  await world.close();
});

const report = (/** @type {string[]} */ fragments, caseRef = CASE_REF) => checkReport({ fragments, caseRef, pageOrigin: WORLD.juniper.origin, fetchJson: world.fetchJson, now: FIXED_NOW });
const link = (/** @type {string} */ f) => `${WORLD.juniper.origin}/verify.html#${f}`;

test("codes are found in scanned lines, in a downloaded form and in one desk link, each once", () => {
  assert.deepEqual(readCodes(`${link(northgate)}\n${link(riverside)}\n${link(northgate)}`), [northgate, riverside]);
  assert.deepEqual(readCodes(`<li>Pantry, 52 hours: ${link(northgate)}</li><li>x: ${link(riverside)}</li>`), [northgate, riverside]);
  assert.deepEqual(readCodes(`https://x.example/desk.html#${northgate}.${riverside}`), [northgate, riverside]);
  assert.deepEqual(readCodes("no codes, verify.html#checks"), []);
});

test("two genuine statements give one total for the month", async () => {
  const { items, total } = await report([northgate, riverside]);
  assert.deepEqual(items.map((i) => [i.ok, i.signed]), [[true, true], [true, true]]);
  assert.deepEqual(total, { months: [{ month: "2026-10", hours: 84, statements: 2 }], exemptions: 0, refused: 0 });
  assert.deepEqual(totalInWords(total, 80), { headline: "84 hours confirmed for October 2026", note: "The rule asks for 80 a month, or an exemption." });
});

test("the same statement twice counts once: the second is refused as already used", async () => {
  const { items, total } = await report([northgate, northgate]);
  assert.deepEqual(items.map((i) => i.ok), [true, false]);
  assert.equal(items[1].view?.rows.find((r) => r.id === "replay")?.ok, false);
  assert.equal(total.months[0].hours, 52);
});

test("another case reference confirms nothing", async () => {
  const { total } = await report([northgate, riverside], "JNP-2026-0000001");
  assert.deepEqual([total.months, total.refused], [[], 2]);
  assert.equal(totalInWords(total, 80).headline, "Nothing is confirmed");
});

test("a damaged code is an error for that code only", async () => {
  const { items, total } = await report([northgate.slice(0, -30), riverside]);
  assert.deepEqual(items.map((i) => [i.ok, i.result.state]), [[false, "error"], [true, "checked"]]);
  assert.match(totalInWords(total, null).note, /^1 statement does not count\.$/);
});

test("a long list is cut", async () => {
  assert.equal((await report(Array.from({ length: MAX_CODES + 3 }, () => "x".repeat(50)))).items.length, MAX_CODES);
});
