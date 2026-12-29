// The human pages: they work with no assistant, and they show the same facts the action reads.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { startSite } from "../../../scripts/dev-world.mjs";
import { SITE_DIR, readIssuerConfig, readText } from "./site_harness.mjs";

const { HOURS_CONFIRMATION, NETWORK, PANTRIES, PANTRY_IDS } = await import("../pantries.js");
const PAGES = ["index.html", "northgate/index.html", "riverside/index.html", "coordinators.html"];

/**
 * @param {string} html - A page.
 * @returns {string} Its visible text: tags removed, entities for quotes and spaces decoded, whitespace collapsed.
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

test("every page is a complete, labelled document with one h1 and the fictional notice", async () => {
  for (const file of PAGES) {
    const html = await readText(file);
    assert.match(html, /^<!doctype html>\n<html lang="en"( data-copy="[a-z]+")?>/, file);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, file);
    assert.match(html, /<title>[^<]*(\(fictional\)|Tri-River)[^<]*<\/title>/, file);
    assert.equal(html.match(/<h1\b/g)?.length, 1, `${file}: one h1`);
    assert.match(html, /class="skip" href="#main"/, file);
    assert.match(textOf(html), /Fictional organization, demo data\./, `${file}: the fictional banner`);
    assert.match(textOf(html), /do not belong to any real organization/, file);
    assert.doesNotMatch(html, /\son[a-z]+=/i, `${file}: inline event handlers`);
    assert.doesNotMatch(html, /<img\b/, `${file}: images would need alt text; there are none`);
  }
});

test("the pantry pages need no script at all, and the home page loads only the assistant's", async () => {
  for (const file of PAGES.slice(1, 3)) {
    assert.doesNotMatch(await readText(file), /<script\b/, file);
  }
  assert.deepEqual((await readText("index.html")).match(/<script[^>]*>/g), ['<script type="module" src="site.js">']);
  assert.deepEqual((await readText("coordinators.html")).match(/<script[^>]*>/g), ['<script type="module" src="coordinators.js">']);
});

test("each pantry page shows its facts, its whole shift schedule and its rules", async () => {
  for (const id of PANTRY_IDS) {
    const pantry = PANTRIES[id];
    const html = await readText(`${id}/index.html`);
    const text = textOf(html);
    for (const fact of [pantry.name, pantry.whatItDoes, pantry.address, pantry.ein, pantry.contact.name, pantry.contact.phone, pantry.kind]) {
      assert.ok(text.includes(fact), `${id} page lacks "${fact}"`);
    }
    assert.match(html, new RegExp(`href="tel:${pantry.contact.phone}"`));
    for (const [month, hours] of Object.entries(pantry.declaredCapacityHours)) {
      assert.ok(month.startsWith("2026-"));
      assert.ok(text.includes(`Up to ${hours} volunteer hours a month`), `${id} capacity ${hours}`);
    }
    for (const rule of pantry.volunteerRules) {
      assert.ok(text.includes(rule), `${id} page lacks the rule "${rule}"`);
    }
    // The shift table is the schedule: one row per shift, with the data's day, times, role and head count.
    const rows = [...html.matchAll(/<tr data-shift="([^"]+)">([\s\S]*?)<\/tr>/g)];
    assert.deepEqual(rows.map((r) => r[1]), pantry.shifts.map((s) => s.id), `${id} shift rows`);
    for (const [index, shift] of pantry.shifts.entries()) {
      const row = rows[index][2];
      assert.ok(row.includes(`>${shift.day}</th>`), shift.id);
      assert.ok(row.includes(`<time datetime="${shift.start}">${twelveHour(shift.start)}</time>`), `${shift.id} start`);
      assert.ok(row.includes(`<time datetime="${shift.end}">${twelveHour(shift.end)}</time>`), `${shift.id} end`);
      assert.ok(row.includes(`<td>${shift.role}</td>`), `${shift.id} role`);
      assert.ok(row.includes(`<td>${shift.volunteersNeeded}</td>`), `${shift.id} head count`);
    }
    assert.match(html, /<caption>Weekly volunteer shifts at /);
    assert.equal(html.match(/<th scope="col">/g)?.length, 4);
  }
});

test("each pantry page explains how hours are confirmed and what the volunteer portal is and is not", async () => {
  for (const file of PAGES.slice(1, 3)) {
    const text = textOf(await readText(file));
    for (const line of [...HOURS_CONFIRMATION.steps, ...HOURS_CONFIRMATION.limits]) {
      assert.ok(text.includes(line), `${file} lacks "${line.slice(0, 50)}..."`);
    }
    for (const phrase of ["volunteer portal is not an account", "no login, password or profile", "You never type your code into this website", "a code", "Hours Wallet", "signed statement"]) {
      assert.ok(text.includes(phrase), `${file} lacks "${phrase}"`);
    }
  }
});

test("the pages say the assistant is optional, and the pantry pages point to the home page's assistant", async () => {
  assert.match(textOf(await readText("index.html")), /The assistant is optional: everything above works without it/);
  assert.match(textOf(await readText("index.html")), /never needs an AI key/);
  for (const file of PAGES.slice(1, 3)) {
    const html = await readText(file);
    assert.match(textOf(html), /It is optional: this page works without it, and it cannot look up or issue anyone's hours/, file);
    assert.match(html, /href="\.\.\/#assistant"/, file);
  }
});

test("the home page lists both member sites, links to them and shows the network office", async () => {
  const html = await readText("index.html");
  const text = textOf(html);
  assert.ok(text.includes(NETWORK.whatItDoes) && text.includes(NETWORK.phone));
  for (const id of PANTRY_IDS) {
    assert.ok(html.includes(`<a href="${id}/">${PANTRIES[id].name}</a>`));
    assert.ok(html.includes(`href="${id}/#shifts"`));
    assert.ok(text.includes(PANTRIES[id].whatItDoes) && text.includes(PANTRIES[id].contact.phone));
  }
});

test("the pages name no volunteer and claim no one's hours", async () => {
  const roster = await Promise.all(["northgate", "riverside"].map((id) => readIssuerConfig(id)));
  const names = new Set(["Maria", "Alvarez", "Jordan", "Okafor", "Petrov"]);
  for (const file of PAGES) {
    const text = textOf(await readText(file));
    for (const name of names) {
      assert.ok(!text.includes(name), `${file} names ${name}`);
    }
    for (const config of roster) {
      for (const id of Object.keys(config.roster)) {
        assert.ok(!text.includes(id), `${file} shows the roster id ${id}`);
      }
    }
    assert.doesNotMatch(text, /\b(4821|7305)\b/, `${file} shows a demo code`);
  }
});

test("every local link and file the pages use exists, and every in-page anchor has a target", async () => {
  for (const file of PAGES) {
    const html = await readText(file);
    const folder = path.dirname(file);
    for (const [, , target] of html.matchAll(/\b(href|src)="([^"#:]*)(?:#[^"]*)?"/g)) {
      if (target === "" || target.startsWith("tel:")) {
        continue;
      }
      const resolved = path.join(SITE_DIR, folder, target);
      await access(target.endsWith("/") ? path.join(resolved, "index.html") : resolved);
    }
    for (const [, anchor] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(html.includes(`id="${anchor}"`), `${file}: #${anchor} has no target`);
    }
  }
  assert.match(await readText("northgate/index.html"), /href="\.\.\/#assistant"/);
  assert.ok((await readText("index.html")).includes('id="assistant"'));
});

test("served over HTTP, the site's tests, notes, package file and issuer rosters are not published", async () => {
  const site = await startSite({ dir: SITE_DIR, port: 0 });
  try {
    for (const hidden of ["/tests/issuance.test.mjs", "/tests/site_harness.mjs", "/package.json", "/README.md", "/issuer/northgate.config.json", "/issuer/riverside.config.json", "/node_modules/", "/tri_river_food.hocon", "/.env"]) {
      assert.equal((await fetch(`${site.origin}${hidden}`)).status, 404, hidden);
    }
    for (const shown of ["/index.html", "/northgate/", "/riverside/", "/runtime/index.js", "/.well-known/nsdeploy.json", "/.well-known/nsdeploy-agent.json", "/styles.css", "/site.js", "/pantries.js"]) {
      assert.equal((await fetch(`${site.origin}${shown}`)).status, 200, shown);
    }
  } finally {
    await site.close();
  }
});

test("served over HTTP, the pantry pages carry their shift tables, and the page works though no assistant boots", async () => {
  const site = await startSite({ dir: SITE_DIR, port: 0 });
  try {
    for (const id of PANTRY_IDS) {
      const res = await fetch(`${site.origin}/${id}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      const body = await res.text();
      for (const shift of PANTRIES[id].shifts) {
        assert.ok(body.includes(`data-shift="${shift.id}"`));
      }
    }
    // The assistant's files are public, with the CORS header the skill asks for, but the pages need none of them.
    for (const file of ["/agent-manifest.json", "/tri_river_food.network.json", "/northgate_pantry.network.json", "/riverside_kitchen.network.json", "/links.json", "/agent-mcp.json", "/.well-known/nsdeploy.json", "/.well-known/nsdeploy-agent.json"]) {
      const res = await fetch(`${site.origin}${file}`);
      assert.equal(res.status, 200, file);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", file);
    }
    const bridge = await fetch(`${site.origin}/bridge/action-bridge.html`);
    assert.equal(bridge.status, 200);
    assert.equal(bridge.headers.get("x-frame-options"), null);
    assert.equal(bridge.headers.get("content-security-policy"), null);
    const worker = await fetch(`${site.origin}/runtime/sandbox-worker.js`);
    assert.match(worker.headers.get("content-security-policy") ?? "", /default-src 'none'; script-src blob:/);
  } finally {
    await site.close();
  }
});
