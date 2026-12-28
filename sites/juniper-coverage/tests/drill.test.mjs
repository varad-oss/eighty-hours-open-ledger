// The labelled capacity drill: a made-up, vouched test organization that signs more hours than it can host,
// built in the browser and checked by the same verifier. It lives only in test anchors, never in Juniper's.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { validateAnchors } from "@ohl/ledger/anchors";
import { buildQrFragment } from "@ohl/ledger/qr";
import { describeVerdict } from "@ohl/ledger/verdict-view";

import { WORLD } from "../../../scripts/world-config.mjs";
import { DRILL, runCapacityDrill } from "../drill.js";
import { runVerification } from "../verify-core.js";
import { SITE_DIR } from "./site_harness.mjs";

const NOW = new Date("2026-12-03T12:00:00Z");
const anchorsFile = async (/** @type {string} */ profile) => readFile(path.join(SITE_DIR, "trust", `anchors.${profile}.json`), "utf8");
const notOk = (/** @type {any} */ verdict) => verdict.checks.filter((/** @type {any} */ c) => !c.ok).map((/** @type {any} */ c) => [c.id, c.reason]);

test("the drill shows red on capacity: the signed total says 80, the published log adds up to 160, capacity is 100", async () => {
  const result = await runCapacityDrill({ now: NOW });
  assert.deepEqual(result.facts, { capacity: 100, signedTotal: 80, loggedTotal: 160, statements: 2, hoursEach: 80 });
  assert.deepEqual(notOk(result.verdict), [
    ["capacity_issuer", "totals_mismatch,capacity_exceeded"],
    ["capacity_umbrella", "skipped:capacity_issuer"],
  ]);
  const view = describeVerdict(result.verdict, "match", { singleScan: true });
  assert.equal(view.state, "fail");
  assert.equal(view.headline, "Not confirmed. Failed: capacity_issuer, capacity_umbrella.");
  assert.equal(result.claim.find((/** @type {any} */ r) => r.label === "Organization")?.value, DRILL.name);
});

test("with one statement the same test organization passes every check, so the red is the second statement", async () => {
  const result = await runCapacityDrill({ now: NOW, statements: 1 });
  assert.deepEqual(notOk(result.verdict), []);
});

test("the drill asks the network for nothing", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => assert.fail(`the drill fetched ${url}`);
  try {
    await runCapacityDrill({ now: NOW });
  } finally {
    globalThis.fetch = real;
  }
});

test("the test organization is in the drill's anchors only, never in Juniper's", async () => {
  const { anchors } = await runCapacityDrill({ now: NOW });
  assert.deepEqual(validateAnchors(anchors), { ok: true, errors: [] });
  assert.ok(anchors._note.includes("DRILL"));
  const drillKeys = Object.values(anchors.pinned).map((/** @type {any} */ p) => p.publicJwk.x);
  for (const profile of ["local", "hosted"]) {
    const text = await anchorsFile(profile);
    for (const mark of [DRILL.origin, DRILL.ein, DRILL.network, ...Object.keys(anchors.pinned), ...drillKeys]) {
      assert.ok(!text.includes(mark), `${profile}: ${mark}`);
    }
  }
});

test("a drill statement scanned on the real page is from nobody Juniper knows", async () => {
  const { bundle, salt } = await runCapacityDrill({ now: NOW });
  const fragment = await buildQrFragment(bundle, salt);
  const result = await runVerification({
    fragment,
    pageOrigin: WORLD.juniper.origin,
    now: NOW,
    seenNonces: new Set(),
    fetchJson: async (url) => (url.endsWith("/trust/anchors.local.json") ? JSON.parse(await anchorsFile("local")) : assert.fail(`asked ${url}`)),
  });
  assert.equal(result.state, "checked");
  assert.equal(/** @type {any} */ (result).verdict.checks[0].reason, "key_unavailable");
});
