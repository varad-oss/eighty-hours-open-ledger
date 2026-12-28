import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { isServedPath, RECIPES, startRecipe } from "../dev-world.mjs";
import { WORLD } from "../world-config.mjs";

const SITE = path.resolve(import.meta.dirname, "..", "..", "sites", "juniper-coverage");

test("the juniper recipe is the relying-party origin at its world port, with no issuers", () => {
  assert.ok(Object.hasOwn(RECIPES, "juniper"));
  assert.equal(RECIPES.juniper.dir, SITE);
  assert.deepEqual(RECIPES.juniper.issuers, []);
  assert.equal(WORLD.juniper.port, 8081);
  assert.equal(WORLD.juniper.origin, "http://127.0.0.1:8081");
});

test("dev-world serves the rules, form, anchors and verify page with CORS, and 404s everything that is not site content", async () => {
  const site = await startRecipe("juniper", { port: 0 });
  try {
    const get = (/** @type {string} */ p) => fetch(`${site.origin}${p}`, { headers: { Origin: WORLD.wallet.origin } });
    for (const shown of ["/", "/verify.html", "/verify.js", "/rules/medicaid-ce.json", "/rules/snap-abawd.json", "/forms/community-engagement-report.html", "/trust/anchors.local.json", "/trust/anchors.hosted.json", "/trust/vouchers/local/northgate_pantry.json", "/.well-known/attest-keys.json", "/agent-manifest.json"]) {
      const reply = await get(shown);
      assert.equal(reply.status, 200, shown);
      assert.equal(reply.headers.get("access-control-allow-origin"), "*", shown);
    }
    for (const hidden of ["/README.md", "/package.json", "/_headers", "/juniper_coverage.hocon", "/tests/rules.test.mjs", "/tests/", "/node_modules/", "/.env", "/.dev-keys/juniper-state-registry.json", "/%2e%2e/package.json", "/trust/../README.md"]) {
      assert.equal((await get(hidden)).status, 404, hidden);
    }
  } finally {
    await site.close();
  }
});

test("the site's _headers asks the host for public CORS on the public files, a strict referrer policy, and no sniffing", async () => {
  const text = await readFile(path.join(SITE, "_headers"), "utf8");
  for (const route of ["/rules/*", "/forms/*", "/trust/*", "/.well-known/*"]) {
    assert.match(text, new RegExp(`^${route.replace(/[/*.]/g, "\\$&")}\\s*\\n(\\s+.+\\n)*?\\s+Access-Control-Allow-Origin: \\*`, "m"), route);
  }
  assert.match(text, /Referrer-Policy: no-referrer/);
  assert.match(text, /X-Content-Type-Options: nosniff/);
  assert.equal(isServedPath("/_headers"), false);
});
