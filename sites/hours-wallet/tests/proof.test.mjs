// What the proof page says is worked out from the real configuration and the real log, and its error drills run the
// real runtime on the real helping-hands files. Only the language model is a script.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, beforeEach } from "node:test";

import { FakeWeb, ORIGIN } from "./engine_harness.mjs";

const web = new FakeWeb().install();
after(() => web.uninstall());
beforeEach(() => {
  web.routes.length = 0;
  web.seen.length = 0;
});

const { DRILLS, runDrill } = await import("../drills.js");
const { echoAddress, organisationRequests, originSummary, readEcho, routeInfo, slyFacts, RUNTIME_SLY_FIELDS } = await import("../proof-data.js");
const { VAULT_FIELDS } = await import("../vault.js");

const text = (/** @type {string} */ p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const manifest = JSON.parse(await text("agent-manifest.json"));
const network = JSON.parse(await text("hours_wallet.network.json"));
const HUB = "http://127.0.0.1:8085";
const KEY = "sk-test-FAKE-KEY-NOT-REAL-0001";
const COMMITMENT = "cd".repeat(32);

test("the router in use: the free route with no key, the member's own with one, and only whether a key is set", () => {
  const free = routeInfo(manifest, { key: "", router: "", model: "" });
  assert.deepEqual(free, { host: "ohl-wallet-proxy.example.workers.dev", free: true, keySet: false, placeholder: true });
  const own = routeInfo(manifest, { key: KEY, router: "", model: "" });
  assert.deepEqual(own, { host: "api.otari.ai", free: false, keySet: true, placeholder: false });
  const chosen = routeInfo(manifest, { key: KEY, router: "https://openrouter.ai/api/v1", model: "x" });
  assert.equal(chosen.host, "openrouter.ai");
  const local = routeInfo(manifest, { key: "", router: "http://localhost:11434/v1", model: "" });
  assert.deepEqual(local, { host: "localhost:11434", free: false, keySet: false, placeholder: false });
  for (const info of [free, own, chosen, local]) {
    assert.ok(!JSON.stringify(info).includes(KEY.slice(-4)), "no part of the key");
  }
});

test("what may go to a partner is read from the wallet's own network: the review month only, and every private fact is withheld", async () => {
  const facts = slyFacts(network, VAULT_FIELDS);
  assert.deepEqual(facts.allowed, ["review_month"]);
  assert.deepEqual(facts.passes, ["review_month"]);
  assert.deepEqual(facts.withheld, [...VAULT_FIELDS, ...RUNTIME_SLY_FIELDS, "http_headers"]);
  assert.deepEqual(facts.partners, ["http://127.0.0.1:8081/juniper_coverage", "http://127.0.0.1:8082/northgate_pantry", "http://127.0.0.1:8082/riverside_kitchen", "http://127.0.0.1:8083/riverbend_health", "https://lingo-bridge-271272218381.us-central1.run.app/lingo_bridge"]);
  // Were the network ever to allow a field, the page would say so: it is not a written list.
  const open = structuredClone(network);
  open.tools.find((t) => t.name === "evidence_finder").allow = { to_downstream: { sly_data: ["case_ref"] } };
  const changed = slyFacts(open, VAULT_FIELDS);
  assert.deepEqual(changed.allowed, ["case_ref"]);
  assert.deepEqual(changed.passes, ["case_ref"]);
  assert.ok(!changed.withheld.includes("case_ref"));
});

test("the fields the runtime's chat itself puts in sly_data are all listed", async () => {
  const ui = await text("runtime/ui.js");
  const literals = [...ui.matchAll(/slyData:\s*\{([^}]*)\}/g)].flatMap((m) => [...m[1].matchAll(/([a-z_]+)\s*:/g)].map((k) => k[1]));
  assert.deepEqual([...new Set(literals)].sort(), [...RUNTIME_SLY_FIELDS].sort());
  assert.deepEqual(RUNTIME_SLY_FIELDS, [], "the runtime's chat adds nothing of its own to sly_data (patch 0007)");
});

test("no page file of the wallet puts anything in http_headers", async () => {
  for (const file of ["session.js", "site.js", "site-actions.js", "wallet.js", "ui/app.js", "consent.js", "drills.js", "proof.js", "netlog.js"]) {
    assert.ok(!/http_headers\s*[:=]/.test(await text(file)), file);
  }
});

const issue = { id: 3, type: "request", at: 5, origin: "http://127.0.0.1:8082", path: "/northgate/issue", method: "POST", why: "issue", fields: ["roster_id", "code", "period", "subject_commitment"], headers: [], auth: false, status: 200, outcome: "answered", by: "wallet", shown: { commitment: COMMITMENT } };

test("organisations asked, and where each one's echo would be: only the local demo world's, only an allowed peer", () => {
  assert.deepEqual(organisationRequests([issue, { ...issue, id: 4, why: "keys" }, { ...issue, id: 5, by: "drill" }]).map((e) => e.id), [3]);
  assert.equal(echoAddress(issue, { profile: "local", allowedPeers: manifest.allowed_peers }), "http://127.0.0.1:8082/northgate/debug/last-request");
  assert.equal(echoAddress(issue, { profile: "hosted", allowedPeers: manifest.allowed_peers }), null);
  assert.equal(echoAddress({ ...issue, origin: "http://127.0.0.1:9999" }, { profile: "local", allowedPeers: manifest.allowed_peers }), null);
});

test("an echo is read for names, month and fingerprint only; the ID's value is not carried", () => {
  const echo = readEcho({ roster_id: "maria-alvarez-ng", code: "[redacted]", period: { start: "2026-11-01", end: "2026-11-30" }, subject_commitment: COMMITMENT });
  assert.deepEqual(echo, { fields: ["roster_id", "code", "period", "subject_commitment"], period: "2026-11-01 / 2026-11-30", commitment: COMMITMENT });
  assert.ok(!JSON.stringify(echo).includes("maria"));
  assert.equal(readEcho(null), null);
  assert.equal(readEcho(["x"]), null);
  assert.deepEqual(readEcho({ period: "<b>", subject_commitment: 5 }), { fields: ["period", "subject_commitment"], period: null, commitment: null });
});

test("the origins contacted are summed up from the log, each with what for and when last", () => {
  const rows = originSummary([issue, { ...issue, id: 4, why: "keys", at: 9 }, { id: 5, type: "link", at: 2, origin: "http://127.0.0.1:8081", path: "/verify.html", by: "wallet" }, { id: 6, type: "ask", at: 2, kind: "state", who: "page", to: "x", answer: "no" }]);
  assert.deepEqual(rows, [{ origin: "http://127.0.0.1:8082", why: ["issue", "keys"], count: 2, last: 9 }, { origin: "http://127.0.0.1:8081", why: ["link"], count: 1, last: 2 }]);
});

// ---------------------------------------------------------------------------------------------- drills

/** Serve this repository's wallet and counterfeit files to the fake web. */
function serveSites({ hub = true } = {}) {
  web.on((url) => url.startsWith(`${ORIGIN}/`) || url.startsWith(`${HUB}/`), async (seen) => {
    const url = new URL(seen.url);
    if (url.origin === HUB && !hub) {
      throw new TypeError("fetch failed");
    }
    const folder = url.origin === HUB ? "../../helping-hands-hub" : "..";
    try {
      return new Response(await readFile(new URL(`${folder}${url.pathname}`, import.meta.url)), { status: 200 });
    } catch {
      return new Response("missing", { status: 404 });
    }
  });
}

/** @param {string} name - A drill. @param {{ answer?: string, hub?: boolean }} [options] - The member's answer and whether the site is up. */
async function drill(name, { answer = "allow", hub = true } = {}) {
  serveSites({ hub });
  /** @type {any[]} */
  const cards = [];
  const result = await runDrill(name, { originUrl: ORIGIN, hubOrigin: HUB, consent: async (info) => { cards.push(info); return answer; } });
  return { result, cards, hubRequests: web.seen.filter((s) => s.url.startsWith(HUB)) };
}

const said = (/** @type {{ reasons: string[] }} */ r) => r.reasons.join("\n");

test("there are four drills", () => {
  assert.deepEqual(DRILLS, ["invalid", "cycle", "limit", "denied"]);
});

test("drill: an invalid network is refused with the runtime's own validation error", async () => {
  const { result, cards, hubRequests } = await drill("invalid");
  assert.equal(result.outcome, "refused");
  assert.match(said(result), /Network 'helping_hands_broken' \(127\.0\.0\.1:8085\) failed validation: Agent 'hub_desk' references missing tool 'verification_desk'\./);
  assert.equal(cards.length, 1);
  assert.ok(hubRequests.length >= 2, "the real files were fetched");
});

test("drill: a cycle is refused with the runtime's own reason", async () => {
  const { result } = await drill("cycle");
  assert.equal(result.outcome, "refused");
  assert.match(said(result), /already visited in this request/);
  assert.match(said(result), /http:\/\/localhost:8080\/hours_wallet/);
  // Every line shown says the drill's point in words: not a trace event's name, and never that the wallet is a missing tool.
  assert.match(said(result), /Skipped Hours Wallet: that network is already in this request's call chain/);
  assert.doesNotMatch(said(result), /unknown tool|composition_skip/);
});

test("drill: asking the same partner twice is stopped by the runtime's limit", async () => {
  const { result, cards } = await drill("limit");
  assert.equal(result.outcome, "refused");
  assert.match(said(result), /that network was already consulted for this query/);
  assert.ok(cards.length >= 1);
});

test("drill: with the wallet's published allowed_peers the counterfeit is refused and nothing is fetched from it", async () => {
  const { result, cards, hubRequests } = await drill("denied");
  assert.equal(result.outcome, "refused");
  assert.match(said(result), /Policy: 127\.0\.0\.1:8085 is not in hours_wallet's allowed_peers; refusing to contact it\./);
  assert.deepEqual(hubRequests, []);
});

test("drill: declining the card is reported as declined, and nothing is fetched", async () => {
  const { result, hubRequests } = await drill("invalid", { answer: "decline" });
  assert.equal(result.outcome, "declined");
  assert.match(said(result), /declined/);
  assert.deepEqual(hubRequests, []);
});

test("drill: a site that cannot be reached is said to be unreachable, never shown as refused", async () => {
  for (const name of ["invalid", "cycle", "limit"]) {
    web.routes.length = 0;
    const { result } = await drill(name, { hub: false });
    assert.equal(result.outcome, "unreachable", name);
    assert.equal(result.host, "127.0.0.1:8085");
  }
});

test("drills send nothing to any model router", async () => {
  for (const name of DRILLS) {
    web.routes.length = 0;
    web.seen.length = 0;
    await drill(name);
    assert.deepEqual(web.seen.filter((s) => s.method !== "GET" || s.url.includes("chat/completions")), [], name);
  }
});

test("every code the page can show has words in English and in Spanish", async () => {
  const { ASK_KINDS, PURPOSES } = await import("../netlog.js");
  const keys = [
    ...[...PURPOSES, "link", "window", "navigation"].map((p) => `proof.why.${p}`),
    ...ASK_KINDS.map((k) => `proof.ask.${k}`),
    ...["page", "assistant", "drill"].map((w) => `proof.who.${w}`),
    ...["open", "yes", "always", "no"].map((a) => `proof.answer.${a}`),
    ...["sent", "failed"].map((o) => `proof.outcome.${o}`),
    ...DRILLS.flatMap((d) => [`proof.drill.${d}.title`, `proof.drill.${d}.what`]),
    ...["refused", "declined", "unreachable", "unexpected", "error"].map((o) => `proof.outcome.drill.${o}`),
    ...["absent", "unreachable"].map((o) => `proof.echo.${o}`),
    ...[...VAULT_FIELDS, ...RUNTIME_SLY_FIELDS, "review_month", "http_headers"].map((f) => `proof.field.${f}`),
    ...["value", "value.none", "hidden"].map((k) => `proof.sly.${k}`),
  ];
  for (const lang of ["en", "es"]) {
    const words = JSON.parse(await text(`i18n/${lang}.json`));
    assert.deepEqual(keys.filter((k) => !words[k]), [], lang);
  }
});

test("the proof page's own English words are the dictionary's", async () => {
  const en = JSON.parse(await text("i18n/en.json"));
  const html = await text("proof.html");
  const found = [...html.matchAll(/data-i18n="([^"]+)"[^>]*>([^<]*)</g)];
  assert.ok(found.length >= 20);
  for (const [, key, words] of found) {
    assert.equal(words, en[key], key);
  }
});
