// One documented placeholder per hosted origin, used consistently; no other real-looking domain.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { WORLD } from "../../../scripts/world-config.mjs";
import { SITE_DIR, readJson, readText } from "./site_harness.mjs";

/** The hosted origin placeholder this site documents, replaced at deploy time. */
const SITE_PLACEHOLDER = "juniper-coverage.pages.dev";
const WALLET_PLACEHOLDER = "hours-wallet.pages.dev";
/** The organizations' hosted placeholders: the verify page may fetch public keys and logs from exactly these. */
const ISSUER_PLACEHOLDERS = ["riverbend-health.pages.dev", "tri-river-food.pages.dev", "pca-vouchers.pages.dev"];
/** The skill template's default LLM router (hosted Otari), named in the manifest's llm_router. */
const ROUTER = "api.otari.ai";
/** The model proxy's committed placeholder, the free assistant's router in agent-manifest.json. */
const PROXY = "ohl-wallet-proxy.example.workers.dev";
const ALLOWED_HOSTS = new Set(["www.govinfo.gov", SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ...ISSUER_PLACEHOLDERS, ROUTER, PROXY, "127.0.0.1:8081", "127.0.0.1:8082", "127.0.0.1:8083", "127.0.0.1:8084", "localhost:8080", "127.0.0.1", "localhost"]);
/** The federal rule the organizations page quotes. */
const RULE = "www.govinfo.gov";
const ALLOWED_DOMAINS = new Set([RULE, SITE_PLACEHOLDER, WALLET_PLACEHOLDER, ...ISSUER_PLACEHOLDERS, ROUTER, PROXY]);
const SKIP = new Set(["node_modules", "design", "runtime", "ledger", "tests", ".dev-keys"]);

/**
 * @param {string} dir - A folder.
 * @returns {Promise<string[]>} Every text file under it that the site publishes or documents, skipping copies and tests.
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

test("every URL in the site's own files names a placeholder or a local host of the world", async () => {
  const files = await publishedTextFiles(SITE_DIR);
  assert.ok(files.length > 15);
  for (const file of files) {
    for (const [, host] of (await readFile(file, "utf8")).matchAll(/https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)/g)) {
      // The capacity drill's made-up organization has a reserved `.invalid` name, which can never resolve.
      const drillName = path.relative(SITE_DIR, file) === "drill.js" && host.endsWith("drill.invalid");
      assert.ok(ALLOWED_HOSTS.has(host) || drillName, `${path.relative(SITE_DIR, file)} names ${host}`);
    }
  }
});

test("no other real-looking domain name appears in the site's own files", async () => {
  for (const file of await publishedTextFiles(SITE_DIR)) {
    const text = await readFile(file, "utf8");
    for (const [domain] of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|gov|edu|ai)\b/gi)) {
      assert.ok(ALLOWED_DOMAINS.has(domain.toLowerCase()), `${path.relative(SITE_DIR, file)} names ${domain}`);
    }
  }
});

test("the verify page may connect only to its own origin and to the anchors' organizations", async () => {
  const html = await readText("verify.html");
  const connect = /connect-src ([^;"]+)/.exec(html)?.[1].split(" ") ?? [];
  assert.ok(connect.includes("'self'"));
  const allowed = new Set(connect.filter((s) => s !== "'self'"));
  for (const profile of ["local", "hosted"]) {
    const anchors = await readJson(`trust/anchors.${profile}.json`);
    for (const issuer of anchors.issuers) {
      assert.ok(allowed.has(issuer.origin), `${profile}: the CSP does not allow ${issuer.origin}`);
    }
  }
  // Nothing else: every allowed source is an issuer origin from some profile.
  const issuerOrigins = new Set();
  for (const profile of ["local", "hosted"]) {
    for (const issuer of (await readJson(`trust/anchors.${profile}.json`)).issuers) {
      issuerOrigins.add(issuer.origin);
    }
  }
  for (const source of allowed) {
    assert.ok(issuerOrigins.has(source), `the CSP allows ${source}, which no anchors file names`);
  }
});

test("the manifest has no peers, and the world's juniper origin is the one local origin the README names", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.deepEqual(manifest.allowed_peers, []);
  assert.equal(WORLD.juniper.origin, "http://127.0.0.1:8081");
  const readme = await readText("README.md");
  for (const needed of [SITE_PLACEHOLDER, WALLET_PLACEHOLDER, WORLD.juniper.origin, "replace"]) {
    assert.ok(readme.includes(needed), `README lacks ${needed}`);
  }
});

test("the anchors' profiles name this site's placeholder and the world origin", async () => {
  assert.equal((await readJson("trust/anchors.hosted.json")).juniper_origin, `https://${SITE_PLACEHOLDER}`);
  assert.equal((await readJson("trust/anchors.local.json")).juniper_origin, WORLD.juniper.origin);
});
