// The site's actions: what the assistant can call, with what effect, and that nothing secret comes back.
// Run: node --test "tests/*.test.mjs" (from sites/hours-wallet)
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFile } from "node:fs/promises";

import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { FIXED_NOW, LOCAL_CONFIG, startWorld } from "./world_harness.mjs";
import { BASE, TOP, actionRef, loadNetwork, makeRegistry, readJson, runAction, runnerContext, websiteTool } from "./site_harness.mjs";
import { ScriptedModel } from "./scripted_model.mjs";

const { Wallet } = await import("../wallet.js");
const { Vault, MemoryBackend } = await import("../vault.js");
const { useSession, TypedCodes } = await import("../session.js");
const { I18n } = await import("../i18n.js");

const NOTICE = await readFile(new URL("../examples/sample-notice.txt", import.meta.url), "utf8");
const SECRET = "ab".repeat(32);

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
before(async () => {
  world = await startWorld();
});
after(async () => {
  await world.close();
});

/** @returns {Promise<{ wallet: InstanceType<typeof Wallet>, session: any }>} A session over the test world, installed for the actions. */
async function freshSession() {
  const vault = new Vault(new MemoryBackend());
  await vault.set("member_secret", SECRET);
  const wallet = new Wallet({ config: LOCAL_CONFIG, vault, fetchImpl: world.fetchImpl, now: () => FIXED_NOW });
  await wallet.init();
  await wallet.loadTrust();
  const session = {
    wallet,
    i18n: new I18n({ en: {}, es: {} }, "en"),
    events: new EventTarget(),
    flags: { verified: false, formShownGen: -1 },
    typed: new TypedCodes(),
    changed() {},
    showForm(detail) {
      this.events.dispatchEvent(new CustomEvent("show-form", { detail }));
    },
    formVisible() {
      return this.flags.formShownGen === wallet.generation() && wallet.formCurrent();
    },
  };
  useSession(session);
  return { wallet, session };
}

test("agentTools lists exactly the registered actions, with the effects the design needs", async () => {
  const manifest = await readJson("agent-manifest.json");
  const registry = await makeRegistry();
  const entries = registry.catalog({ base: BASE, network: TOP });
  assert.deepEqual(entries.map((e) => e.name).sort(), [...manifest.actions.agentTools].sort());
  const effects = Object.fromEntries(entries.map((e) => [e.name, e.effect]));
  assert.deepEqual(effects, {
    vault_read: "read",
    vault_write: "write",
    parse_notice: "read",
    fetch_state_records: "write",
    request_attestation: "write",
    verify_all: "read",
    evaluate_rules: "read",
    render_form: "read",
    submit_verification: "irreversible",
    get_hours_rule: "read",
  });
  // What the published file says about each action's effect is what the page's code enforces.
  assert.deepEqual(manifest.actions.effects, { irreversible: Object.keys(effects).filter((name) => effects[name] === "irreversible") });
  for (const entry of entries) {
    assert.equal(entry.inputSchema.additionalProperties, false, entry.name);
    assert.ok(!JSON.stringify([entry.description, entry.inputSchema]).includes("TODO"));
  }
  const attest = entries.find((e) => e.name === "request_attestation");
  assert.deepEqual(Object.keys(attest.inputSchema.properties).sort(), ["network", "origin"], "the model cannot pass a code or an id");
});

test("the front agent is offered every site action as website_<name>", async () => {
  await freshSession();
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), async () => true);
  for (const name of (await readJson("agent-manifest.json")).actions.agentTools) {
    assert.ok(await websiteTool(loaded, ctx, name), `website_${name} is not offered`);
  }
});

test("the whole flow through the actions reaches 84 verified hours, and nothing secret comes back", async () => {
  const { wallet, session } = await freshSession();
  const registry = await makeRegistry();
  /** @type {any} */
  let shown = null;
  session.events.addEventListener("show-form", (event) => {
    shown = /** @type {CustomEvent} */ (event).detail;
    // The page draws the form and says so.
    session.flags.formShownGen = wallet.generation();
  });
  const answers = [];
  const call = async (name, args = {}) => {
    const receipt = await runAction(registry, name, args);
    answers.push(JSON.stringify(receipt));
    assert.equal(receipt.status, "succeeded", `${name}: ${JSON.stringify(receipt)}`);
    return receipt.result;
  };
  const before = await call("vault_read");
  assert.equal(before.notice_read, false);
  assert.match(before.note, /No notice has been read yet.*notice box on this page/);
  assert.equal((await call("vault_write", { field: "notice_text", value: NOTICE })).ok, true);
  assert.match((await call("vault_read")).note, /has read the member's notice.*do not ask for it/);
  assert.equal((await call("vault_write", { field: "legal_name", value: "Maria Alvarez" })).ok, true);
  assert.match((await call("fetch_state_records")).summary, /State records/);
  // The member types ids and codes into the page, which holds them only in memory (never in the vault).
  session.typed.set("northgate_pantry", { id: "maria-alvarez-ng", code: DEMO_CODES["maria-alvarez-ng"] });
  session.typed.set("riverside_kitchen", { id: "maria-alvarez-rk", code: DEMO_CODES["maria-alvarez-rk"] });
  const first = await call("request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.summary, /52 hours, counts/);
  assert.equal(session.typed.get("northgate_pantry"), undefined, "the code is cleared after it was used");
  assert.equal(wallet.vault.get("codes"), undefined);
  assert.equal((await call("request_attestation", { origin: WORLD["tri-river"].origin, network: "riverside_kitchen" })).ok, true);
  const verified = await call("verify_all");
  assert.equal(verified.count, 2);
  const evaluation = await call("evaluate_rules");
  assert.deepEqual([evaluation.ok, evaluation.met, evaluation.hours_verified, evaluation.hours_required], [true, true, 84, 80]);
  const form = await call("render_form");
  assert.deepEqual([form.ok, form.total_hours, form.codes], [true, 84, 2]);
  assert.equal(shown?.ok, true, "render_form shows the form on the page");
  assert.equal(session.formVisible(), true);
  const receipt = await call("submit_verification");
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.signature_matches_state_key, true);
  // Nothing the model sees contains the secret, a code, a salt, a signature, a nonce or the full case reference.
  const all = answers.join("\n");
  for (const forbidden of [SECRET, ...Object.values(DEMO_CODES).map(String), "JNP-2026-0041873", "\"sig\"", "subject_commitment", "nonce", "salt"]) {
    assert.ok(!all.includes(forbidden), `a result contains ${forbidden}`);
  }
  const view = JSON.stringify(wallet.vault.modelView());
  assert.ok(!view.includes(SECRET) && !view.includes("Alvarez"));
});

test("request_attestation is refused for an origin that is not an allowed peer, and for one the state does not recognize", async () => {
  const { wallet } = await freshSession();
  const registry = await makeRegistry();
  await wallet.readNotice(NOTICE);
  const before = world.requests.length;
  const evil = await runAction(registry, "request_attestation", { origin: "https://evil.example", network: "northgate_pantry" });
  assert.equal(evil.result.ok, false);
  assert.match(evil.result.reason, /not one this wallet is allowed to contact/);
  assert.equal(world.requests.length, before, "nothing was sent");
  const unknown = await runAction(registry, "request_attestation", { origin: WORLD["tri-river"].origin, network: "not_pinned" });
  assert.equal(unknown.result.ok, false);
  assert.match(unknown.result.reason, /does not recognize/);
});

test("submit_verification is refused, before any dialog, when no current form is showing on the page", async () => {
  const { wallet, session } = await freshSession();
  const registry = await makeRegistry();
  const { AssistantMount } = await import("../site.js");
  const item = { action: "submit_verification", origin: BASE, effect: "irreversible", arguments: {} };
  assert.match(AssistantMount.dialogContent(item).refusal, /not showing|fill in/i);
  await wallet.readNotice(NOTICE);
  const refused = await runAction(registry, "submit_verification", {});
  assert.equal(refused.result.ok, false);
  // A form that exists but was never drawn on the page is still refused.
  await wallet.vault.set("legal_name", "Maria Alvarez");
  session.typed.set("northgate_pantry", { id: "maria-alvarez-ng", code: DEMO_CODES["maria-alvarez-ng"] });
  await runAction(registry, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
  await wallet.verifyAll();
  await wallet.renderForm();
  assert.equal(wallet.formCurrent(), true);
  assert.match(AssistantMount.dialogContent(item).refusal, /not showing|fill in/i);
  session.flags.formShownGen = wallet.generation();
  assert.equal(AssistantMount.dialogContent(item).refusal, undefined);
  // A later change hides the form again.
  await wallet.removeStatement(wallet.statements()[0].bundle.attestation.nonce);
  assert.match(AssistantMount.dialogContent(item).refusal, /not showing|fill in/i);
});

test("the assistant's consent shows the same To / Sends / Does not send facts as the buttons, and the dialog is translated", async () => {
  const { wallet, session } = await freshSession();
  await makeRegistry();
  await wallet.readNotice(NOTICE);
  const { AssistantMount } = await import("../site.js");
  const dicts = { en: JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8")), es: JSON.parse(await readFile(new URL("../i18n/es.json", import.meta.url), "utf8")) };
  session.i18n = new I18n(dicts, "es");
  const state = AssistantMount.dialogContent({ action: "fetch_state_records", origin: BASE, effect: "write", arguments: {} });
  assert.match(state.details["Para"] ?? state.details[dicts.es["consent.to"]], /127\.0\.0\.1:8086/);
  assert.ok(Object.values(state.details).some((v) => String(v).includes("JNP-2026-0041873")), "the full case number is named");
  assert.ok(Object.keys(state.details).includes(dicts.es["consent.sends"]) && Object.keys(state.details).includes(dicts.es["consent.never"]));
  const attest = AssistantMount.dialogContent({ action: "request_attestation", origin: BASE, effect: "write", arguments: { origin: WORLD["tri-river"].origin, network: "northgate_pantry" } });
  assert.match(attest.details[dicts.es["consent.to"]], /127\.0\.0\.1:8082/);
  const submit = AssistantMount.dialogContent({ action: "submit_verification", origin: BASE, effect: "irreversible", arguments: {} });
  assert.equal(submit.title, dicts.es["dialog.submit.title"]);
  assert.equal(submit.confirm, dicts.es["dialog.submit.confirm"]);
});

test("without a code on the page the action refuses and asks the member to type it there", async () => {
  const { wallet } = await freshSession();
  const registry = await makeRegistry();
  await wallet.readNotice(NOTICE);
  const refused = await runAction(registry, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.reason, /type their ID and code into the form on the page/);
});

test("on the home page, which has no form or code fields, a refusal says where to go and the form is not drawn", async () => {
  const { session } = await freshSession();
  session.showsForm = false;
  let shown = 0;
  session.events.addEventListener("show-form", () => (shown += 1));
  const registry = await makeRegistry();
  const form = await runAction(registry, "render_form", {});
  assert.equal(form.result.ok, false);
  assert.match(form.result.reason, /Open the wallet/);
  assert.equal(shown, 0);
  const rules = await runAction(registry, "evaluate_rules", {});
  assert.equal(rules.result.ok, false);
  assert.match(rules.result.reason, /Open the wallet/);
});

test("each refusal of the organization reaches the assistant in its own fixed words", async () => {
  const { wallet, session } = await freshSession();
  const registry = await makeRegistry();
  await wallet.readNotice(NOTICE);
  session.typed.set("northgate_pantry", { id: "maria-alvarez-ng", code: "4821" });
  for (const [reason, words] of /** @type {Array<[string, RegExp]>} */ ([
    ["rebind_limit_reached", /will not replace that month's statement/],
    ["rebind_rate_limited", /replaced that statement too many times/],
    ["commitment_not_registered", /not registered for this case number/],
  ])) {
    wallet.requestAttestation = async () => ({ ok: false, reason });
    const refused = await runAction(registry, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" });
    assert.equal(refused.result.ok, false);
    assert.match(refused.result.reason, words, reason);
  }
});

test("a counterfeit statement shows up as a refusal in words, never as its raw reasons", async () => {
  const { wallet } = await freshSession();
  const registry = await makeRegistry();
  await wallet.readNotice(NOTICE);
  const forged = JSON.parse(await readFile(new URL("../examples/counterfeit-statement.json", import.meta.url), "utf8"));
  assert.equal((await wallet.addPasted(JSON.stringify(forged))).ok, true);
  const verdict = await runAction(registry, "verify_all", {});
  const line = verdict.result.statements[0];
  assert.equal(line, "A website the state does not recognize: 96 hours claimed, does not count (nobody the state trusts vouches for this website).");
});

test("the irreversible action opens the site's own dialog, in plain words", async () => {
  await freshSession();
  await makeRegistry();
  const { AssistantMount } = await import("../site.js");
  const content = AssistantMount.dialogContent({ action: "submit_verification", origin: BASE, effect: "irreversible", arguments: {} });
  assert.match(content.sentence, /cannot be undone/);
  assert.match(content.sentence, /keeps no copy/);
  assert.match(content.refusal, /not showing/, "with no form on the page there is no dialog");
  assert.ok(actionRef(await makeRegistry(), "submit_verification"));
});

test("the receipt dialog states the number of fingerprints actually sent: one good statement plus a counterfeit is 1, not 2", async () => {
  const { wallet, session } = await freshSession();
  const registry = await makeRegistry();
  const { AssistantMount } = await import("../site.js");
  const dicts = { en: JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8")), es: JSON.parse(await readFile(new URL("../i18n/es.json", import.meta.url), "utf8")) };
  session.i18n = new I18n(dicts, "en");
  await wallet.readNotice(NOTICE);
  await wallet.vault.set("legal_name", "Maria Alvarez");
  session.typed.set("northgate_pantry", { id: "maria-alvarez-ng", code: DEMO_CODES["maria-alvarez-ng"] });
  assert.equal((await runAction(registry, "request_attestation", { origin: WORLD["tri-river"].origin, network: "northgate_pantry" })).result.ok, true);
  const forged = await readFile(new URL("../examples/counterfeit-statement.json", import.meta.url), "utf8");
  assert.equal((await wallet.addPasted(forged)).ok, true);
  await wallet.verifyAll();
  assert.equal((await wallet.renderForm()).ok, true);
  assert.equal(wallet.statements().length, 2, "the wallet holds both");
  session.flags.formShownGen = wallet.generation();
  const item = { action: "submit_verification", origin: BASE, effect: "irreversible", arguments: {} };
  const sends = AssistantMount.dialogContent(item).details[dicts.en["consent.sends"]];
  assert.match(sends, /\(1\)/);
  assert.doesNotMatch(sends, /\(2\)/);
  session.i18n = new I18n(dicts, "es");
  assert.match(AssistantMount.dialogContent(item).details[dicts.es["consent.sends"]], /\(1\)/);
  assert.equal(wallet.receiptCount(), 1, "only the one that counts is sent");
  // Nothing to send before there is a form.
  await wallet.removeStatement(wallet.statements()[0].bundle.attestation.nonce);
  assert.equal(wallet.receiptCount(), 0);
});
