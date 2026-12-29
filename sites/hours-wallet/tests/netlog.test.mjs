// The request and consent log behind the proof page: names and destinations only, bounded, validated, and never able
// to break a request.
import assert from "node:assert/strict";
import test from "node:test";

import { LOG_KEY, MAX_ENTRIES, NetLog, installNetLog } from "../netlog.js";

const WALLET = "http://localhost:8080";
const PANTRY = "http://127.0.0.1:8082";
const SECRET_CODE = "4821";
const ROSTER = "maria-alvarez-ng";
const CASE = "JNP-2026-0041873";
const KEY = "sk-test-FAKE-KEY-NOT-REAL-0001";
const COMMITMENT = "ab".repeat(32);

/** @returns {Storage & { map: Map<string, string> }} A session storage in memory. */
function memory() {
  const map = new Map();
  return /** @type {any} */ ({ map, getItem: (/** @type {string} */ k) => map.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => map.set(k, String(v)), removeItem: (/** @type {string} */ k) => map.delete(k) });
}

/**
 * A pretend window whose requests answer 200.
 *
 * @param {{ storage?: any, fetch?: any }} [options] - The storage and the real fetch.
 */
function world({ storage = memory(), fetch = async () => new Response("{}", { status: 200 }) } = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {Record<string, Function>} */
  const listeners = {};
  /** @type {any[]} */
  const opened = [];
  const win = {
    location: new URL(`${WALLET}/index.html`),
    sessionStorage: storage,
    fetch: async (/** @type {any} */ input, /** @type {any} */ init) => {
      calls.push([input, init]);
      return fetch(input, init);
    },
    open: (/** @type {any[]} */ ...args) => {
      opened.push(args);
      return null;
    },
    document: { addEventListener: (/** @type {string} */ name, /** @type {Function} */ fn) => { listeners[name] = fn; } },
  };
  const log = new NetLog({ storage, now: () => 1_800_000_000_000 });
  installNetLog(/** @type {any} */ (win), log);
  return { win, log, storage, calls, listeners, opened };
}

const stored = (/** @type {any} */ w) => String(w.storage.getItem(LOG_KEY));

test("a request for a signed statement is logged with its destination and field names, never the code or the ID", async () => {
  const w = world();
  await w.win.fetch(`${PANTRY}/northgate/issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ roster_id: ROSTER, code: SECRET_CODE, period: { start: "2026-11-01", end: "2026-11-30" }, subject_commitment: COMMITMENT }) });
  const [entry] = w.log.entries();
  assert.equal(entry.origin, PANTRY);
  assert.equal(entry.path, "/northgate/issue");
  assert.equal(entry.method, "POST");
  assert.equal(entry.why, "issue");
  assert.deepEqual(entry.fields, ["roster_id", "code", "period", "subject_commitment"]);
  assert.deepEqual(entry.shown, { period: "2026-11-01 / 2026-11-30", commitment: COMMITMENT });
  assert.equal(entry.outcome, "answered");
  assert.equal(entry.status, 200);
  assert.equal(entry.auth, false);
  assert.equal(entry.at, 1_800_000_000_000);
  for (const value of [SECRET_CODE, ROSTER]) {
    assert.ok(!stored(w).includes(value), `the log holds ${value}`);
  }
});

test("a tool call is logged with the tool's name and argument names, not their values", async () => {
  const w = world();
  await w.win.fetch("http://127.0.0.1:8086/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state_records_lookup", arguments: { case_ref: CASE } } }) });
  const [entry] = w.log.entries();
  assert.equal(entry.why, "state_lookup");
  assert.equal(entry.tool, "state_records_lookup");
  assert.deepEqual(entry.fields, ["case_ref"]);
  assert.equal(entry.shown, undefined);
  assert.ok(!stored(w).includes(CASE));
});

test("a chat request with the member's key records that a key went, and neither the key nor the chat text", async () => {
  const w = world();
  await w.win.fetch("https://api.otari.ai/api/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "my code is 4821" }], stream: true }) });
  const [entry] = w.log.entries();
  assert.equal(entry.why, "chat");
  assert.equal(entry.auth, true);
  assert.deepEqual(entry.headers, ["authorization"]);
  assert.deepEqual(entry.fields, ["model", "messages", "stream"]);
  for (const value of [KEY, "my code is", "4821", "Bearer"]) {
    assert.ok(!stored(w).includes(value), `the log holds ${value}`);
  }
});

test("a value dressed up as a field name, and every query value, stay out", async () => {
  const w = world();
  await w.win.fetch(`${PANTRY}/northgate/proof?nonce=abc123&${CASE}=1#secret-fragment`);
  await w.win.fetch(`${PANTRY}/x`, { method: "POST", body: JSON.stringify({ [CASE]: 1, "Maria Alvarez": 2, fine_name: 3 }) });
  const [first, second] = w.log.entries();
  assert.deepEqual(first.fields, ["?nonce", "(other)"]);
  assert.equal(first.path, "/northgate/proof");
  assert.deepEqual(second.fields, ["(other)", "fine_name"]);
  for (const value of [CASE, "Maria", "abc123", "secret-fragment"]) {
    assert.ok(!stored(w).includes(value), `the log holds ${value}`);
  }
});

test("an unreadable body is said to be unreadable, not copied", async () => {
  const w = world();
  await w.win.fetch(`${PANTRY}/x`, { method: "POST", body: `name=${CASE}` });
  await w.win.fetch(`${PANTRY}/y`, { method: "POST", body: new URLSearchParams({ case_ref: CASE }) });
  assert.deepEqual(w.log.entries().map((e) => e.fields), [["(unreadable)"], ["case_ref"]]);
  assert.ok(!stored(w).includes(CASE));
});

test("a request with no answer is logged as failed, and its error reaches the caller unchanged", async () => {
  const boom = new TypeError("Failed to fetch");
  const w = world({ fetch: async () => { throw boom; } });
  await assert.rejects(w.win.fetch(`${PANTRY}/x`), (error) => error === boom);
  assert.equal(w.log.entries()[0].outcome, "failed");
  assert.equal(w.log.entries()[0].status, null);
});

test("a log that cannot be written never breaks a request", async () => {
  const answer = new Response("ok", { status: 201 });
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("quota"); }, removeItem: () => { throw new Error("blocked"); } };
  const w = world({ storage: broken, fetch: async () => answer });
  assert.equal(await w.win.fetch(`${PANTRY}/x`), answer);
  const hostile = { method: "POST", get body() { throw new Error("no"); } };
  assert.equal(await w.win.fetch(`${PANTRY}/x`, hostile), answer);
  assert.equal(w.calls.length, 2);
  assert.doesNotThrow(() => w.log.clear());
});

test("the log is bounded and says how much it dropped", async () => {
  const w = world();
  for (let i = 0; i < MAX_ENTRIES + 25; i += 1) {
    await w.win.fetch(`${PANTRY}/x${i}`);
  }
  assert.equal(w.log.entries().length, MAX_ENTRIES);
  assert.equal(w.log.dropped(), 25);
  assert.equal(w.log.entries().at(-1)?.path, `/x${MAX_ENTRIES + 24}`);
});

test("what is loaded is checked: rubbish is ignored and hostile entries are dropped", () => {
  const storage = memory();
  const log = new NetLog({ storage });
  for (const raw of ["not json", "null", "[]", '{"v":1,"entries":"x"}', '{"v":2,"entries":[]}', `{"v":1,"entries":[],"pad":"${"a".repeat(600_000)}"}`]) {
    storage.setItem(LOG_KEY, raw);
    assert.deepEqual(log.entries(), [], raw.slice(0, 40));
  }
  const good = { id: 1, type: "request", at: 5, origin: PANTRY, path: "/x", method: "GET", why: "other", fields: [], headers: [], auth: false, status: 200, outcome: "answered", by: "wallet" };
  storage.setItem(LOG_KEY, JSON.stringify({ v: 1, dropped: -4, entries: [good, { ...good, id: 2, origin: "javascript:alert(1)" }, { ...good, id: 3, why: "<img>" }, { ...good, id: 4, fields: ["Maria Alvarez"] }, { ...good, id: 5, shown: { commitment: CASE } }, { ...good, id: 6, extra: CASE }, null, 7] }));
  assert.deepEqual(log.entries().map((e) => e.id), [1, 6]);
  assert.equal(log.entries()[1].extra, undefined, "unknown properties are not carried");
  assert.equal(log.dropped(), 0);
});

test("a consent or confirmation is logged when shown, with its destination, and again with the answer", () => {
  const w = world();
  const answer = w.log.ask({ kind: "state", who: "page", to: "127.0.0.1:8086" });
  assert.deepEqual(w.log.entries().map((e) => [e.type, e.kind, e.who, e.to, e.answer]), [["ask", "state", "page", "127.0.0.1:8086", "open"]]);
  answer("no");
  assert.equal(w.log.entries()[0].answer, "no");
  w.log.ask({ kind: "mcp", who: "assistant", to: "mcp.example", tool: "save_note" })("always");
  assert.equal(w.log.entries()[1].answer, "always");
  assert.equal(w.log.entries()[1].tool, "save_note");
});

test("clear() empties the log, and after seal() nothing late is written", async () => {
  const w = world();
  await w.win.fetch(`${PANTRY}/x`);
  const late = w.log.ask({ kind: "state", who: "page", to: "a.example" });
  w.log.seal();
  w.log.clear();
  late("yes");
  await w.win.fetch(`${PANTRY}/y`);
  assert.equal(w.storage.getItem(LOG_KEY), null);
  assert.equal(w.calls.length, 2, "the request was still made");
});

test("opening another site by a link or a window is logged by destination only", () => {
  const w = world();
  const anchor = { href: `http://127.0.0.1:8081/verify.html#${CASE}`, closest: () => anchor };
  w.listeners.click({ target: anchor });
  w.win.open(`https://partner.example/bridge?x=${CASE}`, "_blank");
  w.listeners.click({ target: { closest: () => ({ href: `${WALLET}/proof.html` }) } });
  w.listeners.click({ target: { closest: () => null } });
  assert.deepEqual(w.log.entries().map((e) => [e.type, e.origin, e.path]), [["link", "http://127.0.0.1:8081", "/verify.html"], ["window", "https://partner.example", "/bridge"]]);
  assert.equal(w.opened.length, 1, "the window still opened");
  assert.ok(!stored(w).includes(CASE));
});

test("installing twice does not record a request twice", async () => {
  const w = world();
  installNetLog(/** @type {any} */ (w.win), w.log);
  await w.win.fetch(`${PANTRY}/x`);
  assert.equal(w.log.entries().length, 1);
});

// The record is made at fetch, window.open, links and navigation. A new way out of the page would be missing from it
// without anyone noticing, so the shipped files may not use one.
test("no shipped script has a way to contact a site that the record does not watch", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const site = new URL("../", import.meta.url);
  const files = (await readdir(site, { recursive: true })).filter((f) => f.endsWith(".js") && !f.startsWith("tests/") && !f.startsWith("third_party/") && !f.startsWith("runtime/generated/"));
  assert.ok(files.length > 30, "the scan found the site's scripts");
  // The sandbox worker names the request APIs in order to delete them.
  const unwatched = /XMLHttpRequest|sendBeacon|\bWebSocket\b|\bEventSource\b|new Image\b|importScripts/;
  // Ways to open a frame, a window or another page, and the only files that may use them: the runtime's partner-action
  // bridge (window.open is watched; the frame is blocked by the page's frame-src 'none') and the two sign-in redirects.
  const opening = /createElement\(\s*["'](iframe|script|img|link|object|embed)["']|\.src\s*=|location\.(assign|replace)\(|location(\.href)?\s*=[^=]/;
  const may = new Set(["runtime/action-transport.js", "runtime/openrouter-connect.js", "runtime/otari-connect.js"]);
  for (const file of files) {
    const source = await readFile(new URL(file, site), "utf8");
    if (file !== "runtime/sandbox-worker.js") {
      assert.doesNotMatch(source, unwatched, file);
    }
    if (!may.has(file)) {
      assert.doesNotMatch(source, opening, file);
    }
  }
});

test("the issuer's published log, which the verifier reads, is listed as the public log and not as some other request", async () => {
  const w = world();
  await w.win.fetch(`${PANTRY}/northgate/.well-known/attest-entries.json`);
  assert.equal(w.log.entries()[0].why, "log");
});
