// One documented placeholder per hosted origin, used consistently; no other real-looking domain.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { WORLD } from "../../../scripts/world-config.mjs";
import { SITE_DIR, readIssuerConfig, readJson, readText } from "./site_harness.mjs";

const SITE_PLACEHOLDER = "helping-hands-hub.pages.dev";
const WALLET_PLACEHOLDER = "hours-wallet.pages.dev";
const ROUTER = "router.helping-hands-hub.example";
/** The model proxy's committed placeholder, the free assistant's router in agent-manifest.json. */
const PROXY = "ohl-wallet-proxy.example.workers.dev";
const ALLOWED_HOSTS = new Set([SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ROUTER, PROXY, "127.0.0.1:8085", "localhost:8080", "127.0.0.1", "localhost"]);
const SKIP = new Set(["node_modules", "design", "runtime", "ledger", "tests", ".dev-keys"]);

/**
 * @param {string} dir - A folder.
 * @returns {Promise<string[]>} Every text file under it that the site publishes or documents.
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

test("every URL in the site's own files names a placeholder, the router placeholder or a local host", async () => {
  const files = await publishedTextFiles(SITE_DIR);
  assert.ok(files.length > 8);
  for (const file of files) {
    for (const [, host] of (await readFile(file, "utf8")).matchAll(/https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)/g)) {
      assert.ok(ALLOWED_HOSTS.has(host), `${path.relative(SITE_DIR, file)} names ${host}`);
    }
  }
});

test("no other real-looking domain name appears, and the router placeholder is a reserved .example name", async () => {
  for (const file of await publishedTextFiles(SITE_DIR)) {
    const text = await readFile(file, "utf8");
    for (const [domain] of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|gov|edu|ai|example)\b/gi)) {
      assert.ok([SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ROUTER, PROXY].includes(domain.toLowerCase()), `${path.relative(SITE_DIR, file)} names ${domain}`);
    }
  }
  assert.ok(ROUTER.endsWith(".example"));
});

test("the world's helping-hands origin is the one local origin the README names, and the placeholders are documented", async () => {
  assert.equal(WORLD["helping-hands"].origin, "http://127.0.0.1:8085");
  const readme = await readText("README.md");
  for (const needed of [SITE_PLACEHOLDER, WALLET_PLACEHOLDER, WORLD["helping-hands"].origin, "replace"]) {
    assert.ok(readme.includes(needed), `README lacks ${needed}`);
  }
  assert.deepEqual((await readJson("agent-manifest.json")).allowed_peers, [WORLD.wallet.origin]);
});

test("the issuer config uses the documented placeholders", async () => {
  const config = await readIssuerConfig();
  assert.equal(config.origin, `https://${SITE_PLACEHOLDER}`);
  assert.deepEqual(config.allowedOrigins, [`https://${WALLET_PLACEHOLDER}`, `https://${SITE_PLACEHOLDER}`]);
});
