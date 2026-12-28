// The committed issuer configuration: exactly the non-secret fields, matching the page, with the
// state's exemption categories, a private clinical note that is never published, and Maria with
// no exemption so the main story goes on to "close the gap".
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createIssuerHandler } from "@ohl/issuer-worker/src/handler.js";
import { InMemoryStorage } from "@ohl/issuer-worker/src/storage.js";

import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { ISSUER_CONFIG_PATH, bundleCategories, readIssuerConfig, readText } from "./site_harness.mjs";

const { CLINIC } = await import("../clinic.js");

const FIELDS = ["allowedExemptionCategories", "allowedOrigins", "basePath", "capacityByPeriod", "debug", "ein", "logId", "network", "origin", "pointOfContact", "roster", "vouchers"];
const NOW = new Date("2026-11-19T12:00:00Z");

/**
 * Build the local issuer from a config file with the dev overlay, then the real handler.
 *
 * @param {string} file - The config file.
 * @param {string} keysDir - Where dev keys go.
 * @returns {Promise<(req: Request) => Promise<Response>>} The handler. Throws when the config is refused.
 */
async function handlerFrom(file, keysDir) {
  const { issuer } = await devIssuer({ file, keysName: "riverbend", keysDir, origin: "http://127.0.0.1:8083", walletOrigin: "http://localhost:8080" });
  return createIssuerHandler({ storage: new InMemoryStorage(), issuer, now: () => NOW });
}

test("riverbend.config.json holds exactly the agreed non-secret fields and values", async () => {
  const config = await readIssuerConfig();
  assert.deepEqual(Object.keys(config).sort(), FIELDS);
  assert.equal(config.network, "riverbend_health");
  assert.equal(config.ein, "99-1000003");
  assert.match(config.ein, /^99-100000\d$/);
  assert.equal(config.basePath, "/riverbend");
  assert.equal(config.logId, "ohl-riverbend");
  assert.equal(config.origin, "https://riverbend-health.pages.dev", "the documented deploy placeholder");
  assert.deepEqual(config.allowedOrigins, ["https://hours-wallet.pages.dev"], "the documented wallet placeholder");
  assert.deepEqual(config.capacityByPeriod, {}, "an exemption has no hours, so no capacity");
  assert.deepEqual(config.vouchers, [], "vouchers are filled in by the trust-anchor script");
  assert.equal(config.debug, false, "debug is on only in the local dev overlay");
});

test("the config matches the page's facts", async () => {
  const config = await readIssuerConfig();
  assert.equal(config.ein, CLINIC.ein);
  assert.equal(config.network, CLINIC.networkName);
  assert.equal(config.pointOfContact.name, CLINIC.contact.name);
  assert.equal(config.pointOfContact.phone, CLINIC.contact.phone);
  assert.equal(config.basePath, `/${CLINIC.id}`);
  const page = await readText("index.html");
  assert.ok(page.includes(config.ein) && page.includes(config.pointOfContact.phone));
});

test("the allowed exemption categories are exactly the Medicaid bundle's, and every roster exemption uses one", async () => {
  const config = await readIssuerConfig();
  const bundle = await bundleCategories();
  assert.deepEqual(config.allowedExemptionCategories, bundle);
  assert.equal(new Set(bundle).size, bundle.length);
  for (const [id, member] of Object.entries(config.roster)) {
    if (member.exemption) {
      assert.ok(bundle.includes(member.exemption.category), `${id}: ${member.exemption.category}`);
    }
  }
});

test("Maria is on the roster with no exemption; another member has one for the alternate path", async () => {
  const { roster } = await readIssuerConfig();
  assert.ok(Object.hasOwn(roster, "maria-alvarez-rb"));
  assert.ok(!Object.hasOwn(roster["maria-alvarez-rb"], "exemption"), "Maria has no exemption by default");
  assert.ok(!Object.hasOwn(roster["maria-alvarez-rb"], "hours_by_period"));
  const withExemption = Object.entries(roster).filter(([, m]) => /** @type {any} */ (m).exemption);
  assert.ok(withExemption.length >= 2, "the alternate path needs a member with an exemption");
  for (const [, member] of withExemption) {
    assert.match(/** @type {any} */ (member).exemption.valid_until, /^20\d\d-\d\d-\d\d$/);
    assert.equal(/** @type {any} */ (member).activity_type, "exemption");
    assert.equal(Object.hasOwn(member, "hours_by_period"), false, "a clinic roster holds no hours");
  }
});

test("at least one member has a private clinical note, and at least one has none", async () => {
  const { roster } = await readIssuerConfig();
  const noted = Object.entries(roster).filter(([, m]) => /** @type {any} */ (m).private_note !== undefined);
  assert.ok(noted.length >= 1, "at least one member has a private clinical note");
  assert.ok(Object.values(roster).some((m) => !(/** @type {any} */ (m).private_note)), "and at least one has none");
  for (const [, member] of noted) {
    assert.match(/** @type {any} */ (member).private_note, /^Fictional clinical note: /);
  }
});

test("the config carries no key, no code and no real-looking name or identifier", async () => {
  const text = await readFile(ISSUER_CONFIG_PATH, "utf8");
  const config = JSON.parse(text);
  for (const secret of ["privateJwk", "publicJwk", "codes", "d"]) {
    assert.ok(!Object.hasOwn(config, secret), secret);
  }
  assert.doesNotMatch(text, /"(d|x|kty|crv)"/, "no JWK material");
  assert.doesNotMatch(text, /\b(5139|6402)\b/, "the demo codes live in scripts/world-config.mjs, not here");
  assert.doesNotMatch(text, /\b\d{3}-\d{2}-\d{4}\b/, "no SSN-shaped number");
  assert.doesNotMatch(text, /demo_mode/);
  for (const rosterId of Object.keys(config.roster)) {
    assert.match(rosterId, /^[a-z]+(-[a-z]+)*-rb$/, "a roster_id slug");
  }
});

test("the config becomes a working issuer once the dev overlay adds keys and codes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-cfg-"));
  try {
    const handler = await handlerFrom(ISSUER_CONFIG_PATH, dir);
    const keys = await (await handler(new Request("http://127.0.0.1:8083/riverbend/.well-known/attest-keys.json"))).json();
    assert.equal(keys.ein, "99-1000003");
    assert.equal(keys.issuer_network, "riverbend_health");
    assert.equal(keys.issuer_origin, "http://127.0.0.1:8083");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an exemption category that is not in the bundle's list is refused when the issuer loads", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-cfg-"));
  try {
    const config = await readIssuerConfig();
    for (const bad of ["medical_frailty", "Medically_Frail", "other", "__proto__", "medically_frail "]) {
      const copy = structuredClone(config);
      copy.roster["devon-okoro-rb"].exemption.category = bad;
      const file = path.join(dir, "bad.config.json");
      await writeFile(file, JSON.stringify(copy));
      await assert.rejects(handlerFrom(file, dir), (error) => /exemption category that is not in allowedExemptionCategories/.test(/** @type {Error} */ (error).message) && !/diabetes|nerve/.test(/** @type {Error} */ (error).message), bad);
    }
    // A config that drops the allowed list is still valid for the handler, so the site's own file is what must carry it.
    const copy = structuredClone(config);
    copy.allowedExemptionCategories = ["medically_frail"];
    await writeFile(path.join(dir, "narrow.config.json"), JSON.stringify(copy));
    await assert.rejects(handlerFrom(path.join(dir, "narrow.config.json"), dir), /allowedExemptionCategories/, "lena's category is no longer allowed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
