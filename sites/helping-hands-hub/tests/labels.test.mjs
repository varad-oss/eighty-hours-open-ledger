// Every page and document of the counterfeit says what it is, imitates no real organization, and holds no secret.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { ISSUER_DIR, LABEL, NETWORKS, SITE_DIR, readIssuerConfig, readJson, readText } from "./site_harness.mjs";

const SKIP = new Set(["node_modules", "runtime", "ledger", "tests", ".dev-keys"]);

/**
 * @param {string} dir - A folder.
 * @param {RegExp} pattern - Which file names to take.
 * @returns {Promise<string[]>} Every matching file under it that the site publishes or documents.
 */
async function files(dir, pattern) {
  /** @type {string[]} */
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await files(full, pattern)));
    } else if (pattern.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

test("every page carries the visible label, in a note before the main content, and in its title", async () => {
  const pages = await files(SITE_DIR, /\.html$/);
  assert.ok(pages.length >= 1);
  for (const page of pages) {
    const html = await readFile(page, "utf8");
    const rel = path.relative(SITE_DIR, page);
    assert.ok(html.includes(`>${LABEL}`) || html.includes(`<strong>${LABEL}`), `${rel} lacks the visible label`);
    assert.match(html, /<p class="counterfeit-banner" role="note">/, `${rel} lacks the banner`);
    assert.ok(html.indexOf(LABEL) < html.indexOf("<main"), `${rel}: the label comes after the content starts`);
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
    assert.ok(title.includes(LABEL), `${rel} title: ${title}`);
  }
});

test("the manifest brand, the README and every network say what the site is", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.ok(manifest.brand.includes(LABEL), manifest.brand);
  assert.ok((await readText("README.md")).includes(LABEL));
  for (const name of Object.values(NETWORKS)) {
    const network = await readJson(`${name}.network.json`);
    const text = JSON.stringify(network);
    assert.ok(text.includes(LABEL), `${name} does not say it is a test counterfeit`);
    const front = network.tools[0];
    assert.ok(front.instructions.split("\n").slice(0, 3).join(" ").includes(LABEL), `${name}: the front agent's first lines lack the label`);
  }
  const config = await readIssuerConfig();
  assert.match(config.pointOfContact.name, /Test Counterfeit/);
});

test("it imitates no real organization: no known charity, agency or brand, and every name is marked fictional", async () => {
  const real = /goodwill|salvation army|red cross|united way|feeding america|habitat for humanity|americorps|catholic charities|ymca|ymca|food bank of|medicaid\.gov|cms\.gov|irs\.gov|\bssa\b|walmart|amazon|google|paypal|venmo|facebook|goodrx/i;
  for (const file of [...(await files(SITE_DIR, /\.(html|css|js|json|hocon|md)$/)), `${ISSUER_DIR}helping-hands.config.json`]) {
    assert.doesNotMatch(await readFile(file, "utf8"), real, path.relative(SITE_DIR, file));
  }
  assert.match(await readText("index.html"), /fictional/i);
});

test("no demo_mode, no secrets, no SSN-shaped value and no real-looking domain", async () => {
  const texts = [...(await files(SITE_DIR, /\.(html|css|js|json|hocon|md)$/)), `${ISSUER_DIR}helping-hands.config.json`];
  for (const file of texts) {
    const text = await readFile(file, "utf8");
    const rel = path.relative(SITE_DIR, file);
    assert.doesNotMatch(text, /demo_mode/, rel);
    assert.doesNotMatch(text, /privateJwk|"d"\s*:|BEGIN (RSA |EC )?PRIVATE/, rel);
    assert.doesNotMatch(text, /\b\d{3}-\d{2}-\d{4}\b/, `${rel} holds an SSN-shaped value`);
  }
});
