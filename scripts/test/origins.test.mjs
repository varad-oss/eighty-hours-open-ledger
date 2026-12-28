import { test } from "node:test";
import assert from "node:assert/strict";

import { checkOrigins, isHostedOrigin, loadOrigins, HOSTED_SITES, HOSTED_WORKERS } from "../origins.mjs";

test("a hosted origin is a public https origin and nothing else", () => {
  for (const good of ["https://hours-wallet.pages.dev", "https://ohl-wallet-proxy.someone.workers.dev", "https://wallet.example.org:8443"]) {
    assert.equal(isHostedOrigin(good), true, good);
  }
  for (const bad of ["http://hours-wallet.pages.dev", "https://localhost", "https://a.localhost", "https://127.0.0.1:8080", "https://[::1]", "https://0.0.0.0", "https://ohl-wallet-proxy.example.workers.dev", "https://hours-wallet.pages.dev/", "https://hours-wallet.pages.dev/v1", "", null, 7]) {
    assert.equal(isHostedOrigin(bad), false, String(bad));
  }
});

test("the committed config names every site and worker, each with its own origin", async () => {
  const origins = await loadOrigins();
  assert.deepEqual(Object.keys(origins.sites).sort(), [...HOSTED_SITES].sort());
  assert.deepEqual(Object.keys(origins.workers).sort(), [...HOSTED_WORKERS].sort());
});

test("a missing, shared, unknown or local address is refused by name", async () => {
  const good = await loadOrigins();
  const change = (/** @type {(c: any) => void} */ edit) => {
    const copy = structuredClone(good);
    edit(copy);
    return () => checkOrigins(copy);
  };
  assert.throws(change((c) => delete c.sites["pca-vouchers"]), /sites\.pca-vouchers/);
  assert.throws(change((c) => (c.workers["wallet-proxy"] = "http://127.0.0.1:8787")), /workers\.wallet-proxy/);
  assert.throws(change((c) => (c.sites["riverbend-health"] = c.sites["pca-vouchers"])), /its own origin/);
  assert.throws(change((c) => (c.sites["extra"] = "https://extra.pages.dev")), /sites\.extra is not a known name/);
});
