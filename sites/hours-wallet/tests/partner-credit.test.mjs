// A translation is credited to Lingo Bridge only when Lingo Bridge was asked (runtime patch 0011 and partner-credit.js).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, beforeEach } from "node:test";

import { FakeWeb, PARTNER, bootEngine, servePartner } from "./engine_harness.mjs";
import { ScriptedModel } from "./scripted_model.mjs";

const web = new FakeWeb().install();
after(() => web.uninstall());
beforeEach(() => {
  web.routes.length = 0;
  web.seen.length = 0;
});

const { TRANSLATOR, checkTranslatorCredit } = await import("../partner-credit.js");
const wallet = JSON.parse(await readFile(new URL("../hours_wallet.network.json", import.meta.url), "utf8"));
const NOTE = "Lingo Bridge was not asked.";

/** A page whose front agent has a helper with the given tools. */
async function boot(/** @type {string[]} */ helperTools, /** @type {any[]} */ steps) {
  servePartner(web, PARTNER, "partner_net");
  const network = { llm_config: { model_name: "alibaba/qwen3.8-flash" }, tools: [
    { name: "front", function: { description: "Front." }, instructions: "Front.", tools: ["helper"] },
    { name: "helper", function: { description: "Helps." }, instructions: "Help.", tools: helperTools },
  ] };
  const engine = await bootEngine(web, { network });
  const model = new ScriptedModel(steps);
  /** @type {any[]} */
  const choices = [];
  const chat = model.chat.bind(model);
  model.chat = async (/** @type {any} */ request) => (choices.push(request.toolChoice), chat(request));
  engine.top.llm = model;
  /** @type {any[]} */
  const cards = [];
  engine.onConsent = async (/** @type {any} */ info) => (cards.push(info), "decline");
  return { engine, model, choices, cards };
}

const toHelper = { tool: "helper", arguments: { request: "Chinese: hello" } };

test("0011: a helper whose only tool is a partner is made to ask it on its first step, and only then", async () => {
  const { engine, choices, cards } = await boot([`${PARTNER}/partner_net`], [toHelper, { tool: "partner_net", arguments: { request: "hello" } }, { text: "not translated" }, { text: "done" }]);
  await engine.runTurn("hi");
  assert.deepEqual(choices, [undefined, { type: "function", function: { name: "partner_net" } }, undefined, undefined]);
  assert.equal(cards.length, 1, "the visitor is still asked");
});

test("0011: when it answers without asking, its words are dropped and the front agent is told nothing was sent", async () => {
  const { engine, model, cards } = await boot([`${PARTNER}/partner_net`], [toHelper, { text: "MADE UP TRANSLATION" }, { text: "done" }]);
  await engine.runTurn("hi");
  const told = JSON.stringify(model.calls[2].messages);
  assert.doesNotMatch(told, /MADE UP/);
  assert.match(told, /partner_net was not asked/);
  assert.equal(cards.length, 0);
});

test("0011: a helper with no partner, or with a choice of partners, is left alone", async () => {
  for (const tools of [[], [`${PARTNER}/partner_net`, `${PARTNER}/other_net`]]) {
    const { engine, model, choices } = await boot(tools, [toHelper, { text: "my own words" }, { text: "done" }]);
    await engine.runTurn("hi");
    assert.deepEqual(choices, [undefined, undefined, undefined]);
    assert.match(JSON.stringify(model.calls[2].messages), /my own words/);
  }
});

test("the page corrects an answer that credits the translator without contact, turn by turn", async () => {
  const answers = ["Lingo Bridge Translation: ...", "Lingo Bridge Translation: ...", "80 hours.", "From lingo_bridge: ..."];
  const engine = { asks: true, async resolveRemote(/** @type {string} */ _url) { return {}; }, async runTurn() {
    if (this.asks) await this.resolveRemote(`https://${TRANSLATOR.host}/lingo_bridge`);
    return { text: answers.shift() };
  } };
  checkTranslatorCredit(engine, () => NOTE);
  assert.doesNotMatch((await engine.runTurn()).text ?? "", /not asked/, "asked: the credit stands");
  engine.asks = false;
  assert.ok((await engine.runTurn()).text?.endsWith(NOTE), "an earlier turn's contact does not count");
  assert.equal((await engine.runTurn()).text, "80 hours.");
  assert.ok((await engine.runTurn()).text?.endsWith(NOTE));
});

test("the address it watches is the one in the wallet's network, and the language is its own required field", () => {
  const helper = wallet.tools.find((/** @type {any} */ t) => t.name === "language_helper");
  assert.deepEqual(helper.tools, [`https://${TRANSLATOR.host}/lingo_bridge`]);
  assert.deepEqual(helper.function.parameters.required, ["language", "text"]);
});
