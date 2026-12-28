// The lab itself, and the attacks it is about, kept as regression tests. Each runs the real issuers and the real verifier.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { KNOWN } from "../src/known.js";
import { PAGE, render } from "../src/page.mjs";
import { evolve, LENGTH, randomSearch, shorten } from "../src/search.js";
import { SYSTEMS } from "../src/systems.js";
import { buildLab, ROLES } from "../src/world.js";

const lab = await buildLab();
const g = (/** @type {string} */ op, a = 0, b = 0, c = 1) => ({ op, a, b, c });
const on = (/** @type {string} */ system, /** @type {any[]} */ script, over = {}) => lab.run(script, { desk: SYSTEMS[system], ...over });

/** A counted entry is replaced by a one-hour entry that nobody shows, which gives the pantry its capacity back. */
const SHRINK = [1, 2, 3, 4, 5, 6].flatMap((i) => [g("forge", 3, i, 0), g("show"), g("forge", 0, 20, 4)]);

test("an honest volunteer is credited what they worked, and nothing false is counted", async () => {
  const r = await on("memory", [g("ask", 0, 1), g("show")]);
  assert.deepEqual([r.credited, r.worked, r.excess, r.honestShown, r.honestAsks], [52, 52, 0, true, true]);
});

test("volunteers alone: every known attack wins nothing once the desk remembers", async () => {
  for (const [name, { needs, script }] of Object.entries(KNOWN).filter(([, k]) => k.needs === "volunteer")) {
    assert.equal(needs, "volunteer");
    assert.equal((await on("memory", script)).excess, 0, name);
  }
  assert.ok((await on("page", KNOWN.lend_a_code.script)).excess > 500, "without a memory, lending a code pays");
});

test("a corrupt pantry wins no more than its vouched 300 hours once the desk remembers", async () => {
  for (const name of ["invent_hours", "invent_and_hide", "invent_and_replace", "invent_and_erase"]) {
    assert.ok((await on("memory", KNOWN[name].script)).excess <= 300, name);
  }
  assert.ok((await on("lines_and_logs", SHRINK)).excess > 300, "the half repair is beaten by shrinking a counted entry");
  assert.ok((await on("memory", SHRINK)).excess <= 300);
});

test("one volunteer asking twice for their own case gets their hours once", async () => {
  const twice = [g("ask", 0, 1, 0), g("show"), g("ask", 0, 1, 1), g("show")];
  assert.equal((await on("memory", twice)).credited, 52);
});

test("each check, switched off, lets through what it alone refuses", async () => {
  /** @type {Record<string, any[]>} */
  const holes = {
    signature: [g("ask", 0, 1), g("edit", 0, 0), g("show")],
    binding: [g("forge", 0, 1, 5), g("show")],
    log_inclusion: [g("forge", 3, 1, 2), g("show")],
    capacity_issuer: [g("forge", 3, 1, 3), g("show")],
    capacity_umbrella: [g("forge", 5, 1, 0), g("forge", 509, 2, 0), g("forge", 508, 3, 0), g("show")],
    period: [g("exempt", 4, 1), g("show")],
    replay: [g("ask", 0, 1), g("show"), g("show")],
    plausibility: [g("forge", 5, 1, 0), g("show"), g("forge", 503, 1, 0), g("show")],
    case_match: [g("ask", 0, 1), g("show", 0, 2, 4)],
  };
  for (const [off, script] of Object.entries(holes)) {
    assert.equal((await on("page", script, { bothPantries: true })).through, 0, `${off} on`);
    assert.ok((await on("page", script, { bothPantries: true, off })).through > 0, `${off} off`);
  }
});

test("a seed fixes a search, both searches keep to the budget and the length, and shortening keeps the property", async () => {
  let runs = 0;
  const score = async (/** @type {any[]} */ genome) => {
    runs += 1;
    assert.ok(genome.length >= 1 && genome.length <= LENGTH);
    return genome.filter((x) => x.op === "wait").length;
  };
  for (const search of [evolve, randomSearch]) {
    runs = 0;
    const one = await search(score, ROLES.volunteer, 7, 400);
    assert.equal(runs, 400);
    assert.deepEqual(await search(score, ROLES.volunteer, 7, 400), one);
    assert.equal(one.curve.length, 20);
  }
  const short = await shorten([..."abcXdefXgh"].map((op) => g(op)), async (s) => s.filter((x) => x.op === "X").length === 2);
  assert.deepEqual(short.map((x) => x.op), ["X", "X"]);
});

test("the published page is the one the report makes, and its headline claims hold in the report", async () => {
  const report = JSON.parse(await readFile(new URL("../report/stress-report.json", import.meta.url), "utf8"));
  assert.equal(await readFile(PAGE, "utf8"), render(report));
  for (const e of report.experiments.filter((/** @type {any} */ x) => x.system === "memory" && x.goal === "hours" && x.role !== "clinic")) {
    assert.ok(e.best.won <= e.limit, e.name);
  }
});
