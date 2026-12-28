import { test } from "node:test";
import assert from "node:assert/strict";

import { DEMO_CODES, SITE_NAMES, WORLD, originOf, portOf } from "../world-config.mjs";

test("the world has the six local sites, each on its own origin", () => {
  assert.deepEqual([...SITE_NAMES].sort(), ["helping-hands", "juniper", "pca-vouchers", "riverbend", "tri-river", "wallet"]);
  const origins = SITE_NAMES.map((name) => originOf(name));
  assert.equal(new Set(origins).size, SITE_NAMES.length, "two sites share an origin");
  const ports = SITE_NAMES.map((name) => portOf(name));
  assert.equal(new Set(ports).size, SITE_NAMES.length, "two sites share a port");
});

test("the origins are exactly the agreed local topology", () => {
  assert.equal(originOf("wallet"), "http://localhost:8080");
  assert.equal(originOf("juniper"), "http://127.0.0.1:8081");
  assert.equal(originOf("tri-river"), "http://127.0.0.1:8082");
  assert.equal(originOf("riverbend"), "http://127.0.0.1:8083");
  assert.equal(originOf("pca-vouchers"), "http://127.0.0.1:8084");
  assert.equal(originOf("helping-hands"), "http://127.0.0.1:8085");
});

test("the wallet is on a different host name from every other site, so the loopback key cookie does not reach it", () => {
  const walletHost = WORLD.wallet.host;
  for (const name of SITE_NAMES.filter((n) => n !== "wallet")) {
    assert.notEqual(WORLD[name].host, walletHost, name);
  }
});

test("each entry is internally consistent and the table is frozen", () => {
  for (const name of SITE_NAMES) {
    const entry = WORLD[name];
    assert.equal(entry.origin, `http://${entry.host}:${entry.port}`, name);
    assert.ok(new URL(entry.origin).origin === entry.origin, name);
    assert.ok(Object.isFrozen(entry), name);
  }
  assert.ok(Object.isFrozen(WORLD));
});

test("an unknown site name is an error, not undefined", () => {
  assert.throws(() => originOf("nope"), /unknown site/i);
  assert.throws(() => portOf("nope"), /unknown site/i);
  assert.throws(() => originOf("__proto__"), /unknown site/i);
});

test("the fixed demo codes are for fictional demo members only: Maria at each issuer (the counterfeit's included), and one clinic member with an exemption", () => {
  assert.deepEqual(DEMO_CODES, { "maria-alvarez-ng": "4821", "maria-alvarez-rk": "7305", "maria-alvarez-rb": "5139", "devon-okoro-rb": "6402", "maria-alvarez-hh": "9917" });
  assert.ok(Object.isFrozen(DEMO_CODES));
});
