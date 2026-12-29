// The wallet's logic, end to end in Node: real issuers, Juniper's committed trust anchors, the real
// verifier and rules engine. No DOM. Code decides: nothing here calls a model.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFile } from "node:fs/promises";

import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { CASE_REF, FIXED_NOW, LOCAL_CONFIG, STATE_ORIGIN, startWorld } from "./world_harness.mjs";
import { makeCounterfeit } from "./counterfeit.mjs";

const { Wallet } = await import("../wallet.js");
const { Vault, MemoryBackend } = await import("../vault.js");

const NOTICE = await readFile(new URL("../../../packages/ledger/test/fixtures/sample-notice.txt", import.meta.url), "utf8");
const NORTHGATE = { origin: WORLD["tri-river"].origin, network: "northgate_pantry" };
const RIVERSIDE = { origin: WORLD["tri-river"].origin, network: "riverside_kitchen" };
const CLINIC = { origin: WORLD.riverbend.origin, network: "riverbend_health" };

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
before(async () => {
  world = await startWorld();
});
after(async () => {
  await world.close();
});

/**
 * @param {Partial<ConstructorParameters<typeof Wallet>[0]>} [over] - Overrides.
 * @returns {Promise<InstanceType<typeof Wallet>>} A fresh wallet over an in-memory vault, with the trust loaded and the sample notice read.
 */
async function readyWallet(over = {}) {
  const vault = new Vault(new MemoryBackend());
  // One member secret for the whole file: an issuer binds a statement to the first commitment it saw.
  await vault.set("member_secret", "ab".repeat(32));
  const wallet = new Wallet({ config: LOCAL_CONFIG, vault, fetchImpl: world.fetchImpl, now: () => FIXED_NOW, ...over });
  await wallet.init();
  await wallet.loadTrust();
  await wallet.readNotice(NOTICE);
  return wallet;
}

/**
 * @param {InstanceType<typeof Wallet>} wallet - The wallet.
 * @param {{ origin: string, network: string }} who - The issuer.
 * @param {string} rosterId - The member's id at the issuer.
 * @returns {Promise<any>} The result of `requestAttestation`.
 */
function ask(wallet, who, rosterId) {
  return wallet.requestAttestation({ ...who, rosterId, code: DEMO_CODES[/** @type {keyof typeof DEMO_CODES} */ (rosterId)] });
}

test("the whole flow in code: notice, state, two pantries, verification, 84 hours, rules met", async () => {
  const wallet = await readyWallet();
  const notice = wallet.noticeSummary();
  assert.equal(notice.program, "medicaid");
  assert.deepEqual(notice.period, { start: "2026-10-01", end: "2026-10-31" });
  const state = await wallet.fetchStateRecords();
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.exemption_on_file, null);
  assert.equal((await ask(wallet, NORTHGATE, "maria-alvarez-ng")).ok, true);
  assert.equal((await ask(wallet, RIVERSIDE, "maria-alvarez-rk")).ok, true);
  const verified = await wallet.verifyAll();
  assert.equal(verified.length, 2);
  assert.ok(verified.every((v) => v.counted), JSON.stringify(verified.map((v) => v.view.headline)));
  const result = wallet.evaluateRules();
  assert.equal(result.ok, true);
  assert.equal(result.evaluation.hours_total, 84);
  assert.equal(result.evaluation.met, true);
  assert.deepEqual(verified.map((v) => v.hours).sort(), [32, 52]);
});

test("the vault's view for the model has no secret, salt, code or full case reference", async () => {
  const wallet = await readyWallet();
  await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  const secret = wallet.vault.get("member_secret");
  assert.ok(secret);
  assert.ok(typeof secret === "string" && secret.length >= 32);
  const view = JSON.stringify(wallet.vault.modelView());
  assert.ok(!view.includes(secret), "member_secret");
  assert.ok(!view.includes("4821"), "one-time code");
  assert.ok(!view.includes(CASE_REF), "full case reference");
  assert.ok(!view.includes("salt"), "salt");
  assert.ok(!view.includes("sig"), "signature");
  assert.match(view, /JNP/);
  assert.equal(wallet.vault.get("codes"), undefined, "one-time codes are never saved");
  await assert.rejects(() => wallet.vault.set("codes", {}), /unknown field/);
  assert.equal(typeof wallet.rememberCode, "undefined");
});

test("request_attestation is refused for an origin that is not in allowed_peers, and nothing is sent", async () => {
  const wallet = await readyWallet();
  const before = world.requests.length;
  const result = await wallet.requestAttestation({ origin: "http://127.0.0.1:8085", network: "helping_hands", rosterId: "x", code: "1" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "origin_not_allowed");
  assert.equal(world.requests.length, before, "a request was sent");
});

test("an issuer Juniper does not recognize is refused even when its origin is allowed", async () => {
  const wallet = await readyWallet();
  const result = await wallet.requestAttestation({ origin: WORLD["tri-river"].origin, network: "helping_hands", rosterId: "x", code: "1" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "issuer_not_recognized");
});

test("a counterfeit pasted statement is a red card that names the failed binding check", async () => {
  const wallet = await readyWallet();
  const fake = await makeCounterfeit();
  const added = await wallet.addPasted(JSON.stringify({ bundle: fake }));
  assert.equal(added.ok, true);
  const [card] = await wallet.verifyAll();
  assert.equal(card.counted, false);
  assert.equal(card.view.state, "fail");
  const failed = card.view.rows.filter((r) => r.ok === false).map((r) => r.id);
  assert.ok(failed.includes("binding"), failed.join());
  const text = JSON.stringify(card);
  assert.ok(!text.includes("helping_hands") || card.name === "unknown", "organization text comes from the pinned list only");
  assert.equal(wallet.evaluateRules().evaluation.hours_total, 0);
});

test("a duplicate statement (same nonce) is counted once, before evaluate", async () => {
  const wallet = await readyWallet();
  await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  const again = await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  assert.equal(again.ok, true);
  assert.equal(wallet.statements().length, 1);
  // Even a vault that holds the statement twice counts it once.
  const stored = wallet.vault.get("statements");
  await wallet.vault.set("statements", [...stored, structuredClone(stored[0])]);
  const verified = await wallet.verifyAll();
  assert.equal(verified.length, 1);
  assert.equal(wallet.evaluateRules().evaluation.hours_total, 52);
});

test("pinnedHash is undefined on first load, then the hash is pinned, and a changed bundle asks again", async () => {
  const wallet = await readyWallet();
  assert.equal(wallet.rulesStatus().firstLoad, true);
  const pin = wallet.vault.get("rules_pin");
  assert.match(pin.medicaid, /^[0-9a-f]{64}$/);
  assert.equal(wallet.rulesStatus().changed, false);
  await wallet.vault.set("rules_pin", { medicaid: "0".repeat(64) });
  await wallet.loadTrust();
  const status = wallet.rulesStatus();
  assert.equal(status.changed, true);
  assert.equal(wallet.evaluateRules().ok, false, "evaluation waits for the member");
  assert.equal(wallet.evaluateRules().reason, "rules_changed");
  await wallet.acceptRules();
  assert.equal(wallet.rulesStatus().changed, false);
  assert.equal(wallet.evaluateRules().reason, "needs_check", "the rules changed under the old results, so they are checked again");
  await wallet.verifyAll();
  assert.equal(wallet.evaluateRules().ok, true);
});

test("missing or malformed trust anchors fail closed: no statement is ever counted", async () => {
  const good = await readyWallet();
  await ask(good, NORTHGATE, "maria-alvarez-ng");
  const stored = good.vault.get("statements");
  for (const broken of [
    async (/** @type {string} */ url) => (url.includes("anchors") ? new Response("nope", { status: 404 }) : world.fetchImpl(url)),
    async (/** @type {string} */ url) => (url.includes("anchors") ? new Response(JSON.stringify({ v: "trust-anchors.v1" }), { status: 200 }) : world.fetchImpl(url)),
  ]) {
    const wallet = await readyWallet({ fetchImpl: /** @type {any} */ (broken) });
    await wallet.vault.set("statements", stored);
    assert.equal(wallet.trustStatus().ok, false);
    const verified = await wallet.verifyAll();
    assert.ok(verified.every((v) => v.counted === false));
    assert.equal(wallet.evaluateRules().evaluation?.hours_total ?? 0, 0);
    const blocked = await wallet.requestAttestation({ ...NORTHGATE, rosterId: "maria-alvarez-ng", code: "4821" });
    assert.equal(blocked.ok, false);
  }
});

test("pasted statements are size limited and must be bundle JSON", async () => {
  const wallet = await readyWallet();
  assert.equal((await wallet.addPasted("x".repeat(70_000))).reason, "too_large");
  assert.equal((await wallet.addPasted("not json")).reason, "not_json");
  assert.equal((await wallet.addPasted(JSON.stringify({ hello: 1 }))).reason, "not_a_statement");
  assert.equal((await wallet.addPasted(JSON.stringify([1, 2]))).reason, "not_a_statement");
});

test("the state is asked with the case reference only, and a clinic with no record is a plain answer", async () => {
  const wallet = await readyWallet();
  await wallet.fetchStateRecords();
  const call = world.requests.filter((r) => r.url === `${STATE_ORIGIN}/mcp`).at(-1);
  assert.ok(call?.body);
  const sent = JSON.parse(call.body);
  assert.deepEqual(Object.keys(sent.params.arguments), ["case_ref"]);
  const clinic = await ask(wallet, CLINIC, "maria-alvarez-rb");
  assert.equal(clinic.ok, false);
  assert.equal(clinic.reason, "no_record");
});

test("the issuer is sent a commitment and a period, never the case reference or the name", async () => {
  const wallet = await readyWallet();
  await wallet.vault.set("legal_name", "Maria Alvarez");
  await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  const sent = world.requests.filter((r) => r.url.endsWith("/northgate/issue")).map((r) => r.body ?? "").join("\n");
  assert.ok(!sent.includes(CASE_REF));
  assert.ok(!sent.includes("Maria Alvarez"));
  assert.match(sent, /subject_commitment/);
});

test("the form shows the counted statements, the total, one verify link per statement, and the state's receipt", async () => {
  const wallet = await readyWallet();
  await wallet.vault.set("legal_name", "Maria Alvarez");
  await wallet.fetchStateRecords();
  await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  await ask(wallet, RIVERSIDE, "maria-alvarez-rk");
  await wallet.verifyAll();
  const form = await wallet.renderForm();
  assert.equal(form.ok, true, JSON.stringify(form));
  assert.match(form.html, /Maria Alvarez/);
  assert.match(form.html, />84</);
  assert.equal(form.links.length, 2);
  for (const link of form.links) {
    assert.ok(link.url.startsWith(`${WORLD.juniper.origin}/verify.html#`));
    assert.ok(link.url.length < 2900, `too long for a code: ${link.url.length}`);
  }
  const receipt = await wallet.submitVerification();
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.signature_verified, true);
  const call = world.requests.filter((r) => r.url === `${STATE_ORIGIN}/mcp`).at(-1);
  assert.ok(!call?.body?.includes(CASE_REF) && !call?.body?.includes("Maria"), "the receipt request carries only hashes");
});

test("delete everything empties the vault and drops the keys", async () => {
  const wallet = await readyWallet();
  await ask(wallet, NORTHGATE, "maria-alvarez-ng");
  await wallet.deleteEverything();
  assert.equal(wallet.vault.get("member_secret"), undefined);
  assert.deepEqual(wallet.statements(), []);
  assert.equal(wallet.noticeSummary(), null);
});

test("a trust list that was changed after the wallet was built is refused: nothing is trusted and nothing counts", async () => {
  // Still well formed and for the right state: only the pin built into the wallet can tell.
  const fetchImpl = /** @type {typeof fetch} */ (async (input, init) => {
    const response = await world.fetchImpl(input, init);
    if (!String(input).includes("/trust/anchors.")) {
      return response;
    }
    const anchors = await response.json();
    anchors.issuers[0].name = "Somebody Else";
    return new Response(JSON.stringify(anchors), { status: 200 });
  });
  const wallet = await readyWallet({ fetchImpl });
  assert.deepEqual(wallet.trustStatus(), { ok: false, reason: "anchors_changed" });
  assert.deepEqual(wallet.issuers(), []);
});

test("the page starts from its own copy of the state's files and contacts nobody until a notice is read", async () => {
  const stateCopy = new URL("../state/", import.meta.url).href;
  /** @type {string[]} */
  const asked = [];
  const fetchImpl = async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (String(url).startsWith(stateCopy)) {
      return new Response(await readFile(new URL(String(url)), "utf8"));
    }
    asked.push(String(url));
    return world.fetchImpl(url, init);
  };
  const vault = new Vault(new MemoryBackend());
  const wallet = new Wallet({ config: { ...LOCAL_CONFIG, stateCopy }, vault, fetchImpl, now: () => FIXED_NOW });
  await wallet.init();
  assert.deepEqual(await wallet.loadTrust({ ownCopy: true }), { ok: true });
  assert.equal(wallet.rulesStatus().loaded, true);
  assert.equal(wallet.issuers().length > 0, true);
  assert.equal(vault.get("rules_pin"), undefined, "rules the state did not give are not remembered as seen");
  assert.deepEqual(asked, []);
  await wallet.readNotice(NOTICE);
  assert.deepEqual(wallet.trustStatus(), { ok: true });
  assert.ok(asked.some((url) => url === `${LOCAL_CONFIG.juniperOrigin}/agent-manifest.json`), asked.join(" "));
  assert.equal(typeof vault.get("rules_pin").medicaid, "string");
});
