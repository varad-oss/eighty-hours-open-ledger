// The human page: it works with no assistant, shows the same facts the action reads, and says
// plainly what the clinic does not share.
import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { startSite } from "../../../scripts/dev-world.mjs";
import { SITE_DIR, bundleCategories, readIssuerConfig, readText } from "./site_harness.mjs";

const { CLINIC, EXEMPTION_CATEGORIES, EXEMPTION_CONFIRMATION } = await import("../clinic.js");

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
    .replace(/&middot;/g, "·")
    .replace(/&hellip;/g, "...")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

/**
 * @param {string} time - `HH:MM`.
 * @returns {string} The 12-hour text the page shows, such as "8:30 am".
 */
function twelveHour(time) {
  const [h, m] = time.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

test("the page is a complete, labelled document with one h1 and the fictional notice", async () => {
  const html = await readText("index.html");
  assert.match(html, /^<!doctype html>\n<html lang="en"( data-copy="[a-z]+")?>/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<title>[^<]*\(fictional\)[^<]*<\/title>/);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.match(html, /class="skip" href="#main"/);
  assert.match(textOf(html), /Fictional organization, demo data\./);
  assert.match(textOf(html), /do not belong to any real organization/);
  assert.doesNotMatch(html, /\son[a-z]+=/i, "inline event handlers");
  assert.doesNotMatch(html, /<img\b/, "images would need alt text; there are none");
  assert.deepEqual(html.match(/<script[^>]*>/g), ['<script type="module" src="site.js">']);
});

test("the page shows the clinic's facts, its front-desk hours and its services", async () => {
  const html = await readText("index.html");
  const text = textOf(html);
  for (const fact of [CLINIC.name, CLINIC.whatItDoes, CLINIC.address, CLINIC.ein, CLINIC.contact.name, CLINIC.contact.phone, ...CLINIC.services]) {
    assert.ok(text.includes(fact), `the page lacks "${fact}"`);
  }
  assert.match(html, new RegExp(`href="tel:${CLINIC.contact.phone}"`));
  const rows = [...html.matchAll(/<tr data-hours="(\d+)">([\s\S]*?)<\/tr>/g)];
  assert.equal(rows.length, CLINIC.frontDeskHours.length);
  for (const [index, hours] of CLINIC.frontDeskHours.entries()) {
    assert.ok(rows[index][2].includes(`>${hours.days}</th>`), hours.days);
    assert.ok(rows[index][2].includes(`<time datetime="${hours.open}">${twelveHour(hours.open)}</time>`), `${hours.days} open`);
    assert.ok(rows[index][2].includes(`<time datetime="${hours.close}">${twelveHour(hours.close)}</time>`), `${hours.days} close`);
  }
});

test("the page carries the data-minimising promise and lists what is and is not shared, word for word", async () => {
  const text = textOf(await readText("index.html"));
  assert.ok(text.includes("We confirm a category, never your diagnosis."));
  assert.match(text, /The statement says only a category and a valid-until date/);
  for (const line of [...EXEMPTION_CONFIRMATION.shared, ...EXEMPTION_CONFIRMATION.neverShared, ...EXEMPTION_CONFIRMATION.steps, ...EXEMPTION_CONFIRMATION.limits]) {
    assert.ok(text.includes(line), `the page lacks "${line.slice(0, 60)}..."`);
  }
  for (const phrase of ["exemption portal is not an account", "no login, password or profile", "You never type your code into this website", "a code", "Hours Wallet", "signed statement"]) {
    assert.ok(text.includes(phrase), `the page lacks "${phrase}"`);
  }
});

test("the categories table lists the state's categories in order, and says which the clinic confirms", async () => {
  const html = await readText("index.html");
  assert.deepEqual(EXEMPTION_CATEGORIES.map((c) => c.id), await bundleCategories());
  const rows = [...html.matchAll(/<tr data-category="([^"]+)">([\s\S]*?)<\/tr>/g)];
  assert.deepEqual(rows.map((r) => r[1]), EXEMPTION_CATEGORIES.map((c) => c.id));
  for (const [index, category] of EXEMPTION_CATEGORIES.entries()) {
    const row = textOf(rows[index][2]);
    assert.ok(row.includes(category.label) && row.includes(category.meaning), category.id);
    assert.ok(row.includes(category.clinicConfirms ? "This clinic can confirm" : "Not confirmed by this clinic"), category.id);
  }
  assert.match(html, /<caption>/);
});

test("the page says the assistant is optional and never claims it sends nothing", async () => {
  const text = textOf(await readText("index.html"));
  assert.match(text, /The assistant is optional: everything above works without it/);
  assert.match(text, /never needs an AI key/);
  assert.match(text, /cannot issue, look up or reveal anyone's exemption, record or diagnosis/);
  assert.doesNotMatch(text, /nothing (is )?sent|no data leaves/i);
});

test("the page names no patient, shows no roster id or code, and holds no clinical note or condition", async () => {
  const text = textOf(await readText("index.html"));
  const config = await readIssuerConfig();
  for (const [id, member] of Object.entries(config.roster)) {
    assert.ok(!text.includes(id), `the page shows the roster id ${id}`);
    for (const part of id.split("-").slice(0, -1)) {
      assert.ok(!new RegExp(`\\b${part}\\b`, "i").test(text), `the page names ${part}`);
    }
    if (member.private_note) {
      assert.ok(!text.includes(member.private_note));
    }
  }
  assert.doesNotMatch(text, /\b(5139|6402)\b/, "a demo code");
  assert.doesNotMatch(text, /diabetes|nerve|feet|specialist care/i, "a condition from a note");
  assert.doesNotMatch(text, /\bSSN\b|social security/i);
});

test("every local link and file the page uses exists, and every in-page anchor has a target", async () => {
  const html = await readText("index.html");
  for (const [, , target] of html.matchAll(/\b(href|src)="([^"#:]*)(?:#[^"]*)?"/g)) {
    if (target === "" || target.startsWith("tel:")) {
      continue;
    }
    await access(path.join(SITE_DIR, target));
  }
  for (const [, anchor] of html.matchAll(/href="#([^"]+)"/g)) {
    assert.ok(html.includes(`id="${anchor}"`), `#${anchor} has no target`);
  }
  assert.ok(html.includes('id="assistant"'));
});

test("no file the site publishes contains a private note, a clinical word from one, a roster id or a code", async () => {
  const config = await readIssuerConfig();
  const secrets = [];
  for (const [id, member] of Object.entries(config.roster)) {
    secrets.push(id);
    if (member.private_note) {
      secrets.push(member.private_note, ...["diabetes", "nerve damage", "both feet"]);
    }
  }
  secrets.push("5139", "6402");
  /** @param {string} dir */
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (["node_modules", "tests"].includes(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(html|css|js|mjs|json|hocon|md|txt)$/.test(entry.name)) {
        const text = await readFile(full, "utf8");
        for (const secret of secrets) {
          assert.ok(!text.includes(secret), `${path.relative(SITE_DIR, full)} contains "${secret.slice(0, 30)}"`);
        }
      }
    }
  }
  await walk(SITE_DIR);
});

test("served over HTTP, the site's tests, notes, package file and hocon are not published, and the page and public files are", async () => {
  const site = await startSite({ dir: SITE_DIR, port: 0 });
  try {
    for (const hidden of ["/tests/issuance.test.mjs", "/tests/site_harness.mjs", "/package.json", "/README.md", "/issuer/riverbend.config.json", "/riverbend.config.json", "/node_modules/", "/riverbend_health.hocon", "/.env"]) {
      assert.equal((await fetch(`${site.origin}${hidden}`)).status, 404, hidden);
    }
    for (const shown of ["/index.html", "/", "/runtime/index.js", "/.well-known/nsdeploy.json", "/.well-known/nsdeploy-agent.json", "/styles.css", "/site.js", "/clinic.js", "/site-actions.js"]) {
      assert.equal((await fetch(`${site.origin}${shown}`)).status, 200, shown);
    }
    const page = await (await fetch(`${site.origin}/`)).text();
    assert.ok(page.includes("We confirm a category, never your diagnosis."));
    for (const file of ["/agent-manifest.json", "/riverbend_health.network.json", "/links.json", "/agent-mcp.json", "/.well-known/nsdeploy.json", "/.well-known/nsdeploy-agent.json"]) {
      const res = await fetch(`${site.origin}${file}`);
      assert.equal(res.status, 200, file);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", file);
    }
    const bridge = await fetch(`${site.origin}/bridge/action-bridge.html`);
    assert.equal(bridge.status, 200);
    assert.equal(bridge.headers.get("x-frame-options"), null);
    const worker = await fetch(`${site.origin}/runtime/sandbox-worker.js`);
    assert.match(worker.headers.get("content-security-policy") ?? "", /default-src 'none'; script-src blob:/);
  } finally {
    await site.close();
  }
});
