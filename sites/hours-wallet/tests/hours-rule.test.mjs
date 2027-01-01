// The one read other sites may call: the federal rule in the rights page's own words, and nothing about a visitor.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { registerActions } from "../bridge/bridge-actions.js";
import { readHoursRule } from "../hours-rule.js";

const file = (/** @type {string} */ name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");
const words = JSON.parse(await file("i18n/en.json"));
const serve = (/** @type {any} */ body, status = 200) => /** @type {any} */ (async () => new Response(JSON.stringify(body), { status }));

test("the rule's facts are the rights page's own sentences, with its source", async () => {
  const rule = await readHoursRule(serve(words));
  assert.equal(rule.ok, true);
  assert.deepEqual(rule.what_counts, [words["rights.count.1"], words["rights.count.2"], words["rights.count.3"]]);
  assert.equal(rule.volunteering, words["rights.vol"]);
  assert.equal(rule.if_refused, words["rights.no"]);
  assert.ok((await file("rights.html")).includes(`href="${rule.source_url}"`), "the source is the one the page links");
  assert.match(String(rule.page), /\/rights\.html$/);
  assert.match(String(rule.note), /not legal advice/);
});

test("a missing sentence or an unreadable text is an error, never a rule with a gap", async () => {
  const { "rights.time": _gone, ...rest } = words;
  await assert.rejects(readHoursRule(serve(rest)), /no rights\.time/);
  await assert.rejects(readHoursRule(serve({}, 503)), /answered 503/);
});

test("the bridge shares that one read with every site, and its code cannot reach the wallet", async () => {
  /** @type {any[]} */
  const shared = [];
  registerActions({ register: (d) => shared.push(d) });
  assert.deepEqual(shared.map((d) => [d.name, d.effect, d.availability, d.callerOrigins]), [["get_hours_rule", "read", "bridge", ["*"]]]);
  assert.deepEqual(shared[0].inputSchema, { type: "object", additionalProperties: false, properties: {} });
  for (const [name, allowed] of /** @type {const} */ ([["bridge/bridge-actions.js", ["../hours-rule.js"]], ["hours-rule.js", []]])) {
    const source = await file(name);
    assert.deepEqual([...source.matchAll(/(?:from|import\()\s*"([^"]+)"/g)].map((m) => m[1]), allowed, name);
    assert.doesNotMatch(source, /indexedDB|localStorage|sessionStorage|document\./, name);
  }
});
