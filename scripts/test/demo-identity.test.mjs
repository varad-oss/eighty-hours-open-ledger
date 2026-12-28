// The one place the demo's registered commitments are computed: what the wallet (or the counterfeit's own page)
// sends for the sample notice is what each issuer with a public code is told to accept.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { memberSalt, subjectCommitment } from "@ohl/ledger/attest";

import { certificateSalt } from "../../sites/helping-hands-hub/salt.js";
import { DEMO_IDENTITY } from "../../sites/hours-wallet/config.js";
import { demoCommitment, withDemoCommitments } from "../demo-identity.mjs";
import { DEMO_CODES } from "../world-config.mjs";

const INSTANCES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "workers", "issuer", "instances");
const config = async (/** @type {string} */ rel) => JSON.parse(await readFile(path.join(INSTANCES, rel), "utf8"));
const PUBLIC = Object.keys(DEMO_CODES);

test("the published demo identity is the sample notice's case and a fixed 64-hex secret", async () => {
  const notice = await readFile(new URL("../../sites/hours-wallet/examples/sample-notice.txt", import.meta.url), "utf8");
  assert.ok(notice.includes(`Case number: ${DEMO_IDENTITY.caseRef}`));
  assert.match(DEMO_IDENTITY.secret, /^[0-9a-f]{64}$/);
});

test("every month on a public-code volunteer's record is registered to what the wallet sends for the sample notice", async () => {
  const issuer = { ...(await config("tri-river-food/northgate.config.json")), origin: "https://pantry.example" };
  const before = JSON.stringify(issuer);
  const made = await withDemoCommitments(issuer, PUBLIC);
  assert.equal(JSON.stringify(issuer), before, "the config passed in is not changed");
  const expected = /** @type {Record<string, string>} */ ({});
  for (const month of ["2026-10", "2026-11"]) {
    expected[month] = await subjectCommitment(DEMO_IDENTITY.caseRef, await memberSalt(DEMO_IDENTITY.secret, "https://pantry.example", "northgate_pantry", `${month}-01`));
  }
  assert.deepEqual(made.roster["maria-alvarez-ng"].registered_commitments, expected);
  assert.equal(await demoCommitment({ origin: "https://pantry.example", network: "northgate_pantry", rosterId: "maria-alvarez-ng", month: "2026-11" }), expected["2026-11"]);
  assert.equal("registered_commitments" in made.roster["jordan-lee-ng"], false, "a volunteer with a private code is not registered");
  const elsewhere = await withDemoCommitments({ ...issuer, origin: "https://other.example" }, PUBLIC);
  assert.notEqual(elsewhere.roster["maria-alvarez-ng"].registered_commitments["2026-10"], expected["2026-10"]);
});

test("an exemption covers the program's months up to its last day, and a record with nothing on it registers nothing", async () => {
  const made = await withDemoCommitments(await config("riverbend-health/riverbend.config.json"), PUBLIC);
  assert.deepEqual(Object.keys(made.roster["devon-okoro-rb"].registered_commitments), ["2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]);
  assert.equal("registered_commitments" in made.roster["maria-alvarez-rb"], false);
  assert.equal("registered_commitments" in made.roster["lena-ortiz-rb"], false);
});

test("the counterfeit's volunteer is registered to what the hub's own page sends, since the wallet never asks the hub", async () => {
  const made = await withDemoCommitments(await config("helping-hands-hub/helping-hands.config.json"), PUBLIC);
  const table = made.roster["maria-alvarez-hh"].registered_commitments;
  assert.deepEqual(Object.keys(table), ["2026-10", "2026-11"]);
  assert.equal(table["2026-11"], await subjectCommitment(DEMO_IDENTITY.caseRef, await certificateSalt("maria-alvarez-hh", "2026-11")));
  assert.equal("registered_commitments" in made.roster["ash-brennan-hh"], false);
});
