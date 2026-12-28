// The counterfeit's issuer is well formed and unvouched: its EIN is in no registry snapshot, no voucher names it,
// and what its roster would log is far above any capacity.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { REPO_DIR, readIssuerConfig } from "./site_harness.mjs";

const ANCHORS = path.join(REPO_DIR, "sites", "juniper-coverage", "trust");

test("the config has the shape an issuer needs, a placeholder origin, no vouchers and no secret", async () => {
  const config = await readIssuerConfig();
  assert.equal(config.origin, "https://helping-hands-hub.pages.dev");
  assert.equal(config.network, "helping_hands_hub");
  assert.equal(config.basePath, "/helping-hands");
  assert.match(config.ein, /^99-\d{7}$/, "fictional EINs here start 99-");
  assert.deepEqual(config.vouchers, []);
  assert.equal(config.debug, false);
  for (const secret of ["privateJwk", "publicJwk", "codes"]) {
    assert.equal(Object.hasOwn(config, secret), false, secret);
  }
  assert.deepEqual(config.allowedOrigins, ["https://hours-wallet.pages.dev", "https://helping-hands-hub.pages.dev"]);
});

test("Juniper's anchors, local and hosted, know nothing of it: not its EIN, origin, network or any voucher", async () => {
  const config = await readIssuerConfig();
  for (const profile of ["local", "hosted"]) {
    const anchors = JSON.parse(await readFile(path.join(ANCHORS, `anchors.${profile}.json`), "utf8"));
    assert.equal(anchors.bmf[config.ein], undefined, `${profile}: EIN is in the registry snapshot`);
    assert.equal(anchors.issuers.some((/** @type {any} */ i) => i.network === config.network || i.ein === config.ein), false);
    const text = JSON.stringify(anchors);
    assert.ok(!text.includes(config.network) && !text.includes("helping-hands") && !text.includes(config.ein));
    assert.ok(!text.includes(":8085"));
  }
});

test("what the roster would put in the log is far above any capacity the registry vouches for, and above its own declared capacity", async () => {
  const config = await readIssuerConfig();
  const anchors = JSON.parse(await readFile(path.join(ANCHORS, "anchors.local.json"), "utf8"));
  const largestVouched = Math.max(...anchors.issuers.flatMap((/** @type {any} */ i) => i.vouchers.filter((/** @type {any} */ v) => v.voucher.kind === "capacity").flatMap((/** @type {any} */ v) => Object.values(v.voucher.capacity_by_period))), ...anchors.umbrellas.flatMap((/** @type {any} */ u) => Object.values(u.capacity_voucher.voucher.capacity_by_period)));
  assert.ok(largestVouched > 0 && Number.isFinite(largestVouched));
  for (const month of ["2026-10", "2026-11"]) {
    const total = Object.values(config.roster).reduce((sum, member) => sum + ((/** @type {any} */ (member)).hours_by_period?.[month] ?? 0), 0);
    assert.ok(total > 2 * largestVouched, `${month}: ${total} against the largest vouched capacity ${largestVouched}`);
    assert.ok(total > config.capacityByPeriod[month], `${month}: above its own declared capacity`);
  }
});

test("the demo member's own hours stay under the per-period plausibility limit, so the failures come from trust and not from size", async () => {
  const config = await readIssuerConfig();
  const anchors = JSON.parse(await readFile(path.join(ANCHORS, "anchors.local.json"), "utf8"));
  for (const hours of Object.values(config.roster["maria-alvarez-hh"].hours_by_period)) {
    assert.ok(/** @type {number} */ (hours) <= anchors.max_hours_per_period);
  }
  assert.deepEqual(Object.keys(config.roster).filter((id) => id.endsWith("-hh")).length >= 7, true);
});
