// The two committed issuer configurations: exactly the non-secret fields, matching the pages.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createIssuerHandler } from "@ohl/issuer-worker/src/handler.js";
import { InMemoryStorage } from "@ohl/issuer-worker/src/storage.js";

import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { issuerConfigPath, readIssuerConfig, readText } from "./site_harness.mjs";

const { PANTRIES } = await import("../pantries.js");

const EXPECTED = {
  northgate: {
    network: "northgate_pantry",
    ein: "99-1000001",
    basePath: "/northgate",
    logId: "ohl-northgate",
    capacityByPeriod: { "2026-10": 400, "2026-11": 400 },
    roster: {
      "maria-alvarez-ng": { activity_type: "community_service", hours_by_period: { "2026-10": 52, "2026-11": 40 } },
      "jordan-lee-ng": { activity_type: "community_service", hours_by_period: { "2026-10": 30 } },
      "sam-okafor-ng": { activity_type: "community_service", hours_by_period: { "2026-10": 10 } },
    },
  },
  riverside: {
    network: "riverside_kitchen",
    ein: "99-1000002",
    basePath: "/riverside",
    logId: "ohl-riverside",
    capacityByPeriod: { "2026-10": 300, "2026-11": 300 },
    roster: {
      "maria-alvarez-rk": { activity_type: "community_service", hours_by_period: { "2026-10": 32 } },
      "ana-petrov-rk": { activity_type: "community_service", hours_by_period: { "2026-10": 45 } },
    },
  },
};

const FIELDS = ["allowedOrigins", "basePath", "capacityByPeriod", "debug", "ein", "logId", "network", "origin", "pointOfContact", "roster", "vouchers"];

for (const [id, expected] of Object.entries(EXPECTED)) {
  test(`${id}.config.json holds exactly the agreed non-secret fields and values`, async () => {
    const config = await readIssuerConfig(id);
    assert.deepEqual(Object.keys(config).sort(), FIELDS);
    for (const key of ["network", "ein", "basePath", "logId", "capacityByPeriod", "roster"]) {
      assert.deepEqual(config[key], expected[key], key);
    }
    assert.equal(config.origin, "https://tri-river-food.pages.dev", "the documented deploy placeholder");
    assert.deepEqual(config.allowedOrigins, ["https://hours-wallet.pages.dev"], "the documented wallet placeholder");
    assert.deepEqual(config.vouchers, [], "vouchers are filled in by the trust-anchor script");
    assert.equal(config.debug, false, "debug is on only in the local dev overlay");
  });

  test(`${id}.config.json matches the page's facts`, async () => {
    const config = await readIssuerConfig(id);
    const pantry = PANTRIES[id];
    assert.deepEqual(config.pointOfContact, pantry.contact);
    assert.match(config.pointOfContact.phone, /^555-01\d\d$/);
    assert.equal(config.ein, pantry.ein);
    assert.equal(config.network, pantry.networkName);
    assert.deepEqual(config.capacityByPeriod, pantry.declaredCapacityHours);
    assert.equal(config.basePath, `/${pantry.id}`);
    const page = await readText(`${id}/index.html`);
    assert.ok(page.includes(config.ein) && page.includes(config.pointOfContact.phone));
  });

  test(`${id}.config.json carries no key, no code and no real-looking name`, async () => {
    const text = await readFile(issuerConfigPath(id), "utf8");
    const config = JSON.parse(text);
    for (const secret of ["privateJwk", "publicJwk", "codes", "d"]) {
      assert.ok(!Object.hasOwn(config, secret), secret);
    }
    assert.doesNotMatch(text, /"(d|x|kty|crv)"/, "no JWK material");
    assert.doesNotMatch(text, /\b(4821|7305)\b/, "the demo codes live in scripts/world-config.mjs, not here");
    for (const rosterId of Object.keys(config.roster)) {
      assert.match(rosterId, /^[a-z]+(-[a-z]+)*-(ng|rk)$/, "a roster_id slug");
    }
  });

  test(`${id}.config.json becomes a working issuer once the dev overlay adds keys and codes`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ohl-cfg-"));
    try {
      const { issuer } = await devIssuer({
        file: issuerConfigPath(id),
        keysName: id,
        keysDir: dir,
        origin: "http://127.0.0.1:8082",
        walletOrigin: "http://localhost:8080",
      });
      // createIssuerHandler checks the whole configuration and throws on a bad one.
      const handler = createIssuerHandler({ storage: new InMemoryStorage(), issuer, now: () => new Date("2026-11-19T12:00:00Z") });
      const res = await handler(new Request(`http://127.0.0.1:8082${expected.basePath}/.well-known/attest-keys.json`));
      const keys = await res.json();
      assert.equal(keys.ein, expected.ein);
      assert.equal(keys.issuer_network, expected.network);
      assert.equal(keys.issuer_origin, "http://127.0.0.1:8082");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("the two pantries have different EINs, log ids, base paths and roster ids", async () => {
  const [a, b] = await Promise.all([readIssuerConfig("northgate"), readIssuerConfig("riverside")]);
  for (const key of ["ein", "logId", "basePath", "network"]) {
    assert.notEqual(a[key], b[key], key);
  }
  const ids = [...Object.keys(a.roster), ...Object.keys(b.roster)];
  assert.equal(new Set(ids).size, ids.length);
});
