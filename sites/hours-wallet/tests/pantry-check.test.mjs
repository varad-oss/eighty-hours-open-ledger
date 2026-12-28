// Step 4's "is this month ready?": the pantries' real published networks and real records service, a scripted model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { FakeWeb, ORIGIN, PROXY, sseReply } from "./engine_harness.mjs";
import { answerMcp } from "../../../workers/issuer/src/readiness.js";
import { askReadiness, covered, question, questionEngine, readRecords } from "../pantry-check.js";

const TRI = "http://127.0.0.1:8082";
const read = (/** @type {string} */ p) => readFile(new URL(p, import.meta.url), "utf8");
const NORTHGATE = { origin: TRI, network: "northgate_pantry" };
const RIVERSIDE = { origin: TRI, network: "riverside_kitchen" };

/**
 * Ask a pantry, with each model reply given by `decide`.
 *
 * @param {{ origin: string, network: string }} org
 * @param {(body: any) => any} decide - A reply for sseReply.
 * @param {{ lang?: string, mcp?: () => Response }} [options]
 */
async function ask(org, decide, { lang, mcp } = {}) {
  const web = new FakeWeb().install();
  /** @type {any[]} */
  const model = [];
  try {
    const manifest = JSON.parse(await read("../agent-manifest.json"));
    delete manifest.actions; // Node cannot import a module over http, and this question uses no site action.
    web.json(`${ORIGIN}/agent-manifest.json`, manifest);
    web.json(`${ORIGIN}/hours_wallet.network.json`, JSON.parse(await read("../hours_wallet.network.json")));
    web.json(`${TRI}/agent-manifest.json`, JSON.parse(await read("../../tri-river-food/agent-manifest.json")));
    for (const name of ["northgate_pantry", "riverside_kitchen"]) {
      web.json(`${TRI}/${name}.network.json`, JSON.parse(await read(`../../tri-river-food/${name}.network.json`)));
    }
    for (const id of ["northgate", "riverside"]) {
      const config = JSON.parse(await read(`../../../workers/issuer/instances/tri-river-food/${id}.config.json`));
      web.on(`${TRI}/${id}/.well-known/mcp`, async (seen) => {
        if (mcp && String(seen.body).includes("tools/call")) {
          return mcp();
        }
        const reply = await answerMcp(new Request(seen.url, { method: "POST", body: seen.body }), config);
        return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
      });
    }
    web.on(`${PROXY}/chat/completions`, (seen) => {
      const body = JSON.parse(String(seen.body));
      model.push(body);
      return sseReply(decide(body));
    });
    const engine = await questionEngine(null, `${ORIGIN}/`);
    const result = await askReadiness({ engine, org, month: "2026-10", lang });
    return { result, web, model };
  } finally {
    web.uninstall();
  }
}

const answered = (/** @type {any} */ body) => body.messages.some((/** @type {any} */ m) => m.role === "tool");
const honest = (/** @type {any} */ body) => (answered(body) ? { content: "It is posted." } : { toolCalls: [{ name: "mcp_statement_readiness", arguments: { period: "2026-10" } }] });
const toolCalls = (/** @type {FakeWeb} */ web) => web.seen.filter((s) => s.url.endsWith("/.well-known/mcp") && String(s.body).includes("tools/call")).map((s) => JSON.parse(String(s.body)).params);

test("each pantry's own assistant checks its own records, and the two pantries answer differently", async () => {
  const north = await ask(NORTHGATE, honest);
  const south = await ask(RIVERSIDE, honest);
  assert.deepEqual(north.result.records, { posted: true, from: "2026-11-01", next: { month: "2026-11", posted: true }, coordinator: { name: "Dana Whitcomb", phone: "555-0142" } });
  assert.deepEqual(south.result.records, { posted: true, from: "2026-11-01", next: { month: "2026-11", posted: false }, coordinator: { name: "Luis Ferreira", phone: "555-0177" } });
  assert.equal(north.result.ok, true);
  assert.equal(north.result.words, "It is posted.");
  assert.deepEqual(north.result.trail.map((s) => s.step), ["agreed", "downloaded", "asked_records", "records_answered", "answered"]);
  assert.equal(north.result.trail[1].agent, "volunteer_desk");
  assert.equal(north.result.trail.at(-1)?.calls, 2, "two model calls, no other agent between");
  assert.deepEqual(toolCalls(north.web), [{ name: "statement_readiness", arguments: { period: "2026-10" } }]);
});

test("the question names a month and nobody, and no key goes to the free server", async () => {
  const { model, web } = await ask(NORTHGATE, honest, { lang: "es" });
  assert.equal(model[0].messages.at(-1).content, question("2026-10", "es"));
  assert.match(question("2026-10", "es"), /Answer in Spanish/);
  const sent = web.seen.map((s) => `${s.url} ${s.body}`).join("\n");
  assert.doesNotMatch(sent, /Maria|Alvarez|JNP-|0041873|4821|7305/);
  assert.ok(web.to(PROXY).every((s) => s.headers.authorization === undefined));
});

test("a model that says yes without asking the records gives no verdict", async () => {
  const { result, web } = await ask(NORTHGATE, () => ({ content: "Yes, everything is posted!" }));
  assert.equal(result.records, null);
  assert.equal(result.ok, true);
  assert.deepEqual(toolCalls(web), []);
});

test("the verdict is what the records said, whatever the model says about them", async () => {
  const { result } = await ask(RIVERSIDE, (body) => (answered(body) ? { content: "November is posted too." } : { toolCalls: [{ name: "mcp_statement_readiness", arguments: { period: "2026-10" } }] }));
  assert.equal(result.records?.next?.posted, false);
});

test("another month, or another argument, is refused without a card and nothing is sent", async () => {
  for (const args of [{ period: "2026-09" }, { period: "2026-10", name: "Maria" }]) {
    const { result, web } = await ask(NORTHGATE, (body) => (answered(body) ? { content: "I could not check." } : { toolCalls: [{ name: "mcp_statement_readiness", arguments: args }] }));
    assert.deepEqual(toolCalls(web), []);
    assert.equal(result.records, null);
    assert.ok(result.trail.some((s) => s.step === "refused"));
  }
});

test("the yes covers one tool at one organization for one month", () => {
  const info = { kind: "mcp", phase: "call", tool: "statement_readiness", url: `${TRI}/northgate/.well-known/mcp`, argsText: '{"period":"2026-10"}' };
  assert.equal(covered(info, TRI, "2026-10"), true);
  for (const change of [{ kind: "network" }, { phase: "discover" }, { tool: "issue" }, { url: "http://127.0.0.1:8099/mcp" }, { argsText: "not json" }, { argsText: '{"period":"2026-11"}' }, { url: "no" }]) {
    assert.equal(covered({ ...info, ...change }, TRI, "2026-10"), false, JSON.stringify(change));
  }
});

test("records that are not about the month, or not records, are not read", () => {
  assert.equal(readRecords("Error", "2026-10"), null);
  assert.equal(readRecords('{"period":"2026-11","roster_closed":true}', "2026-10"), null);
  assert.equal(readRecords('{"period":"2026-10","roster_closed":"yes"}', "2026-10"), null);
  const odd = readRecords(JSON.stringify({ period: "2026-10", roster_closed: true, statements_from: "<b>", next_month: { period: "soon", roster_closed: true }, coordinator: { name: "A\u202Eb", phone: 5 } }), "2026-10");
  assert.deepEqual(odd, { posted: true, from: "", next: null, coordinator: { name: "A[U+202E]b", phone: "" } });
});

test("an assistant that cannot be reached, or records that fail, end in no answer or no verdict, never in a yes", async () => {
  const gone = await ask({ origin: TRI, network: "no_such_network" }, honest);
  assert.deepEqual([gone.result.ok, gone.result.records], [false, null]);
  const broken = await ask(NORTHGATE, honest, { mcp: () => new Response("no", { status: 500 }) });
  assert.equal(broken.result.records, null);
});
