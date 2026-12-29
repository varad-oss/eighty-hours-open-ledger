// The human page: it works with no assistant, shows the same facts the action reads and the files publish.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { SITE_DIR, readJson, readText } from "./site_harness.mjs";

const coverage = await import("../coverage.js");

/**
 * @param {string} html - A page.
 * @returns {string} Its visible text: tags removed, entities decoded, whitespace collapsed.
 */
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&rsquo;|&#39;/g, "'")
    .replace(/&hellip;/g, "...")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

test("the page is a complete, labelled document with one h1 and the fictional notice", async () => {
  const html = await readText("index.html");
  assert.match(html, /^<!doctype html>\n<html lang="en"( data-copy="[a-z]+")?>/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<title>[^<]*\(fictional\)[^<]*<\/title>/);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.match(html, /class="skip" href="#main"/);
  assert.match(textOf(html), /Fictional state, demo data\./);
  assert.match(textOf(html), /do not belong to any real agency/);
  assert.doesNotMatch(html, /\son[a-z]+=/i, "inline event handlers");
  assert.doesNotMatch(html, /<img\b/, "images would need alt text; there are none");
  assert.deepEqual(html.match(/<script[^>]*>/g), ['<script type="module" src="site.js">']);
});

test("the rules page shows the published bundle's figures, activities and exemption categories", async () => {
  const html = await readText("rules.html");
  const text = textOf(html);
  const bundle = await readJson("rules/medicaid-ce.json");
  assert.ok(text.includes(`version ${bundle.version}`));
  assert.ok(text.includes(`${bundle.requirement_hours_per_month} hours a month`));
  assert.ok(text.includes(`$${bundle.income_alternative.monthly_threshold} a month`));
  assert.ok(text.includes(`$${bundle.income_alternative.hourly_rate} an hour for ${bundle.income_alternative.multiplier} hours`));
  const words = (/** @type {string} */ day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
  assert.ok(text.includes(`allowed through ${words(bundle.evidence_standard.self_attestation_allowed_through)}`));
  assert.ok(text.includes(`From ${words(bundle.evidence_standard.documentation_required_from)}, documents are required`));
  const activities = [...html.matchAll(/<tr data-activity="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(activities, bundle.counted_activity_types);
  const categories = [...html.matchAll(/<tr data-category="([^"]+)">([\s\S]*?)<\/tr>/g)];
  assert.deepEqual(categories.map((m) => m[1]), bundle.exemption_categories);
  for (const [index, category] of coverage.EXEMPTION_CATEGORIES.entries()) {
    assert.ok(textOf(categories[index][2]).includes(category.label), category.id);
  }
  assert.match(html, /<caption>/);
  assert.match(text, /SNAP rules are a placeholder/);
  assert.match(html, /href="rules\/medicaid-ce\.json"/);
});

test("the pages carry the promise, the verification steps and privacy lines, and the limits, word for word from coverage.js", async () => {
  const text = (await Promise.all(["index.html", "rules.html", "desk.html"].map(readText))).map(textOf).join(" ");
  assert.ok(text.includes("The rules are published, and your own device runs them."));
  for (const line of [...coverage.VERIFICATION_STEPS, ...coverage.VERIFICATION_PRIVACY.asks, ...coverage.VERIFICATION_PRIVACY.neverSends, ...coverage.LIMITS]) {
    assert.ok(text.includes(line), `the page lacks "${line.slice(0, 60)}..."`);
  }
  for (const { id, label } of coverage.VERIFICATION_CHECKS) {
    assert.ok(text.replaceAll(" :", ":").includes(`${id}: ${label}`), id);
  }
});

test("the trust tables list the anchors' signers and organizations, with their registration numbers", async () => {
  const html = await readText("organizations.html");
  const text = textOf(html);
  const anchors = await readJson("trust/anchors.hosted.json");
  const signers = [...html.matchAll(/<tr data-signer="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(signers.sort(), Object.keys(anchors.pinned).sort());
  const networks = [...html.matchAll(/<tr data-network="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(networks.sort(), anchors.issuers.map((/** @type {any} */ i) => i.network).sort());
  for (const issuer of anchors.issuers) {
    assert.ok(text.includes(issuer.name) && text.includes(issuer.ein), issuer.network);
  }
  for (const signer of coverage.TRUSTED_SIGNERS) {
    assert.ok(text.includes(signer.name) && text.includes(signer.role), signer.id);
  }
  assert.match(text, /at least two independent trusted signers/);
});

test("the page says the assistant is optional and never claims it sends nothing", async () => {
  const text = textOf(await readText("index.html"));
  assert.match(text, /The assistant is optional: everything above works without it/);
  assert.match(text, /never needs an AI key/);
  assert.match(text, /cannot look up, decide or change anyone's eligibility, case or exemption/);
  assert.doesNotMatch(text, /nothing (is )?sent|no data leaves/i);
});

test("the page holds no case number, personal name, SSN or secret", async () => {
  const text = textOf(await readText("index.html"));
  assert.doesNotMatch(text, /JNP-|Maria|Alvarez|Okoro|\bSSN\b|social security/i);
  assert.doesNotMatch(text, /\b\d{3}-\d{2}-\d{4}\b/);
  assert.doesNotMatch(text, /privateJwk|BEGIN [A-Z ]*KEY/);
});

test("every local link and file the pages use exists, and every in-page anchor has a target", async () => {
  for (const page of ["index.html", "rules.html", "organizations.html", "desk.html", "verify.html", "stress.html"]) {
    const html = await readText(page);
    for (const [, , target] of html.matchAll(/\b(href|src)="([^"#:]*)(?:#[^"]*)?"/g)) {
      if (target === "" || target === "./") {
        continue;
      }
      await access(path.join(SITE_DIR, target));
    }
    for (const [, anchor] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(html.includes(`id="${anchor}"`), `${page}: #${anchor} has no target`);
    }
  }
  assert.ok((await readText("index.html")).includes('id="assistant"'));
});

test("_headers sends a Content-Security-Policy with frame-ancestors 'none' for every HTML page, and the bridge is left framable", async () => {
  const headers = await readText("_headers");
  const blocks = new Map();
  /** @type {string | null} */
  let route = null;
  for (const line of headers.split("\n")) {
    if (/^\S/.test(line)) {
      route = line.trim();
      blocks.set(route, []);
    } else if (route !== null && line.trim() !== "") {
      blocks.get(route).push(line.trim());
    }
  }
  for (const page of ["/", "/index.html", "/rules.html", "/organizations.html", "/desk.html", "/verify.html", "/stress.html"]) {
    assert.ok(blocks.get(page)?.includes("Content-Security-Policy: frame-ancestors 'none'"), `${page} has no frame-ancestors 'none'`);
  }
  for (const [name, lines] of blocks) {
    if (name.startsWith("/bridge")) {
      assert.fail(`the bridge must stay framable: ${name} ${lines.join(";")}`);
    }
  }
  assert.doesNotMatch(headers, /X-Frame-Options/i);
});
