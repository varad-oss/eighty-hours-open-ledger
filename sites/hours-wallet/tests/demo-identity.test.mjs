// Every demo visitor is the same fictional person with the same public codes. With the sample notice's case every
// browser therefore sends the same commitment and gets the same statement back, so no visitor replaces another's.
// Any other case keeps the browser's own random secret. The refusals have words of their own.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";

import { buildConfig, DEMO_IDENTITY } from "../config.js";
import { I18n, waitWords } from "../i18n.js";
import { MemoryBackend, Vault } from "../vault.js";
import { Wallet } from "../wallet.js";
import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { CASE_REF, FIXED_NOW, startWorld } from "./world_harness.mjs";

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
/** @type {string} */
let notice;
before(async () => {
  world = await startWorld();
  notice = await readFile(new URL("../examples/sample-notice.txt", import.meta.url), "utf8");
});
after(async () => {
  await world.close();
});

const ALLOWED = [WORLD.juniper.origin, WORLD["tri-river"].origin, WORLD.riverbend.origin, "http://127.0.0.1:8086"];
const CONFIG = buildConfig({ hostname: "localhost", allowedPeers: ALLOWED });
const NORTHGATE = { origin: WORLD["tri-river"].origin, network: "northgate_pantry" };
const CLINIC = { origin: WORLD.riverbend.origin, network: "riverbend_health" };

/** @returns {Promise<Wallet>} A fresh browser's wallet, trust loaded and a notice read. */
async function visitor(text = notice, fetchImpl = world.fetchImpl) {
  const wallet = new Wallet({ config: CONFIG, vault: new Vault(new MemoryBackend()), fetchImpl, now: () => FIXED_NOW });
  await wallet.init();
  assert.deepEqual(await wallet.loadTrust(), { ok: true });
  assert.equal((await wallet.readNotice(text)).ok, true);
  return wallet;
}

const ask = (/** @type {Wallet} */ wallet, id = "maria-alvarez-ng", who = NORTHGATE) => wallet.requestAttestation({ ...who, rosterId: id, code: DEMO_CODES[/** @type {keyof typeof DEMO_CODES} */ (id)] });

/** @returns {string[]} The commitments sent to an issuer so far. */
const commitments = () => world.requests.filter((r) => r.url.endsWith("/issue")).map((r) => JSON.parse(String(r.body)).subject_commitment);

test("the config carries the published demo identity", () => {
  assert.equal(CONFIG.demo.caseRef, CASE_REF);
  assert.equal(CONFIG.demo, DEMO_IDENTITY);
  assert.ok(Object.isFrozen(DEMO_IDENTITY));
});

test("two browsers with the sample notice get one statement, and the first one still counts after the second asks", async () => {
  const first = await visitor();
  const second = await visitor();
  assert.equal(first.isDemoNotice(), true);
  assert.deepEqual(await ask(first), { ok: true, added: true, kind: "hours" });
  assert.deepEqual(await ask(second), { ok: true, added: true, kind: "hours" });
  const sent = commitments().slice(-2);
  assert.equal(sent[0], sent[1]);
  assert.equal(second.statements()[0].bundle.sig, first.statements()[0].bundle.sig);
  assert.equal(second.statements()[0].bundle.log.leaf_index, first.statements()[0].bundle.log.leaf_index);
  assert.equal((await first.verifyAll())[0].state, "counted");
  const [own, other] = [first, second].map((w) => String(w.vault.get("member_secret")));
  assert.match(own, /^[0-9a-f]{64}$/, "the vault is as it was: asking still makes this browser's own secret");
  assert.ok(own !== other && own !== DEMO_IDENTITY.secret);
});

test("the clinic's demo exemption is signed for the sample notice too", async () => {
  assert.deepEqual(await ask(await visitor(), "devon-okoro-rb", CLINIC), { ok: true, added: true, kind: "exemption" });
});

test("another case number keeps the private secret, and the organization says it is not registered", async () => {
  const other = notice.replace(CASE_REF, "JNP-2026-0000001");
  const [a, b] = [await visitor(other), await visitor(other)];
  assert.equal(a.isDemoNotice(), false);
  assert.deepEqual(await ask(a), { ok: false, reason: "commitment_not_registered" });
  assert.deepEqual(await ask(b), { ok: false, reason: "commitment_not_registered" });
  const sent = commitments().slice(-2);
  assert.notEqual(sent[0], sent[1], "two browsers, two commitments");
  assert.equal(a.statements().length, 0);
});

test("each refusal of the organization has its own reason, and a wait carries how long", async () => {
  let answer = { status: 200, error: "", headers: {} };
  const staged = /** @type {typeof fetch} */ (async (input, init) =>
    String(input).endsWith("/issue") ? new Response(JSON.stringify({ error: answer.error }), { status: answer.status, headers: answer.headers }) : world.fetchImpl(input, init));
  const wallet = await visitor(notice, staged);
  const cases = [
    [409, "rebind_limit_reached", {}, { ok: false, reason: "rebind_limit_reached" }],
    [409, "commitment_not_registered", {}, { ok: false, reason: "commitment_not_registered" }],
    [429, "rebind_rate_limited", { "Retry-After": "3541" }, { ok: false, reason: "rebind_rate_limited", retryAfter: 3541 }],
    [429, "too_many_attempts", { "Retry-After": "600" }, { ok: false, reason: "too_many_attempts", retryAfter: 600 }],
    [429, "too_many_attempts", {}, { ok: false, reason: "too_many_attempts" }],
    [429, "something_else", { "Retry-After": "soon" }, { ok: false, reason: "too_many_attempts" }],
    [403, "bad_code", {}, { ok: false, reason: "bad_code" }],
    [409, "something_else", {}, { ok: false, reason: "issuer_error" }],
  ];
  for (const [status, error, headers, expected] of /** @type {Array<[number, string, Record<string, string>, object]>} */ (cases)) {
    answer = { status, error, headers };
    assert.deepEqual(await ask(wallet), expected, `${status} ${error}`);
  }
});

test("the page's words: the code's label is true, each refusal says what happened, a wait says how long, and the demo says when it is set", async () => {
  const load = async (/** @type {string} */ name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");
  const dicts = { en: JSON.parse(await load("i18n/en.json")), es: JSON.parse(await load("i18n/es.json")) };
  assert.equal(dicts.en["gap.code"], "Code from the coordinator");
  assert.equal(dicts.en["exemption.code"], "Code from the coordinator");
  assert.equal(dicts.es["gap.code"], "Código del coordinador");
  assert.equal(dicts.es["exemption.code"], "Código del coordinador");
  for (const [lang, dict] of Object.entries(dicts)) {
    assert.doesNotMatch(Object.values(dict).join("\n"), /one-time code|un solo uso/i, lang);
    for (const reason of ["rebind_limit_reached", "commitment_not_registered", "rebind_rate_limited", "too_many_attempts"]) {
      assert.ok(dict[`gap.error.${reason}`], `${lang} ${reason}`);
    }
    for (const reason of ["rebind_rate_limited", "too_many_attempts"]) {
      assert.ok(dict[`gap.error.${reason}`].includes("{wait}"), `${lang} ${reason}`);
    }
    assert.ok(dict["gap.wait.minutes"].includes("{minutes}"), lang);
    assert.ok(dict["gap.wait.later"], lang);
  }
  assert.doesNotMatch(dicts.en["gap.error.too_many_attempts"], /ten minutes/);
  assert.match(dicts.en["gap.error.commitment_not_registered"], /not registered for this case/);
  assert.equal(dicts.en["notice.demo_date"], "This example is set in early November 2026.");
  assert.equal(dicts.es["notice.demo_date"], "Este ejemplo está ambientado a principios de noviembre de 2026.");
  assert.match(await load("index.html"), /data-i18n="exemption\.code">Code from the coordinator</);
  assert.doesNotMatch(await load("index.html"), /one-time code/);
});

test("how long to wait is said in whole minutes, and a refusal without a time says later", () => {
  const i18n = new I18n({ en: { "gap.wait.minutes": "Try again in about {minutes} min.", "gap.wait.later": "Try again later." } }, "en");
  assert.equal(waitWords(i18n, 3541), "Try again in about 60 min.");
  assert.equal(waitWords(i18n, 1), "Try again in about 1 min.");
  assert.equal(waitWords(i18n, undefined), "Try again later.");
});
