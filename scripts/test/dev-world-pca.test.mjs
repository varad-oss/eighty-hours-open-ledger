import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { verifyDetached } from "@ohl/ledger/crypto";
import { canonicalize } from "@ohl/ledger/canonical";
import { isServedPath, RECIPES, startRecipe } from "../dev-world.mjs";
import { WORLD } from "../world-config.mjs";

const SITE = path.resolve(import.meta.dirname, "..", "..", "sites", "pca-vouchers");

test("the pca-vouchers recipe is the static origin at its world port, with no issuers", () => {
  assert.ok(Object.hasOwn(RECIPES, "pca-vouchers"));
  assert.equal(RECIPES["pca-vouchers"].dir, SITE);
  assert.deepEqual(RECIPES["pca-vouchers"].issuers, []);
  assert.equal(WORLD["pca-vouchers"].port, 8084);
});

test("dev-world serves the key and vouchers with CORS, and 404s everything that is not site content", async () => {
  const site = await startRecipe("pca-vouchers", { port: 0 });
  try {
    const get = (/** @type {string} */ p) => fetch(`${site.origin}${p}`, { headers: { Origin: WORLD.wallet.origin } });

    const keysReply = await get("/.well-known/attest-keys.json");
    assert.equal(keysReply.status, 200);
    assert.equal(keysReply.headers.get("access-control-allow-origin"), "*");
    const keys = await keysReply.json();

    const index = await (await get("/vouchers/index.json")).json();
    const first = index.profiles.local[0];
    const voucherReply = await get(`/${first.path}`);
    assert.equal(voucherReply.status, 200);
    assert.equal(voucherReply.headers.get("access-control-allow-origin"), "*");
    const signed = await voucherReply.json();
    assert.equal(await verifyDetached(keys.publicJwk, new TextEncoder().encode(canonicalize(signed.voucher)), signed.sig), true);

    const page = await get("/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /no agent network/i);

    for (const hidden of ["/README.md", "/package.json", "/package-lock.json", "/_headers", "/tests/vouchers.test.mjs", "/tests/", "/node_modules/", "/.env", "/.dev-keys/primary-care-association.json", "/%2e%2e/package.json", "/vouchers/../README.md", "/agent-manifest.json"]) {
      const reply = await get(hidden);
      assert.equal(reply.status, 404, hidden);
    }
    const body = await (await get("/README.md")).text();
    assert.equal(body, "Not found");
  } finally {
    await site.close();
  }
});

test("hosting-only files are never served", () => {
  for (const name of ["/_headers", "/_redirects", "/sub/_headers"]) {
    assert.equal(isServedPath(name), false, name);
  }
  assert.equal(isServedPath("/.well-known/attest-keys.json"), true);
  assert.equal(isServedPath("/vouchers/local/northgate_pantry.json"), true);
});

test("the site's _headers file asks the host for public CORS on everything it publishes", async () => {
  const text = await readFile(path.join(SITE, "_headers"), "utf8");
  assert.match(text, /^\/\*\s*\n\s+Access-Control-Allow-Origin: \*/m);
});

test("only the voucher-only origin sends Access-Control-Allow-Origin: * on everything", async () => {
  for (const name of ["tri-river", "riverbend"]) {
    const site = await startRecipe(name, { port: 0 });
    try {
      for (const p of ["/", "/index.html", "/styles.css"]) {
        const reply = await fetch(`${site.origin}${p}`, { headers: { Origin: WORLD.wallet.origin } });
        assert.notEqual(reply.headers.get("access-control-allow-origin"), "*", `${name} ${p}`);
      }
    } finally {
      await site.close();
    }
  }
});

test("the signer pin is a served public file (T16 reads it) and is not hidden", () => {
  assert.equal(isServedPath("/signer-pin.json"), true);
});
