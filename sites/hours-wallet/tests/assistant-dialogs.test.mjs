// The assistant's write actions, through the real patched Engine and the wallet's real actions and dialogs:
// each one asks first, in the page's language, with the same To / Sends / Does not send facts as the page's
// own buttons, and nothing is sent or saved until the member says yes.
// Run: node --test "tests/*.test.mjs" (from sites/hours-wallet)
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFile } from "node:fs/promises";

import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { FIXED_NOW, LOCAL_CONFIG, startWorld } from "./world_harness.mjs";
import { BASE, installDocument } from "./site_harness.mjs";
import { FakeWeb, ORIGIN, bootEngine, orHung, toolMessages } from "./engine_harness.mjs";
import { ScriptedModel } from "./scripted_model.mjs";

const { Wallet } = await import("../wallet.js");
const { Vault, MemoryBackend } = await import("../vault.js");
const { useSession, TypedCodes } = await import("../session.js");
const { I18n } = await import("../i18n.js");
const { consentFacts } = await import("../consent.js");
const { registerActions } = await import("../site-actions.js");
const { AssistantMount } = await import("../site.js");
const { reviewActions } = await import("../runtime/action-transport.js");

const NOTICE = await readFile(new URL("../examples/sample-notice.txt", import.meta.url), "utf8");
const DICTS = {
  en: JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8")),
  es: JSON.parse(await readFile(new URL("../i18n/es.json", import.meta.url), "utf8")),
};
const MANIFEST = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
const NETWORK = JSON.parse(await readFile(new URL("../hours_wallet.network.json", import.meta.url), "utf8"));
const NORTHGATE = { origin: WORLD["tri-river"].origin, network: "northgate_pantry" };

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
const web = new FakeWeb().install();
// The test world runs on this machine. Only the wallet's own page, its manifest and network are faked.
web.passthrough = (url) => !url.startsWith(ORIGIN);
before(async () => {
  world = await startWorld();
});
after(async () => {
  await world.close();
  web.uninstall();
});

/**
 * A wallet session over the test world, in the given language, with a notice read and the member's codes typed.
 *
 * @param {"en" | "es"} lang - The page's language.
 * @returns {Promise<{ wallet: InstanceType<typeof Wallet>, session: any }>} The session.
 */
async function sessionIn(lang) {
  const vault = new Vault(new MemoryBackend());
  await vault.set("member_secret", "ab".repeat(32));
  const wallet = new Wallet({ config: LOCAL_CONFIG, vault, fetchImpl: world.fetchImpl, now: () => FIXED_NOW });
  await wallet.init();
  await wallet.loadTrust();
  await wallet.readNotice(NOTICE);
  const session = {
    wallet,
    i18n: new I18n(DICTS, lang),
    events: new EventTarget(),
    flags: { verified: false, formShownGen: -1 },
    typed: new TypedCodes(),
    changed() {},
    showForm() {},
    formVisible() {
      return this.flags.formShownGen === wallet.generation() && wallet.formCurrent();
    },
  };
  session.typed.set("northgate_pantry", { id: "maria-alvarez-ng", code: DEMO_CODES["maria-alvarez-ng"] });
  useSession(session);
  return { wallet, session };
}

/**
 * Boot the real engine on the wallet's real manifest and network, with its real actions, and the page's own dialogs.
 *
 * @param {ScriptedModel} model - What the model says.
 * @returns {Promise<{ engine: any, document: any }>} The engine and the page.
 */
async function wire(model) {
  web.routes.length = 0;
  web.seen.length = 0;
  const document = await installDocument();
  document.provide("#ns-input", []);
  // The module is a real file in the browser, which Node cannot import over http: register its actions here.
  const manifest = { ...MANIFEST, actions: { ...MANIFEST.actions, module: undefined } };
  const engine = await bootEngine(web, { manifest, network: NETWORK });
  await registerActions({ register: (/** @type {any} */ definition) => engine.actions.register({ base: ORIGIN, network: "hours_wallet" }, definition) });
  engine.top.llm = model;
  document.engine = engine;
  AssistantMount.defaultReview = reviewActions; // what ui.js gives the engine in a browser
  engine.onActionConfirm = AssistantMount.review;
  return { engine, document };
}

/**
 * Wait until the page shows a dialog, then read it.
 *
 * @param {any} document - The page.
 * @returns {Promise<{ dialog: any, title: string, sentence: string, facts: Record<string, string>, buttons: string[] }>} The dialog.
 */
async function nextDialog(document) {
  for (let i = 0; i < 400; i++) {
    const dialog = document.body.children.find((/** @type {any} */ c) => c.tag === "dialog" && c.open);
    if (dialog) {
      const terms = dialog.querySelectorAll("dt").map((/** @type {any} */ t) => t.textContent);
      const values = dialog.querySelectorAll("dd").map((/** @type {any} */ t) => t.textContent);
      return {
        dialog,
        title: dialog.querySelector("h2").textContent,
        sentence: dialog.querySelectorAll("p")[0]?.textContent ?? "",
        facts: Object.fromEntries(terms.map((/** @type {string} */ t, /** @type {number} */ n) => [t, values[n]])),
        buttons: dialog.querySelectorAll("button").map((/** @type {any} */ b) => b.textContent),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`The page never showed a dialog. The model was told: ${JSON.stringify(document.engine.trace.events.filter((/** @type {any} */ e) => e.kind === "tool_result" || e.status === "error").map((/** @type {any} */ e) => e.preview ?? e.error))}`);
}

/** @param {string} prefix - A request URL prefix. @returns {number} How many requests the world saw to it. */
const sent = (prefix) => world.requests.filter((r) => r.url.startsWith(prefix)).length;

const CASES = /** @type {Array<{ action: string, args: Record<string, string>, words: string, facts: (s: any) => { to: string, sends: string, never: string }, requests: string }>} */ ([
  {
    action: "request_attestation",
    args: NORTHGATE,
    words: "dialog.issuer",
    facts: (s) => consentFacts("issuer", { wallet: s.wallet, i18n: s.i18n, origin: NORTHGATE.origin }),
    requests: NORTHGATE.origin,
  },
  {
    action: "fetch_state_records",
    args: {},
    words: "dialog.state",
    facts: (s) => consentFacts("state", { wallet: s.wallet, i18n: s.i18n }),
    requests: "http://127.0.0.1:8086",
  },
]);

for (const lang of /** @type {const} */ (["en", "es"])) {
  for (const c of CASES) {
    test(`${lang}: the assistant's ${c.action} opens the page's dialog with the page's own facts, and Escape sends nothing`, async () => {
      const { session } = await sessionIn(lang);
      const model = new ScriptedModel([{ tool: `website_${c.action}`, arguments: c.args }, { text: "ok" }]);
      const { engine, document } = await wire(model);
      const before = sent(c.requests);
      const turn = engine.runTurn("go");
      const shown = await nextDialog(document);
      const dict = DICTS[lang];
      assert.equal(shown.title, dict[`${c.words}.title`]);
      assert.equal(shown.sentence, dict[`${c.words}.sentence`]);
      const facts = c.facts(session);
      assert.deepEqual(shown.facts, { [dict["consent.to"]]: facts.to, [dict["consent.sends"]]: facts.sends, [dict["consent.never"]]: facts.never });
      assert.deepEqual(shown.buttons, [dict["consent.send"], dict["consent.cancel"]]);
      assert.equal(sent(c.requests), before, "nothing is sent while the dialog is open");
      shown.dialog.pressEscape();
      await turn;
      assert.equal(sent(c.requests), before, "Escape sends nothing");
      assert.match(toolMessages(model)[0].content, /cancelled/);
      assert.match(toolMessages(model)[0].content, /nothing was sent/i);
    });

    test(`${lang}: the assistant's ${c.action} runs only after the member confirms`, async () => {
      await sessionIn(lang);
      const model = new ScriptedModel([{ tool: `website_${c.action}`, arguments: c.args }, { text: "ok" }]);
      const { engine, document } = await wire(model);
      const before = sent(c.requests);
      const turn = engine.runTurn("go");
      const shown = await nextDialog(document);
      shown.dialog.close("confirm");
      await turn;
      assert.ok(sent(c.requests) > before, "the request went out after the yes");
      assert.match(toolMessages(model)[0].content, /"status":"succeeded"/);
    });
  }

  test(`${lang}: vault_write opens a dialog that says it saves on this device and sends nothing`, async () => {
    const { wallet } = await sessionIn(lang);
    const model = new ScriptedModel([{ tool: "website_vault_write", arguments: { field: "legal_name", value: "Maria Alvarez" } }, { text: "ok" }]);
    const { engine, document } = await wire(model);
    const turn = engine.runTurn("save my name");
    const shown = await nextDialog(document);
    const dict = DICTS[lang];
    assert.equal(shown.title, dict["dialog.vault.title"]);
    assert.equal(shown.sentence, dict["dialog.vault.sentence"]);
    assert.match(shown.sentence, lang === "en" ? /on this device/ : /en este dispositivo/);
    assert.match(shown.sentence, lang === "en" ? /sends nothing/ : /no env[ií]a nada/i);
    assert.equal(shown.facts[dict["consent.to"]], dict["consent.vault.to"]);
    assert.equal(shown.facts[dict["consent.sends"]], dict["consent.vault.sends"]);
    assert.match(shown.facts[dict["consent.saves"]], /Maria Alvarez/);
    assert.deepEqual(shown.buttons, [dict["dialog.vault.confirm"], dict["dialog.vault.decline"]]);
    assert.equal(wallet.vault.get("legal_name"), undefined, "nothing saved before the answer");
    shown.dialog.pressEscape();
    await turn;
    assert.equal(wallet.vault.get("legal_name"), undefined, "declined: nothing saved");
    assert.match(toolMessages(model)[0].content, /cancelled/);
  });
}

test("vault_write saves after the member confirms", async () => {
  const { wallet } = await sessionIn("en");
  const model = new ScriptedModel([{ tool: "website_vault_write", arguments: { field: "legal_name", value: "Maria Alvarez" } }, { text: "ok" }]);
  const { engine, document } = await wire(model);
  const turn = engine.runTurn("save my name");
  (await nextDialog(document)).dialog.close("confirm");
  await turn;
  assert.equal(wallet.vault.get("legal_name"), "Maria Alvarez");
});

test("vault_write of a notice says how much text it will read, and still sends nothing", async () => {
  const { session } = await sessionIn("en");
  const content = AssistantMount.dialogContent({ action: "vault_write", origin: BASE, effect: "write", arguments: { field: "notice_text", value: NOTICE } });
  assert.match(content.details[session.i18n.t("consent.saves")], new RegExp(String(NOTICE.length)));
  assert.equal(content.details[session.i18n.t("consent.sends")], DICTS.en["consent.vault.sends"]);
});

test("a chat form that bundles a write with another action is refused, and nothing runs", async () => {
  await sessionIn("en");
  await installDocument();
  await assert.rejects(
    AssistantMount.review([
      { action: "vault_write", origin: BASE, effect: "write", arguments: { field: "legal_name", value: "x" } },
      { action: "fetch_state_records", origin: BASE, effect: "write", arguments: {} },
    ]),
    /Nothing ran/,
  );
});

// ------------------------------------------------------------------------------------------------ Task 19 review

/** The sample notice for another case number. */
const OTHER_NOTICE = NOTICE.replaceAll("0041873", "0041874");

test("C7: after the notice changes within one question, asking the state again asks the member and sends the new notice", async () => {
  const { wallet } = await sessionIn("en");
  const scripted = new ScriptedModel([{ tool: "website_fetch_state_records" }, { tool: "website_fetch_state_records" }, { tool: "website_fetch_state_records" }, { text: "ok" }]);
  const { engine, document } = await wire(scripted);
  engine.top.llm = { calls: scripted.calls, chat: async (/** @type {any} */ request) => {
    if (scripted.calls.length === 2) assert.equal((await wallet.readNotice(OTHER_NOTICE)).ok, true);
    return scripted.chat(request);
  } };
  const before = sent("http://127.0.0.1:8086");
  const turn = engine.runTurn("ask twice");
  (await nextDialog(document)).dialog.close("confirm");
  const again = await nextDialog(document);
  assert.match(Object.values(again.facts).join(" "), /0041874/);
  again.dialog.close("confirm");
  await turn;
  assert.equal(sent("http://127.0.0.1:8086"), before + 2);
  const results = toolMessages(scripted).map((m) => m.content);
  assert.match(results[1], /not sent again/, "with nothing changed it is not repeated");
  assert.doesNotMatch(results[2], /not sent again/);
});

for (const lang of /** @type {const} */ (["en", "es"])) {
  test(`${lang}: C8: saving a notice shows what the fixed rules read from it, with the case number masked`, async () => {
    const { session } = await sessionIn(lang);
    const content = AssistantMount.dialogContent({ action: "vault_write", origin: BASE, effect: "write", arguments: { field: "notice_text", value: NOTICE } });
    const saves = content.details[session.i18n.t("consent.saves")];
    const notice = session.wallet.noticeSummary();
    for (const part of [notice.period.start.slice(0, 7), notice.deadline, "JNP-…873", String(NOTICE.length)]) {
      assert.ok(saves.includes(part), `${part} in ${saves}`);
    }
    assert.ok(!saves.includes(notice.case_ref), "the whole case number is not shown");
    const unread = AssistantMount.dialogContent({ action: "vault_write", origin: BASE, effect: "write", arguments: { field: "notice_text", value: "Hello there" } });
    assert.ok(unread.details[session.i18n.t("consent.saves")].includes(session.i18n.t("notice.missing.case_ref")));
  });
}

for (const action of ["fetch_state_records", "request_attestation", "submit_verification"]) {
  test(`C8: ${action}: if the notice changes while the dialog is open, the yes sends nothing`, async () => {
    const { wallet, session } = await sessionIn("en");
    if (action === "submit_verification") {
      await wallet.vault.set("legal_name", "Maria Alvarez");
      assert.equal((await wallet.requestAttestation({ ...NORTHGATE, rosterId: "maria-alvarez-ng", code: DEMO_CODES["maria-alvarez-ng"] })).ok, true);
      await wallet.verifyAll();
      assert.equal((await wallet.renderForm()).ok, true);
      session.flags.formShownGen = wallet.generation();
    }
    const model = new ScriptedModel([{ tool: `website_${action}`, arguments: action === "request_attestation" ? NORTHGATE : {} }, { text: "ok" }]);
    const { engine, document } = await wire(model);
    const before = world.requests.filter((r) => r.method === "POST").length;
    const turn = engine.runTurn("go");
    const shown = await nextDialog(document);
    assert.equal((await wallet.readNotice(OTHER_NOTICE)).ok, true);
    shown.dialog.close("confirm");
    await turn;
    assert.equal(world.requests.filter((r) => r.method === "POST").length, before);
    assert.match(toolMessages(model)[0].content, /changed while/);
  });
}

test("C10: a partner's action with the name of one of this page's gets the runtime's dialog, which names the partner", async () => {
  await sessionIn("en");
  (await installDocument()).provide("#ns-input", []);
  /** @type {any[]} */
  const toRuntime = [];
  AssistantMount.defaultReview = async (/** @type {any} */ items) => {
    toRuntime.push(items);
    return false;
  };
  const partner = [{ action: "vault_write", origin: "https://partner.example", effect: "write", arguments: { field: "legal_name", value: "x" } }];
  // Without the guard the page's own dialog opens and waits for an answer: that is a failure, not a hang.
  assert.equal(await orHung(AssistantMount.review(partner), 1000), false);
  assert.deepEqual(toRuntime, [partner]);
});

test("C11: a direction-changing character in what the assistant sends is named in the dialog, not obeyed", async () => {
  await sessionIn("en");
  const content = AssistantMount.dialogContent({ action: "vault_write", origin: BASE, effect: "write", arguments: { field: "legal_name", value: "Maria \u202Ezeravl" } });
  const text = `${Object.values(content.details).join(" ")} ${content.exact}`;
  assert.ok(text.includes("[U+202E]"));
  assert.ok(!text.includes("\u202E"));
});
