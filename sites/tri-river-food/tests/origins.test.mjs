// One documented placeholder per hosted origin, used consistently; no other real-looking domain.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { WORLD } from "../../../scripts/world-config.mjs";
import { SITE_DIR, readIssuerConfig, readJson, readText } from "./site_harness.mjs";

/** The hosted origin placeholder this site documents, replaced at deploy time. */
const SITE_PLACEHOLDER = "tri-river-food.pages.dev";
/** The wallet's hosted origin placeholder, the only browser origin an issuer allows. */
const WALLET_PLACEHOLDER = "hours-wallet.pages.dev";
/** The skill template's default LLM router (hosted Otari), named in the manifest's llm_router. */
const ROUTER = "api.otari.ai";
/** The model proxy's committed placeholder, the free assistant's router in agent-manifest.json. */
const PROXY = "ohl-wallet-proxy.example.workers.dev";
const ALLOWED_HOSTS = new Set([SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ROUTER, PROXY, "127.0.0.1:8081", "127.0.0.1:8082", "localhost:8080", "127.0.0.1", "localhost"]);
const SKIP = new Set(["node_modules", "design", "runtime", "tests", ".dev-keys"]);

/**
 * @param {string} dir - A folder.
 * @returns {Promise<string[]>} Every text file under it that the site publishes or documents, skipping the runtime copy and the tests.
 */
async function publishedTextFiles(dir) {
  /** @type {string[]} */
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await publishedTextFiles(full)));
    } else if (/\.(html|css|js|json|hocon|md)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

test("every URL in the site's own files names the placeholder, the wallet placeholder or a local host", async () => {
  const files = await publishedTextFiles(SITE_DIR);
  assert.ok(files.length > 15);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const [, host] of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)/g)) {
      assert.ok(ALLOWED_HOSTS.has(host), `${path.relative(SITE_DIR, file)} names ${host}`);
    }
  }
});

test("no other real-looking domain name appears in the site's own files", async () => {
  for (const file of await publishedTextFiles(SITE_DIR)) {
    const text = await readFile(file, "utf8");
    for (const [domain] of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|gov|edu|ai)\b/gi)) {
      // "page.dev"-style matches inside the two placeholders, and file names such as site.js, are fine.
      assert.ok([SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ROUTER, PROXY].includes(domain.toLowerCase()), `${path.relative(SITE_DIR, file)} names ${domain}`);
    }
  }
});

test("the local origin in the networks and the manifest is the world's tri-river origin", async () => {
  const origin = WORLD["tri-river"].origin;
  const manifest = await readJson("agent-manifest.json");
  assert.deepEqual(manifest.allowed_peers, [origin]);
  for (const name of ["northgate_pantry", "riverside_kitchen"]) {
    const hocon = await readText(`${name}.hocon`);
    assert.ok(hocon.includes(`"${origin}/tri_river_food"`));
    assert.equal(hocon.match(/https?:\/\/[^"\s]+/g)?.filter((u) => !u.startsWith(origin)).length, 0);
  }
});

test("the issuer configs use the documented placeholders, and the README documents all three", async () => {
  for (const id of ["northgate", "riverside"]) {
    const config = await readIssuerConfig(id);
    assert.equal(config.origin, `https://${SITE_PLACEHOLDER}`);
    assert.deepEqual(config.allowedOrigins, [`https://${WALLET_PLACEHOLDER}`]);
  }
  const readme = await readText("README.md");
  for (const needed of [SITE_PLACEHOLDER, WALLET_PLACEHOLDER, "http://127.0.0.1:8082", "replace"]) {
    assert.ok(readme.includes(needed), `README lacks ${needed}`);
  }
});
