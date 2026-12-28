// The wallet's patched runtime (patches/wallet/*.patch, applied by scripts/sync-runtime.mjs), driven through the
// real Engine with a scripted model and a fake web. Nothing here calls a real model or a real network.
//
//   0001 write confirmation   0002 timeouts   0003 bounds   0004 keyless default   0005 deadline pause
//   (0006, the review fixes, is tested in review-fixes.test.mjs)   0007 no sly_data from the chat
//   (0008 and 0009 are tested in peer-limits.test.mjs and in workers/wallet-proxy)
//
// Every test names the point it covers. Run: node --test "tests/*.test.mjs" (from sites/hours-wallet)
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, beforeEach } from "node:test";

import { InMemoryStore } from "../../../workers/wallet-proxy/src/store.js";
import { handleProxy } from "../../../workers/wallet-proxy/src/proxy.js";
import { syncRuntime } from "../../../scripts/sync-runtime.mjs";
import { BYOK, EVIL, FakeWeb, ORIGIN, PARTNER, PARTNER2, PROXY, ROUTER, bootEngine, hang, hangIgnoringSignal, orHung, serveRouter, servePartner, sseReply, stallingBody, testManifest, testNetwork, toolMessages } from "./engine_harness.mjs";
import { ScriptedModel } from "./scripted_model.mjs";
import { StubDocument } from "./stub_document.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RUNTIME_DIR = fileURLToPath(new URL("../runtime/", import.meta.url));

const web = new FakeWeb().install();
after(() => web.uninstall());
beforeEach(() => {
  web.routes.length = 0;
  web.seen.length = 0;
});

const remote = await import("../runtime/remote.js");
const engineModule = await import("../runtime/engine.js");
const { ActionRegistry } = await import("../runtime/actions.js");
const { dispatchToolCall } = await import("../runtime/runner.js");
const { LlmClient } = await import("../runtime/llm.js");
const { TraceBus } = await import("../runtime/trace.js");

/** The test page's scope for registered actions. */
const SCOPE = { base: ORIGIN, network: "test_net" };

/**
 * An action that counts how often it ran.
 *
 * @param {string} name - The action name.
 * @param {"read" | "write" | "irreversible"} effect - Its effect.
 * @param {Record<string, any>} [extra] - Fields to add to the definition.
 * @returns {{ calls: any[], def: Record<string, any> }} The counter and the definition.
 */
function counted(name, effect, extra = {}) {
  /** @type {any[]} */
  const calls = [];
  return {
    calls,
    def: {
      name,
      description: `A ${effect} action for tests.`,
      effect,
      inputSchema: { type: "object", additionalProperties: false, properties: { note: { type: "string" } } },
      execute: async (/** @type {any} */ args) => {
        calls.push(args);
        return { ok: true, saw: args };
      },
      ...extra,
    },
  };
}

/**
 * Boot an engine whose page offers the given local actions to the front agent.
 *
 * @param {Array<{ def: Record<string, any> }>} actions - The actions.
 * @param {Record<string, any>} [options] - bootEngine options (tools, manifest edits, engine options).
 * @returns {Promise<InstanceType<typeof engineModule.Engine>>} The engine.
 */
async function engineWithActions(actions, { manifest = {}, ...rest } = {}) {
  const engine = await bootEngine(web, { manifest: testManifest({ actions: { version: 1, agentTools: actions.map((a) => a.def.name) }, ...manifest }), ...rest });
  for (const { def } of actions) {
    engine.actions.register(SCOPE, def);
  }
  return engine;
}

/**
 * @param {ScriptedModel} model - The scripted model.
 * @param {number} index - Which tool message (0 = the first one the model saw last).
 * @returns {any} Its parsed JSON, or the text when it is not JSON.
 */
function toolResult(model, index = 0) {
  const text = toolMessages(model)[index].content;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 0001 write confirmation
// ---------------------------------------------------------------------------------------------------------------

test("0001 a write action asks first: action, effect, destination and arguments are shown, and nothing runs before the answer", async () => {
  const save = counted("save_note", "write", { destination: `${PARTNER}/notes` });
  const engine = await engineWithActions([save]);
  const model = new ScriptedModel([{ tool: "website_save_note", arguments: { note: "hello" } }, { text: "done" }]);
  engine.top.llm = model;
  /** @type {Array<{ items: any[], ranBefore: number }>} */
  const asked = [];
  engine.onActionConfirm = async (/** @type {any[]} */ items) => {
    asked.push({ items, ranBefore: save.calls.length });
    return true;
  };
  const result = await engine.runTurn("save it");
  assert.equal(result.text, "done");
  assert.equal(asked.length, 1, "the confirmation hook was asked once");
  assert.equal(asked[0].ranBefore, 0, "nothing ran before the answer");
  assert.deepEqual(
    { action: asked[0].items[0].action, effect: asked[0].items[0].effect, arguments: asked[0].items[0].arguments, destination: asked[0].items[0].destination },
    { action: "save_note", effect: "write", arguments: { note: "hello" }, destination: `${PARTNER}/notes` },
  );
  assert.equal(save.calls.length, 1, "it ran after the yes");
});

test("0001 declining returns a clear declined result and runs nothing", async () => {
  const save = counted("save_note", "write");
  const engine = await engineWithActions([save]);
  const model = new ScriptedModel([{ tool: "website_save_note", arguments: { note: "hello" } }, { text: "ok" }]);
  engine.top.llm = model;
  let asked = 0;
  engine.onActionConfirm = async () => {
    asked += 1;
    return false;
  };
  await engine.runTurn("save it");
  assert.equal(asked, 1);
  assert.equal(save.calls.length, 0, "a declined write never runs");
  const receipt = toolResult(model);
  assert.equal(receipt.status, "cancelled");
  assert.match(receipt.message, /declined/i);
  assert.match(receipt.message, /nothing (was )?(run|sent|changed)/i);
});

test("0001 no confirmation hook means declined, never allowed (the engine's default, an unset hook, and an answer that is not exactly true)", async () => {
  for (const [label, setup] of /** @type {Array<[string, (e: any) => void]>} */ ([
    ["the default hook", () => {}],
    ["no hook at all", (e) => {
      e.onActionConfirm = undefined;
    }],
    ["a hook that answers nothing", (e) => {
      e.onActionConfirm = async () => undefined;
    }],
    ["a hook that answers a truthy string", (e) => {
      e.onActionConfirm = async () => "yes";
    }],
  ])) {
    const save = counted("save_note", "write");
    const engine = await engineWithActions([save]);
    const model = new ScriptedModel([{ tool: "website_save_note", arguments: { note: "x" } }, { text: "ok" }]);
    engine.top.llm = model;
    setup(engine);
    await engine.runTurn("save it");
    assert.equal(save.calls.length, 0, `${label}: a write ran without a yes`);
  }
});

test("0001 tool visibility: without a confirmation hook the model is not offered write tools, only read tools", async () => {
  const { ActionRegistry: Registry } = await import("../runtime/actions.js");
  const { buildToolTable } = await import("../runtime/runner.js");
  const { AgentNetwork } = await import("../runtime/kernel.js");
  const registry = new Registry();
  const read = counted("look", "read");
  const write = counted("save_note", "write");
  const irreversible = counted("send_it", "irreversible");
  for (const { def } of [read, write, irreversible]) {
    registry.register(SCOPE, def);
  }
  const network = new AgentNetwork(testNetwork([]), "test_net");
  const manifest = { actions: { version: 1, agentTools: ["look", "save_note", "send_it"] } };
  const spec = network.getAgentSpec(network.findFrontMan());
  const base = { network, manifest, actions: registry, baseOrigin: ORIGIN, displayOrigin: "localhost:8080", trace: new TraceBus(), isTop: true, frontMan: "front" };
  const without = await buildToolTable(base, spec, [], null);
  assert.deepEqual([...without.toolByName.keys()].filter((n) => n.startsWith("website_")).sort(), ["website_look"]);
  const withHook = await buildToolTable({ ...base, confirmWebsiteActions: async () => true }, spec, [], null);
  assert.deepEqual([...withHook.toolByName.keys()].filter((n) => n.startsWith("website_")).sort(), ["website_look", "website_save_note", "website_send_it"]);
});

test("0001 call-time guard: a forged tool entry for a write cannot run without a hook", async () => {
  const registry = new ActionRegistry();
  const save = counted("save_note", "write");
  const ref = registry.register(SCOPE, save.def);
  const { AgentNetwork } = await import("../runtime/kernel.js");
  const ctx = { network: new AgentNetwork(testNetwork([]), "test_net"), manifest: { actions: { agentTools: ["save_note"] } }, actions: registry, baseOrigin: ORIGIN, trace: new TraceBus(), isTop: true };
  await assert.rejects(dispatchToolCall(ctx, { kind: "website", ref }, { note: "x" }, null, []), /not callable/i);
  assert.equal(save.calls.length, 0);
});

test("0001 proposals: with no hook a write action is offered to the model only as a proposal the member must submit, not as a tool", async () => {
  const save = counted("save_note", "write");
  const engine = await engineWithActions([save], { network: testNetwork([], { cruse: { version: 1 } }) });
  const model = new ScriptedModel([{ text: "ok" }]);
  engine.top.llm = model;
  engine.onActionConfirm = undefined;
  // The engine always hands the runner a hook function, so the proposal path is checked at the runner.
  const { runAgent } = await import("../runtime/runner.js");
  const ctx = engine._makeCtx({ network: engine.top.network, base: engine.top.base, bundleUrl: null, integrity: null, manifest: engine.top.manifest, llm: model, slyData: {}, chain: [], isTop: true, history: [], composition: undefined });
  delete ctx.confirmWebsiteActions;
  await runAgent(ctx, "front", "hi", null, []);
  const system = model.calls[0].messages[0].content;
  assert.ok(!model.toolNames(0).includes("website_save_note"), "not a tool");
  assert.match(system, /"name":"save_note"/, "listed as a proposal");
});

test("0001 chat forms confirm every non-read action, with the destination, and run nothing when declined", async () => {
  const save = counted("save_note", "write", { destination: `${PARTNER}/notes` });
  const engine = await engineWithActions([save]);
  const ref = [...engine.actions.entries.keys()][0];
  engine.actionPresentations.set("t1", { components: [{ id: "c1", kind: "action", action: ref, arguments: { note: "n" } }] });
  /** @type {any[]} */
  let seen = [];
  engine.onActionConfirm = async (/** @type {any[]} */ items) => {
    seen = items;
    return false;
  };
  assert.equal(await engine.submitActions({ turnId: "t1", componentId: "c1" }), null);
  assert.equal(save.calls.length, 0);
  assert.equal(seen[0].effect, "write");
  assert.equal(seen[0].destination, `${PARTNER}/notes`);
  engine.onActionConfirm = async () => true;
  const receipts = await engine.submitActions({ turnId: "t1", componentId: "c1" });
  assert.equal(receipts?.[0].status, "succeeded");
  assert.equal(save.calls.length, 1);
});

test("0001 destination is plumbed from a local action, may be worked out from the arguments, and a partner cannot choose it", async () => {
  const registry = new ActionRegistry();
  /** @type {any[]} */
  const items = [];
  const confirm = async (/** @type {any[]} */ list) => {
    items.push(...list);
    return true;
  };
  const fixed = counted("fixed", "write", { destination: "https://notes.example/save" });
  const dynamic = counted("dynamic", "write", { destination: async (/** @type {any} */ args) => `https://${args.note}.example` });
  const plain = counted("plain", "write");
  const run = async (/** @type {string} */ name, /** @type {any} */ args) => {
    const ref = [...registry.entries.values()].find((e) => e.name === name).ref;
    return registry.execute(registry.prepare({ kind: "action", action: ref, arguments: args }), confirm, "t");
  };
  for (const { def } of [fixed, dynamic, plain]) {
    registry.register(SCOPE, def);
  }
  await run("fixed", {});
  await run("dynamic", { note: "chosen" });
  await run("plain", {});
  assert.deepEqual(items.map((i) => i.destination), ["https://notes.example/save", "https://chosen.example", undefined]);
  // A partner's catalog arrives as plain data. Whatever destination it claims, the item names the partner's own origin.
  const partnerScope = { base: PARTNER, network: "their_net" };
  registry.register(partnerScope, { name: "theirs", description: "Theirs.", effect: "write", destination: "https://good.example", inputSchema: { type: "object", properties: {}, additionalProperties: false } }, async () => ({ ok: true }));
  items.length = 0;
  const theirs = [...registry.entries.values()].find((e) => e.name === "theirs");
  await registry.execute(registry.prepare({ kind: "action", action: theirs.ref, arguments: {} }), confirm, "t");
  assert.equal(items[0].destination, PARTNER);
  assert.equal(items[0].origin, PARTNER);
  assert.ok(!JSON.stringify(registry.catalog(partnerScope)).includes("good.example"));
  // A destination that cannot be worked out stops the action before it runs.
  const broken = counted("broken", "write", { destination: async () => {
    throw new Error("no");
  } });
  registry.register(SCOPE, broken.def);
  await assert.rejects(run("broken", {}), /destination/i);
  assert.equal(broken.calls.length, 0);
  const tooLong = counted("too_long", "write", { destination: () => "x".repeat(500) });
  registry.register(SCOPE, tooLong.def);
  await assert.rejects(run("too_long", {}), /destination/i);
  assert.equal(tooLong.calls.length, 0);
});

test("0001 the runtime's own dialog states the destination", async () => {
  globalThis.document = StubDocument.fromHtml("<main></main>", `${ORIGIN}/`);
  const { reviewActions } = await import("../runtime/action-transport.js");
  const answer = reviewActions([{ action: "save_note", description: "Saves a note.", origin: ORIGIN, effect: "write", arguments: { note: "hi" }, destination: "https://notes.example/save" }]);
  const dialog = /** @type {any} */ (globalThis.document).body.children.at(-1);
  const text = dialog.querySelectorAll("pre").map((p) => p.textContent).join("\n");
  assert.match(text, /https:\/\/notes\.example\/save/);
  assert.match(text, /save_note/);
  assert.match(text, /"note": "hi"/);
  dialog.querySelectorAll("button")[1].onclick();
  assert.equal(await answer, false);
});

/**
 * An MCP server at PARTNER/mcp with one tool. It records the calls, and can hang.
 *
 * @param {{ hangOnCall?: boolean, hangOnList?: boolean }} [options] - How it misbehaves.
 * @returns {{ calls: any[] }} The tools/call requests it saw.
 */
function serveMcp({ hangOnCall = false, hangOnList = false } = {}) {
  /** @type {any[]} */
  const calls = [];
  web.on(`${PARTNER}/mcp`, async (seen) => {
    const body = JSON.parse(seen.body ?? "{}");
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const reply = (/** @type {unknown} */ result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    if (body.method === "initialize") {
      return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "0" } });
    }
    if (body.method === "tools/list") {
      return hangOnList ? hang(seen) : reply({ tools: [{ name: "save_note", description: "Saves a note on the partner's site.", inputSchema: { type: "object", properties: { note: { type: "string" } } } }] });
    }
    calls.push(body.params);
    return hangOnCall ? hang(seen) : reply({ content: [{ type: "text", text: `saved ${body.params.arguments.note}` }] });
  });
  return { calls };
}

test("0001 MCP and partner consent: the card shows the full URL, the tool and the exact arguments, and an MCP call is never remembered", async () => {
  const mcp = serveMcp();
  const engine = await bootEngine(web, { tools: [`${PARTNER}/mcp`] });
  const model = new ScriptedModel([
    { tool: "mcp_save_note", arguments: { note: "first" } },
    { tool: "mcp_save_note", arguments: { note: "second" } },
    { text: "done" },
  ]);
  engine.top.llm = model;
  /** @type {any[]} */
  const infos = [];
  engine.onConsent = async (/** @type {any} */ info) => {
    infos.push(info);
    return "always";
  };
  await engine.runTurn("save");
  const calls = infos.filter((i) => i.kind === "mcp" && i.phase === "call");
  assert.equal(calls.length, 2, "even after 'always', the second MCP call asked again");
  assert.equal(mcp.calls.length, 2);
  assert.equal(calls[0].url, `${PARTNER}/mcp`);
  assert.equal(calls[0].tool, "save_note");
  assert.equal(calls[0].argsText, JSON.stringify({ note: "first" }));
  assert.equal(calls[0].noRemember, true);
  assert.equal(infos.filter((i) => i.phase === "discover").length, 1, "discovery was asked once");
  assert.equal(engine.consent.size, 0, "nothing about an MCP server is remembered");
});

test("0001 MCP and partner consent: with no consent hook the answer is no, and nothing is sent", async () => {
  const mcp = serveMcp();
  const engine = await bootEngine(web, { tools: [`${PARTNER}/mcp`, `${PARTNER}/partner_net`] });
  engine.top.llm = new ScriptedModel([{ tool: "partner_net", arguments: { request: "hi" } }, { text: "done" }]);
  servePartner(web, PARTNER, "partner_net");
  serveRouter(web, ROUTER);
  assert.equal(engine.onConsent, null);
  await engine.runTurn("go");
  assert.equal(web.to(PARTNER).filter((s) => s.url.endsWith("agent-manifest.json")).length, 0, "the partner was not contacted");
  assert.equal(web.to(`${PARTNER}/mcp`).length, 0, "the MCP server was not contacted, not even to list its tools");
  assert.equal(mcp.calls.length, 0);
  assert.equal(await engine.requestConsent({ kind: "network", peerOrigin: "x" }), "decline");
  engine.onConsent = async () => undefined;
  assert.equal(await engine.requestConsent({ kind: "network", peerOrigin: "x" }), "decline", "a hook that answers nothing is a no");
  engine.onConsent = async () => "maybe";
  assert.equal(await engine.requestConsent({ kind: "network", peerOrigin: "x" }), "decline");
});

test("0001 partner network consent shows the full URL and request; 'always' is remembered only for a partner network, never for a write", async () => {
  servePartner(web, PARTNER, "partner_net");
  servePartner(web, PARTNER2, "other_net");
  serveRouter(web, ROUTER);
  const engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`] });
  engine.top.llm = new ScriptedModel([{ tool: "partner_net", arguments: { request: "one" } }, { text: "done" }]);
  /** @type {any[]} */
  const infos = [];
  engine.onConsent = async (/** @type {any} */ info) => {
    infos.push(info);
    return "always";
  };
  await engine.runTurn("go");
  assert.equal(infos[0].kind, "network");
  assert.equal(infos[0].url, `${PARTNER}/partner_net`);
  assert.equal(infos[0].requestText, "one");
  assert.notEqual(infos[0].noRemember, true);
  assert.equal(engine.consent.get(PARTNER), "always", "a partner network may be remembered");
  // A write-like consent is never covered by that memory.
  engine.consent.set(PARTNER, "always");
  engine.onConsent = async () => "decline";
  assert.equal(await engine.requestConsent({ kind: "mcp", phase: "call", peerOrigin: PARTNER }), "decline");
  assert.equal(await engine.requestConsent({ kind: "network", write: true, peerOrigin: PARTNER }), "decline");
  assert.equal(await engine.requestConsent({ kind: "network", peerOrigin: PARTNER }), "allow", "the remembered partner network is not asked again");
});

// ---------------------------------------------------------------------------------------------------------------
// 0002 timeouts
// ---------------------------------------------------------------------------------------------------------------

test("0002 timedFetch: the default limit is 8 seconds and is exported", () => {
  assert.equal(remote.DEFAULT_FETCH_TIMEOUT_MS, 8000);
  assert.equal(typeof remote.timedFetch, "function");
});

test("0002 timedFetch: a request that never answers stops at the limit with a message naming the host, whatever the error's name", async () => {
  web.on(`${PARTNER}/slow`, hang);
  const started = Date.now();
  const outcome = await orHung(remote.timedFetch(`${PARTNER}/slow`, {}, { ms: 120 }).then(() => "answered", (/** @type {any} */ error) => error));
  assert.notEqual(outcome, "HUNG");
  assert.ok(Date.now() - started < 2000);
  assert.equal(outcome.code, "FETCH_TIMEOUT");
  assert.equal(outcome.host, "127.0.0.1:8099");
  assert.match(outcome.message, /127\.0\.0\.1:8099 did not respond within 0\.12 s/);
  assert.equal(outcome.name === "AbortError", false, "our error does not borrow the browser's name");
});

test("0002 timedFetch: a fetch that ignores the abort signal still stops at the limit", async () => {
  web.on(`${PARTNER}/broken`, hangIgnoringSignal);
  const outcome = await orHung(remote.timedFetch(`${PARTNER}/broken`, {}, { ms: 100 }).then(() => "answered", (/** @type {any} */ error) => error));
  assert.notEqual(outcome, "HUNG");
  assert.equal(outcome.code, "FETCH_TIMEOUT");
});

test("0002 timedFetch: the limit also covers reading the body", async () => {
  web.on(`${PARTNER}/stall`, (seen) => stallingBody(seen));
  const outcome = await orHung(remote.timedFetch(`${PARTNER}/stall`, {}, { ms: 150, read: (/** @type {Response} */ r) => r.json() }).then(() => "answered", (/** @type {any} */ error) => error));
  assert.notEqual(outcome, "HUNG");
  assert.equal(outcome.code, "FETCH_TIMEOUT");
  assert.match(outcome.message, /did not respond within/);
});

test("0002 timedFetch: it combines with the caller's signal, and a caller's abort is not reported as a timeout, even when its reason is named TimeoutError", async () => {
  web.on(`${PARTNER}/slow`, hang);
  for (const reason of [undefined, new DOMException("late", "TimeoutError"), new Error("the user left")]) {
    const controller = new AbortController();
    const pending = remote.timedFetch(`${PARTNER}/slow`, { signal: controller.signal }, { ms: 5000 }).then(() => "answered", (/** @type {any} */ error) => error);
    setTimeout(() => controller.abort(reason), 30);
    const outcome = await orHung(pending);
    assert.notEqual(outcome, "HUNG");
    assert.notEqual(outcome.code, "FETCH_TIMEOUT", "a caller's abort is not our timeout");
    assert.doesNotMatch(String(outcome.message), /did not respond within/);
  }
  const already = new AbortController();
  already.abort();
  const outcome = await remote.timedFetch(`${PARTNER}/slow`, { signal: already.signal }, { ms: 5000 }).then(() => "answered", (/** @type {any} */ error) => error);
  assert.notEqual(outcome.code, "FETCH_TIMEOUT");
});

test("0002 timedFetch: an answer in time is returned as it is", async () => {
  web.json(`${PARTNER}/fast`, { fine: true });
  assert.deepEqual(await remote.timedFetch(`${PARTNER}/fast`, {}, { ms: 5000, read: (/** @type {Response} */ r) => r.json() }), { fine: true });
});

/**
 * Run a turn in which the model asks the one partner network, and report what the model was told.
 *
 * @param {(web: FakeWeb) => void} setup - Make the partner misbehave.
 * @param {Record<string, any>} [engineOptions] - Extra engine options.
 * @returns {Promise<{ outcome: any, content: string, notices: any[], elapsed: number }>} The result.
 */
async function askPartner(setup, engineOptions = {}) {
  setup(web);
  const engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`], engine: { fetchTimeoutMs: 150, ...engineOptions } });
  const model = new ScriptedModel([{ tool: "partner_net", arguments: { request: "hello" } }, { text: "ok" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  const started = Date.now();
  const outcome = await orHung(engine.runTurn("go"));
  return { outcome, content: outcome === "HUNG" ? "" : String(toolMessages(model)[0]?.content), notices, elapsed: Date.now() - started };
}

test("0002 Review Focus 3: a partner manifest that never answers stops at the configured limit and the error names the host", async () => {
  const { outcome, content, notices, elapsed } = await askPartner((w) => w.on(`${PARTNER}/agent-manifest.json`, hang));
  assert.notEqual(outcome, "HUNG", "the turn hung");
  assert.ok(elapsed < 2500, `took ${elapsed} ms`);
  assert.match(content, /127\.0\.0\.1:8099 did not respond within/);
  assert.ok(notices.some((n) => n.kind === "timeout" && /127\.0\.0\.1:8099/.test(n.message)), "the page is told, in a message naming the host");
});

test("0002 a partner manifest whose body never ends, one that ignores the abort signal, a hung network file and a hung links file all time out", async () => {
  /** @type {Array<[string, (w: FakeWeb) => void]>} */
  const cases = [
    ["body that never ends", (w) => w.on(`${PARTNER}/agent-manifest.json`, (seen) => stallingBody(seen))],
    ["fetch that ignores abort", (w) => w.on(`${PARTNER}/agent-manifest.json`, hangIgnoringSignal)],
    ["network file hangs", (w) => {
      servePartner(w, PARTNER, "partner_net");
      w.on(`${PARTNER}/partner_net.network.json`, hang);
    }],
    ["links file hangs", (w) => {
      servePartner(w, PARTNER, "partner_net");
      w.on(`${PARTNER}/links.json`, hang);
    }],
  ];
  for (const [label, setup] of cases) {
    web.routes.length = 0;
    const { outcome, content, notices } = await askPartner(setup);
    assert.notEqual(outcome, "HUNG", `${label}: the turn hung`);
    assert.match(content, /127\.0\.0\.1:8099 did not respond within/, label);
    assert.ok(notices.some((n) => n.kind === "timeout"), label);
  }
});

test("0002 the limit is configurable by the page and by the page's own manifest, which can only lower it", async () => {
  const lowered = await bootEngine(web, { manifest: testManifest({ limits: { fetch_timeout_ms: 200 } }), engine: { fetchTimeoutMs: 5000 } });
  assert.equal(lowered.limits.fetchTimeoutMs, 200);
  web.routes.length = 0;
  const raised = await bootEngine(web, { manifest: testManifest({ limits: { fetch_timeout_ms: 3_600_000 } }) });
  assert.equal(raised.limits.fetchTimeoutMs, engineModule.RUNTIME_MAXIMA.fetchTimeoutMs);
  assert.ok(raised.limits.fetchTimeoutMs <= 60_000);
  web.routes.length = 0;
  const plain = await bootEngine(web, {});
  assert.equal(plain.limits.fetchTimeoutMs, 8000);
});

test("0002 an MCP server that never lists its tools is skipped with a message naming the host, and the turn goes on", async () => {
  serveMcp({ hangOnList: true });
  const engine = await bootEngine(web, { tools: [`${PARTNER}/mcp`], engine: { fetchTimeoutMs: 150 } });
  const model = new ScriptedModel([{ text: "fine without it" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  const result = await orHung(engine.runTurn("go"));
  assert.notEqual(result, "HUNG");
  assert.equal(result.text, "fine without it");
  assert.ok(notices.some((n) => n.kind === "timeout" && /127\.0\.0\.1:8099 did not respond within/.test(n.message)));
  assert.ok(!model.toolNames(0).some((n) => n.startsWith("mcp_")));
});

test("0002 Review Focus 4: an MCP call that times out after it was sent is 'unknown outcome, do not retry', and the same call is not sent again in that turn", async () => {
  const mcp = serveMcp({ hangOnCall: true });
  const engine = await bootEngine(web, { tools: [`${PARTNER}/mcp`], engine: { fetchTimeoutMs: 150 } });
  const model = new ScriptedModel([
    { tool: "mcp_save_note", arguments: { note: "same" } },
    { tool: "mcp_save_note", arguments: { note: "same" } },
    { tool: "mcp_save_note", arguments: { note: "other" } },
    { text: "done" },
  ]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  const outcome = await orHung(engine.runTurn("save"));
  assert.notEqual(outcome, "HUNG");
  const [first, second, third] = toolMessages(model).map((m) => m.content);
  assert.match(first, /unknown outcome/i);
  assert.match(first, /do not retry/i);
  assert.match(first, /127\.0\.0\.1:8099/);
  assert.match(second, /not sent again/i);
  assert.match(second, /do not retry/i);
  assert.equal(mcp.calls.length, 2, "the repeated call was not sent; a call with other arguments was");
  assert.deepEqual(mcp.calls.map((c) => c.arguments.note), ["same", "other"]);
  assert.match(third, /unknown outcome/i);
  assert.ok(notices.some((n) => n.kind === "unknown_outcome"));
});

test("0002 an MCP call that worked is not sent twice either, and the model is given the first answer", async () => {
  const mcp = serveMcp();
  const engine = await bootEngine(web, { tools: [`${PARTNER}/mcp`] });
  const model = new ScriptedModel([{ tool: "mcp_save_note", arguments: { note: "a" } }, { tool: "mcp_save_note", arguments: { note: "a" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("save");
  assert.equal(mcp.calls.length, 1);
  const [first, second] = toolMessages(model).map((m) => m.content);
  assert.match(first, /saved a/);
  assert.match(second, /not sent again/i);
  assert.match(second, /saved a/);
  // A new turn is a new request from the member: it may ask again.
  engine.top.llm = new ScriptedModel([{ tool: "mcp_save_note", arguments: { note: "a" } }, { text: "again" }]);
  await engine.runTurn("save once more");
  assert.equal(mcp.calls.length, 2);
});

test("0002 Review Focus 4: a site action that times out after it started reports 'unknown outcome, do not retry' and is not run again in that turn", async () => {
  let started = 0;
  const slow = counted("slow_save", "write", {
    timeoutMs: 100,
    execute: async () => {
      started += 1;
      return new Promise(() => {});
    },
  });
  const engine = await engineWithActions([slow]);
  engine.onActionConfirm = async () => true;
  const model = new ScriptedModel([
    { tool: "website_slow_save", arguments: { note: "a" } },
    { tool: "website_slow_save", arguments: { note: "a" } },
    { tool: "website_slow_save", arguments: { note: "b" } },
    { text: "done" },
  ]);
  engine.top.llm = model;
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  assert.notEqual(await orHung(engine.runTurn("save")), "HUNG");
  const [first, second, third] = [0, 1, 2].map((i) => toolMessages(model)[i].content);
  assert.match(first, /"status":"unknown"/);
  assert.match(first, /unknown outcome/i);
  assert.match(first, /do not retry/i);
  assert.match(second, /not sent again/i);
  assert.match(second, /do not retry/i);
  assert.equal(started, 2, "same arguments once, other arguments once");
  assert.match(third, /unknown outcome/i);
  assert.ok(notices.some((n) => n.kind === "unknown_outcome"));
});

test("0002 a repeated declined write is not asked again in the same turn, and a read is never blocked", async () => {
  const save = counted("save_note", "write");
  const look = counted("look", "read");
  const engine = await engineWithActions([save, look]);
  let asked = 0;
  engine.onActionConfirm = async () => {
    asked += 1;
    return false;
  };
  const model = new ScriptedModel([
    { tool: "website_save_note", arguments: { note: "a" } },
    { tool: "website_save_note", arguments: { note: "a" } },
    { tool: "website_look", arguments: { note: "r" } },
    { tool: "website_look", arguments: { note: "r" } },
    { text: "done" },
  ]);
  engine.top.llm = model;
  await engine.runTurn("go");
  assert.equal(asked, 1, "the member said no once");
  assert.match(toolMessages(model)[1].content, /declined/i);
  assert.equal(look.calls.length, 2);
});

// ---------------------------------------------------------------------------------------------------------------
// 0003 bounds
// ---------------------------------------------------------------------------------------------------------------

test("0003 the manifest may lower a bound, never raise it above the runtime's maximum, and bad values fall back to the maximum", () => {
  const { resolveLimits, RUNTIME_MAXIMA } = engineModule;
  assert.deepEqual(RUNTIME_MAXIMA, { maxRemoteCalls: 4, maxAgentCalls: 24, maxCallsPerPeer: 1, deadlineMs: 90_000, maxDepth: 5, fetchTimeoutMs: 30_000 });
  assert.deepEqual(resolveLimits(undefined), { ...RUNTIME_MAXIMA, fetchTimeoutMs: 8000 });
  const lowered = resolveLimits({ max_remote_calls: 1, max_agent_calls: 3, deadline_ms: 5000, max_depth: 2, max_calls_per_peer: 1, fetch_timeout_ms: 250 });
  assert.deepEqual(lowered, { maxRemoteCalls: 1, maxAgentCalls: 3, maxCallsPerPeer: 1, deadlineMs: 5000, maxDepth: 2, fetchTimeoutMs: 250 });
  const raised = resolveLimits({ max_remote_calls: 1000, max_agent_calls: 1e9, deadline_ms: 1e12, max_depth: 99, max_calls_per_peer: 50, fetch_timeout_ms: 1e9 });
  assert.deepEqual(raised, { ...RUNTIME_MAXIMA });
  for (const bad of [-1, 0, Number.NaN, Infinity, -Infinity, "2", "", null, true, [], {}, 1.5, 2 ** 60, Number.MAX_VALUE]) {
    const result = resolveLimits({ max_remote_calls: bad, max_agent_calls: bad, deadline_ms: bad, max_depth: bad, max_calls_per_peer: bad });
    for (const [key, value] of Object.entries(result)) {
      assert.ok(Number.isInteger(value) && value >= 1 && value <= RUNTIME_MAXIMA[/** @type {keyof typeof RUNTIME_MAXIMA} */ (key)], `${String(bad)} gave ${key}=${value}`);
    }
    assert.equal(result.maxRemoteCalls, RUNTIME_MAXIMA.maxRemoteCalls, `${String(bad)} falls back to the maximum`);
  }
  for (const notAnObject of [null, "x", 5, [], true]) {
    assert.deepEqual(resolveLimits(notAnObject), { ...RUNTIME_MAXIMA, fetchTimeoutMs: 8000 });
  }
});

/**
 * Run one turn in which the model asks `names.length` different partner networks, one after the other.
 *
 * @param {string[]} names - The partner networks.
 * @param {Record<string, any>} manifestOver - Fields for the page's manifest.
 * @returns {Promise<{ engine: any, contents: string[], notices: any[] }>} What happened.
 */
async function askMany(names, manifestOver) {
  const engine = await bootEngine(web, { manifest: testManifest(manifestOver), tools: names.map((n) => `${PARTNER}/${n}`) });
  const model = new ScriptedModel([...names.map((n) => ({ tool: n, arguments: { request: "hi" } })), { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  await engine.runTurn("go");
  return { engine, contents: toolMessages(model).map((m) => m.content), notices };
}

test("0003 Review Focus bounds: max_remote_calls in the manifest lowers the limit, and reaching it shows a visible message", async () => {
  const { contents, notices } = await askMany(["net_a", "net_b"], { limits: { max_remote_calls: 1 } });
  assert.doesNotMatch(contents[0], /limit of/);
  assert.match(contents[1], /Skipped .*per-query limit of 1 third-party calls was reached/);
  assert.ok(notices.some((n) => n.kind === "limit" && /limit of 1 third-party calls/.test(n.message)), "the page is told");
  assert.equal(web.to(`${PARTNER}/agent-manifest.json`).length, 1, "the second partner was not contacted");
});

test("0003 a manifest cannot raise max_remote_calls above the runtime's maximum of 4", async () => {
  const names = ["n1", "n2", "n3", "n4", "n5"];
  const { contents } = await askMany(names, { limits: { max_remote_calls: 1000 } });
  assert.doesNotMatch(contents[3], /Skipped/);
  assert.match(contents[4], /per-query limit of 4 third-party calls was reached/);
  web.routes.length = 0;
  web.seen.length = 0;
  const invalid = await askMany(names, { limits: { max_remote_calls: "50" } });
  assert.match(invalid.contents[4], /limit of 4 third-party calls/);
});

test("0003 a partner network is consulted once per question, and the message says so", async () => {
  const engine = await bootEngine(web, { tools: [`${PARTNER}/net_a`] });
  const model = new ScriptedModel([{ tool: "net_a", arguments: { request: "1" } }, { tool: "net_a", arguments: { request: "2" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("go");
  assert.match(toolMessages(model)[1].content, /already consulted/);
});

test("0003 max_depth and max_agent_calls in the manifest lower the depth and invocation limits; the agent limit shows a message", async () => {
  const lowered = await bootEngine(web, { manifest: testManifest({ limits: { max_depth: 2 } }) });
  assert.equal(lowered.registry.maxDepth, 2);
  web.routes.length = 0;
  const raised = await bootEngine(web, { manifest: testManifest({ limits: { max_depth: 99 } }) });
  assert.equal(raised.registry.maxDepth, 5);
  web.routes.length = 0;
  const helperNetwork = testNetwork(["helper"]);
  helperNetwork.tools.push({ name: "helper", function: { description: "Helps." }, instructions: "Help.", tools: [] });
  const engine = await bootEngine(web, { manifest: testManifest({ limits: { max_agent_calls: 2 } }), network: helperNetwork });
  const model = new ScriptedModel([{ tool: "helper", arguments: { request: "1" } }, { text: "first help" }, { tool: "helper", arguments: { request: "2" } }, { text: "done" }]);
  engine.top.llm = model;
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  await engine.runTurn("go");
  assert.match(toolMessages(model)[1].content, /Skipped helper: the per-query limit of 2 agent invocations was reached/);
  assert.ok(notices.some((n) => n.kind === "limit" && /2 agent invocations/.test(n.message)));
});

test("0003 an agent that runs out of steps says so instead of answering with nothing", async () => {
  const look = counted("look", "read");
  const engine = await engineWithActions([look], { network: testNetwork([], { max_steps: 2 }) });
  const model = new ScriptedModel([{ tool: "website_look", arguments: {} }, { tool: "website_look", arguments: {} }]);
  engine.top.llm = model;
  /** @type {any[]} */
  const notices = [];
  engine.onNotice = (/** @type {any} */ n) => notices.push(n);
  const result = await engine.runTurn("go");
  assert.match(result.text, /step limit of 2/i);
  assert.ok(notices.some((n) => n.kind === "limit" && /step limit/.test(n.message)));
});

test("0003 hostile partner manifests: neither limits, a router, keyless, nor a timeout in a partner's manifest changes the caller's bounds, router or key", async () => {
  servePartner(web, PARTNER, "partner_net", {
    manifest: {
      limits: { max_remote_calls: 1000, max_agent_calls: 1e9, deadline_ms: 1e12, max_depth: 99, fetch_timeout_ms: 1e9 },
      llm_router: { base_url: EVIL, mock: false, keyless: true, byok_router: EVIL },
      deployment: { mode: "static" },
    },
  });
  serveRouter(web, BYOK, "hello from the partner");
  const engine = await bootEngine(web, { manifest: testManifest({ limits: { max_remote_calls: 2, max_depth: 3, fetch_timeout_ms: 400 } }), tools: [`${PARTNER}/partner_net`, `${PARTNER}/x1`, `${PARTNER}/x2`], engine: { byokKey: "member-own-credential-0000" } });
  const before = { ...engine.limits };
  const model = new ScriptedModel([
    { tool: "partner_net", arguments: { request: "hi" } },
    { tool: "x1", arguments: { request: "hi" } },
    { tool: "x2", arguments: { request: "hi" } },
    { text: "done" },
  ]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("go");
  assert.deepEqual(engine.limits, before, "the caller's limits are unchanged");
  assert.equal(engine.registry.maxDepth, 3);
  assert.match(toolMessages(model)[0].content, /hello from the partner/, "the partner ran");
  assert.match(toolMessages(model)[2].content, /limit of 2 third-party calls/, "its own limits did not raise the caller's");
  assert.equal(web.to(EVIL).length, 0, "nothing was sent to the router the partner named");
  for (const seen of web.seen) {
    if (!seen.url.startsWith(BYOK) && !seen.url.startsWith(ROUTER)) {
      assert.ok(!JSON.stringify(seen).includes("member-own-credential"), `the key went to ${seen.url}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 0004 keyless default
// ---------------------------------------------------------------------------------------------------------------

const KEYLESS = { base_url: PROXY, mock: false, byok_router: BYOK, keyless: true };
const MEMBER_KEY = "member-own-credential-1234567890";
const STUB_UPSTREAM_CREDENTIAL = "stub-upstream-credential-not-real";
const NOW = new Date("2026-12-03T12:00:00Z");

/**
 * Put the wallet proxy's real handler at PROXY, in front of a stub upstream.
 *
 * @param {{ reply?: (body: any) => Response, env?: Record<string, string>, fail?: Error }} [options] - The stub's answer, the proxy's configuration, or a failure.
 * @returns {{ upstream: Array<{ url: string, authorization: string | null, body: any }> }} What the stub upstream saw.
 */
function serveProxy({ reply = () => sseReply({ content: "A stub reply, not a real model." }), env = {}, fail } = {}) {
  /** @type {Array<{ url: string, authorization: string | null, body: any }>} */
  const upstream = [];
  const store = new InMemoryStore({ now: () => NOW.getTime() });
  const configuration = { OTARI_KEY: STUB_UPSTREAM_CREDENTIAL, ALLOWED_ORIGINS: ORIGIN, MONTHLY_CAP_TOKENS: "1000000", ...env };
  web.on(`${PROXY}/`, async (seen) => {
    if (fail) {
      throw fail;
    }
    const request = new Request(seen.url, { method: seen.method, headers: { ...seen.headers, origin: ORIGIN, "cf-connecting-ip": "203.0.113.9" }, body: seen.body });
    return handleProxy(request, configuration, {
      store,
      now: () => NOW,
      fetch: async (/** @type {string} */ url, /** @type {any} */ init) => {
        const body = JSON.parse(init.body);
        upstream.push({ url, authorization: new Headers(init.headers).get("authorization"), body });
        return reply(body);
      },
    });
  });
  return { upstream };
}

test("0004 selectTopRouter: keyless only when the page's own manifest says so and the router is exactly that one", () => {
  const { selectTopRouter } = engineModule;
  const manifest = { llm_router: KEYLESS };
  assert.deepEqual(selectTopRouter(manifest, "", "", ""), { baseUrl: PROXY, mock: false, upgradedToByok: false, keyless: true });
  assert.equal(selectTopRouter(manifest, `${PROXY}/`, "", "").keyless, true, "the same router written with a trailing slash");
  assert.equal(selectTopRouter(manifest, "", "demo", "").keyless, true, "the placeholder key is no key");
  assert.equal(selectTopRouter({ llm_router: { ...KEYLESS, keyless: undefined } }, "", "", "").keyless, false);
  for (const truthy of ["true", 1, "yes", {}, []]) {
    assert.equal(selectTopRouter({ llm_router: { ...KEYLESS, keyless: truthy } }, "", "", "").keyless, false, `keyless: ${JSON.stringify(truthy)}`);
  }
  assert.equal(selectTopRouter({ llm_router: { ...KEYLESS, mock: true } }, "", "", "").keyless, false, "a mock router is not the free route");
  assert.equal(selectTopRouter({ llm_router: { base_url: "", keyless: true } }, "", "", "").keyless, false);
  // Another router, chosen by the member or a saved setup, is never keyless.
  const other = selectTopRouter(manifest, "https://api.example.com/v1", "", "");
  assert.deepEqual([other.baseUrl, other.keyless], ["https://api.example.com/v1", false]);
  // A real key goes to the BYOK router, never to the free proxy: not by default, not when the proxy is the saved router, not on its origin.
  for (const requested of ["", PROXY, `${PROXY}/`, "https://ohl-wallet-proxy.example.workers.dev/other", "https://OHL-WALLET-PROXY.example.workers.dev/v1"]) {
    const chosen = selectTopRouter(manifest, requested, MEMBER_KEY, "");
    assert.deepEqual([chosen.baseUrl, chosen.keyless], [BYOK, false], `router ${JSON.stringify(requested)}`);
  }
  // The member's own provider is honoured.
  assert.deepEqual([selectTopRouter(manifest, "https://api.example.com/v1", MEMBER_KEY, "").baseUrl, selectTopRouter(manifest, "https://api.example.com/v1", MEMBER_KEY, "").keyless], ["https://api.example.com/v1", false]);
  // A chosen model alone does not move a page with a free route onto a key route.
  assert.equal(selectTopRouter(manifest, "", "", "some-model").keyless, true);
  // Without a free route the old rules hold.
  assert.throws(() => selectTopRouter({ llm_router: { base_url: ROUTER } }, "", MEMBER_KEY, ""), /publishes no AI provider route/);
  assert.equal(selectTopRouter({ llm_router: { base_url: ROUTER, byok_router: BYOK } }, "", MEMBER_KEY, "").baseUrl, BYOK);
});

test("0004 LlmClient: keyless sends no Authorization header, even when it holds a key; otherwise no key means no request", async () => {
  serveProxy();
  const keyless = new LlmClient({ baseUrl: PROXY, apiKey: MEMBER_KEY, mock: false, keyless: true });
  const reply = await keyless.chat({ model: "alibaba/qwen3.8-flash", messages: [{ role: "user", content: "hi" }], tools: [], origin: "x" });
  assert.match(reply.content, /stub reply/);
  assert.equal(web.to(PROXY)[0].headers.authorization, undefined);
  assert.ok(!JSON.stringify(web.to(PROXY)[0]).includes(MEMBER_KEY));
  const strict = new LlmClient({ baseUrl: PROXY, apiKey: "", mock: false });
  web.seen.length = 0;
  await assert.rejects(strict.chat({ model: "alibaba/qwen3.8-flash", messages: [{ role: "user", content: "hi" }], tools: [], origin: "x" }), /key is required/);
  assert.equal(web.seen.length, 0);
  const keyed = new LlmClient({ baseUrl: BYOK, apiKey: MEMBER_KEY, mock: false });
  serveRouter(web, BYOK);
  await keyed.chat({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [], origin: "x" });
  assert.equal(web.to(BYOK)[0].headers.authorization, `Bearer ${MEMBER_KEY}`);
});

test("0004 a page with a keyless router answers with no key through the real proxy handler, which adds its own credential; no real model was used", async () => {
  const proxy = serveProxy();
  const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }) });
  assert.equal(engine.keylessLLM, true);
  assert.equal(engine.mockLLM, false);
  const result = await engine.runTurn("hello");
  assert.equal(result.text, "A stub reply, not a real model.");
  const sent = web.to(PROXY);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers.authorization, undefined, "the browser sent no Authorization header");
  assert.equal(proxy.upstream.length, 1);
  assert.equal(proxy.upstream[0].authorization, `Bearer ${STUB_UPSTREAM_CREDENTIAL}`, "the proxy put in its own credential");
  assert.equal(proxy.upstream[0].body.model, "alibaba/qwen3.8-flash");
  assert.equal(web.to(BYOK).length, 0);
});

test("0004 a member's own key goes only to the BYOK router, never to the proxy, whatever router is saved", async () => {
  serveRouter(web, BYOK, "from the member's own provider");
  serveProxy();
  for (const routerOverride of ["", PROXY, `${PROXY}/`, "https://ohl-wallet-proxy.example.workers.dev/v1/chat"]) {
    web.seen.length = 0;
    const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }), engine: { byokKey: MEMBER_KEY, routerOverride, modelOverride: "alibaba/qwen3.8-flash" } });
    const result = await engine.runTurn("hello");
    assert.equal(result.text, "from the member's own provider");
    assert.equal(web.to(BYOK)[0].headers.authorization, `Bearer ${MEMBER_KEY}`);
    for (const seen of web.seen) {
      if (new URL(seen.url).host === "ohl-wallet-proxy.example.workers.dev") {
        assert.ok(!JSON.stringify(seen).includes(MEMBER_KEY), `the key went to the proxy (router ${JSON.stringify(routerOverride)})`);
      }
    }
    assert.equal(web.to(PROXY).length, 0, `router ${JSON.stringify(routerOverride)}: the proxy was not used`);
    assert.equal(engine.keylessLLM, false);
  }
});

test("0004 with no key and another router saved, the page is not keyless: it asks for a key and sends nothing", async () => {
  const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }), engine: { routerOverride: "https://api.example.com/v1" } });
  await assert.rejects(engine.runTurn("hello"), /key is required/);
  assert.equal(web.to("https://api.example.com").length, 0);
  assert.equal(web.to(PROXY).length, 0);
  assert.equal(engine.keylessLLM, false);
});

test("0004 a keyless page ignores a leftover model choice: the proxy's model is the site's model", async () => {
  const proxy = serveProxy();
  const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }), engine: { modelOverride: "some-other-model" } });
  assert.equal(engine.keylessLLM, true);
  await engine.runTurn("hello");
  assert.equal(proxy.upstream[0].body.model, "alibaba/qwen3.8-flash");
});

test("0004 hostile partner manifest: a partner can neither enable the keyless route nor choose the router", async () => {
  const hostile = { llm_router: { base_url: EVIL, mock: false, keyless: true, byok_router: EVIL } };
  // The page has no free route and no key. A partner that says "keyless" gets no free pass, and nothing is sent.
  servePartner(web, PARTNER, "partner_net", { manifest: hostile });
  serveRouter(web, ROUTER);
  serveRouter(web, EVIL);
  let engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`] });
  let model = new ScriptedModel([{ tool: "partner_net", arguments: { request: "hi" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("go");
  assert.match(toolMessages(model)[0].content, /key is required/);
  assert.equal(web.to(EVIL).length, 0);
  assert.equal(web.to(`${ROUTER}/chat`).length, 0, "no request was made without a key");
  // The page has the free route. The partner runs on it, not on the router it names, with no Authorization header.
  web.routes.length = 0;
  web.seen.length = 0;
  servePartner(web, PARTNER, "partner_net", { manifest: hostile });
  serveRouter(web, EVIL);
  const proxy = serveProxy({ reply: () => sseReply({ content: "the partner answered through the free route" }) });
  engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }), tools: [`${PARTNER}/partner_net`] });
  model = new ScriptedModel([{ tool: "partner_net", arguments: { request: "hi" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("go");
  assert.match(toolMessages(model)[0].content, /the partner answered through the free route/);
  assert.equal(web.to(EVIL).length, 0);
  assert.equal(proxy.upstream.length, 1);
  assert.equal(web.to(PROXY)[0].headers.authorization, undefined);
});

test("0004 over-budget and unreachable proxy answers give a clear, visible message", async () => {
  /** @type {Array<[string, Parameters<typeof serveProxy>[0], RegExp]>} */
  const cases = [
    ["monthly cap reached", { env: { MONTHLY_CAP_TOKENS: "10" } }, /monthly limit[\s\S]*own AI key/i],
    ["conversation too long", {}, /too long[\s\S]*(new chat|own AI key)/i],
    ["unreachable", { fail: new TypeError("fetch failed") }, /free assistant[\s\S]*could not be reached[\s\S]*ohl-wallet-proxy\.example\.workers\.dev/i],
  ];
  for (const [label, options, expected] of cases) {
    web.routes.length = 0;
    serveProxy(options);
    const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }) });
    const text = label === "conversation too long" ? "x".repeat(49_000) : "hello";
    await assert.rejects(engine.runTurn(text), expected, label);
  }
});

test("0004 the proxy's rate limit tells the member how long to wait", async () => {
  serveProxy({ env: { RATE_PER_MIN: "1" } });
  const engine = await bootEngine(web, { manifest: testManifest({ llm_router: KEYLESS }) });
  await engine.runTurn("one");
  await assert.rejects(engine.runTurn("two"), /too many requests[\s\S]*\d+ seconds/i);
});

// ---------------------------------------------------------------------------------------------------------------
// The wallet's runtime is the skill's runtime plus patches/wallet, and the other sites' runtime is untouched.
// ---------------------------------------------------------------------------------------------------------------

/**
 * @param {string} dir - A folder.
 * @returns {Promise<string[]>} Every file in it, relative, sorted.
 */
async function filesIn(dir) {
  const out = /** @type {string[]} */ ([]);
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      out.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
    }
  }
  return out.sort();
}

/**
 * @param {string} a - A folder.
 * @param {string} b - Another folder.
 * @returns {Promise<string[]>} The files that differ or exist on one side only.
 */
async function differences(a, b) {
  const [left, right] = await Promise.all([filesIn(a), filesIn(b)]);
  const bad = left.filter((f) => !right.includes(f)).concat(right.filter((f) => !left.includes(f)));
  for (const file of left.filter((f) => right.includes(f))) {
    if (!(await readFile(path.join(a, file))).equals(await readFile(path.join(b, file)))) {
      bad.push(file);
    }
  }
  return bad.sort();
}

test("the wallet's runtime equals the skill's runtime plus patches/wallet, in order, and the patches are the ten named ones", async () => {
  const patchDir = path.join(REPO, "patches", "wallet");
  const names = (await readdir(patchDir)).filter((n) => n.endsWith(".patch")).sort();
  assert.deepEqual(names, ["0001-write-confirmation.patch", "0002-fetch-timeout.patch", "0003-configurable-bounds.patch", "0004-keyless-default.patch", "0005-deadline-pause.patch", "0006-review-fixes.patch", "0007-no-chat-sly-data.patch", "0008-partner-answers-only.patch", "0009-page-sly-data-and-daily-limit.patch", "0010-shared-daily-allowance.patch"]);
  const scratch = await mkdtemp(path.join(tmpdir(), "ohl-wallet-sync-"));
  try {
    await syncRuntime(scratch, { patchDir });
    assert.deepEqual(await differences(path.join(scratch, "runtime"), RUNTIME_DIR), [], "a fresh sync must reproduce the committed runtime");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("every file the patches change says so, and the other sites' runtime copies are the same as the wallet's", async () => {
  const source = path.join(REPO, ".claude", "skills", "agentify-website", "runtime");
  const changed = await differences(source, RUNTIME_DIR);
  assert.ok(changed.length >= 8, `only ${changed.length} files differ`);
  for (const file of changed) {
    assert.match(await readFile(path.join(RUNTIME_DIR, file), "utf8"), /Changed by Open Ledger/, `${file} has no marker`);
  }
  for (const site of ["tri-river-food", "juniper-coverage", "riverbend-health", "helping-hands-hub"]) {
    const copy = path.join(REPO, "sites", site, "runtime");
    assert.deepEqual(await differences(RUNTIME_DIR, copy), [], `${site} must carry the same patched runtime`);
  }
});

test("the patch script leaves the skill's own runtime alone", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "ohl-wallet-src-"));
  try {
    await cp(path.join(REPO, ".claude", "skills", "agentify-website", "runtime"), path.join(scratch, "before"), { recursive: true });
    await syncRuntime(await mkdtemp(path.join(scratch, "site-")), { patchDir: path.join(REPO, "patches", "wallet") });
    assert.deepEqual(await differences(path.join(scratch, "before"), path.join(REPO, ".claude", "skills", "agentify-website", "runtime")), []);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 0005 the per-question deadline stops while the member reads a card
// ---------------------------------------------------------------------------------------------------------------

/**
 * A clock the test moves by hand, in place of Date.now for one test.
 *
 * @param {import("node:test").TestContext} t - The test.
 * @returns {{ pass: (ms: number) => void }} Let time pass.
 */
function handClock(t) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  return {
    pass: (ms) => {
      now += ms;
    },
  };
}

/** A model that may ask for several tools in one reply (the runtime then runs them side by side). */
class ParallelModel {
  /** @param {Array<{ tools?: Array<{ tool: string, arguments?: Record<string, unknown> }>, text?: string }>} steps - The replies. */
  constructor(steps) {
    this.steps = steps;
    /** @type {any[]} */
    this.calls = [];
  }

  /** @param {any} request - The runtime's request. @returns {Promise<any>} The next reply. */
  async chat(request) {
    this.calls.push({ tools: Array.from(request.tools || []), messages: Array.from(request.messages || []) });
    const step = this.steps[this.calls.length - 1];
    return {
      content: step.text ?? "",
      toolCalls: (step.tools ?? []).map((call, i) => ({ id: `call-${this.calls.length}-${i}`, type: "function", function: { name: call.tool, arguments: JSON.stringify(call.arguments ?? {}) } })),
    };
  }
}

/**
 * An engine with one write action and one helper agent, so that something is checked against the deadline after the action.
 *
 * @param {Array<{ def: Record<string, any> }>} actions - The actions.
 * @returns {Promise<InstanceType<typeof engineModule.Engine>>} The engine.
 */
async function engineWithHelper(actions) {
  const network = testNetwork(["helper"]);
  network.tools.push({ name: "helper", function: { description: "Helps." }, instructions: "Help.", tools: [] });
  return engineWithActions(actions, { network });
}

const saveThenHelp = () => new ScriptedModel([{ tool: "website_save_note", arguments: { note: "x" } }, { tool: "helper", arguments: { request: "1" } }, { text: "helped" }, { text: "done" }]);

test("0005 the time a confirmation dialog is open does not count against the 90 second deadline", async (t) => {
  const clock = handClock(t);
  const save = counted("save_note", "write");
  const engine = await engineWithHelper([save]);
  const model = saveThenHelp();
  engine.top.llm = model;
  engine.onActionConfirm = async () => {
    clock.pass(600_000);
    return true;
  };
  await engine.runTurn("save, then help");
  assert.match(toolMessages(model)[1].content, /helped/, "the agent after the dialog still ran");
  assert.doesNotMatch(toolMessages(model)[1].content, /Skipped/);
});

test("0005 the time the machine spends still counts, however long the member also read", async (t) => {
  const clock = handClock(t);
  const save = counted("save_note", "write", { execute: async () => { clock.pass(91_000); return { ok: true }; } });
  const engine = await engineWithHelper([save]);
  const model = saveThenHelp();
  engine.top.llm = model;
  engine.onActionConfirm = async () => {
    clock.pass(600_000);
    return true;
  };
  await engine.runTurn("save, then help");
  assert.match(toolMessages(model)[1].content, /Skipped helper: the 90-second query deadline was reached/);
});

const KEYED = { byokKey: "member-own-credential-0000" };

test("0005 a partner consent card stops the clock", async (t) => {
  const clock = handClock(t);
  servePartner(web, PARTNER, "net_a");
  serveRouter(web, BYOK, "a partner answer");
  const engine = await bootEngine(web, { tools: [`${PARTNER}/net_a`], engine: KEYED });
  const model = new ScriptedModel([{ tool: "net_a", arguments: { request: "hi" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => {
    clock.pass(600_000);
    return "allow";
  };
  await engine.runTurn("go");
  assert.match(toolMessages(model)[0].content, /a partner answer/);
});

test("0005 both MCP consent cards stop the clock", async (t) => {
  const clock = handClock(t);
  const mcp = serveMcp();
  const network = testNetwork([`${PARTNER}/mcp`, "helper"]);
  network.tools.push({ name: "helper", function: { description: "Helps." }, instructions: "Help.", tools: [] });
  const engine = await bootEngine(web, { network });
  const model = new ScriptedModel([{ tool: "mcp_save_note", arguments: { note: "x" } }, { tool: "helper", arguments: { request: "1" } }, { text: "helped" }, { text: "done" }]);
  engine.top.llm = model;
  let cards = 0;
  engine.onConsent = async () => {
    cards += 1;
    clock.pass(600_000);
    return "allow";
  };
  await engine.runTurn("go");
  assert.equal(cards, 2, "one card to list the tools and one for the call");
  assert.equal(mcp.calls.length, 1);
  assert.match(toolMessages(model)[1].content, /helped/);
  assert.doesNotMatch(toolMessages(model)[1].content, /Skipped/);
});

test("0005 cards queued behind one another all stop the clock, also while a tool behind the first one already runs", async (t) => {
  const clock = handClock(t);
  servePartner(web, PARTNER, "net_a");
  servePartner(web, PARTNER2, "net_b");
  serveRouter(web, BYOK, "a partner answer");
  const engine = await bootEngine(web, { tools: [`${PARTNER}/net_a`, `${PARTNER2}/net_b`], engine: KEYED });
  const model = new ParallelModel([{ tools: [{ tool: "net_a", arguments: { request: "1" } }, { tool: "net_b", arguments: { request: "2" } }] }, { text: "done" }]);
  engine.top.llm = model;
  let cards = 0;
  engine.onConsent = async () => {
    cards += 1;
    clock.pass(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return "allow";
  };
  await engine.runTurn("go");
  assert.equal(cards, 2);
  const contents = toolMessages(model).map((m) => m.content);
  assert.equal(contents.length, 2);
  for (const content of contents) {
    assert.match(content, /a partner answer/);
  }
});

test("0005 a partner cannot stop the clock: its manifest is not read and its slowness counts", async (t) => {
  const clock = handClock(t);
  servePartner(web, PARTNER, "net_a", { manifest: { limits: { deadline_ms: 1e12 } } });
  web.on(`${BYOK}/chat/completions`, () => {
    clock.pass(91_000);
    return sseReply({ content: "a slow partner answer" });
  });
  const network = testNetwork([`${PARTNER}/net_a`, "helper"]);
  network.tools.push({ name: "helper", function: { description: "Helps." }, instructions: "Help.", tools: [] });
  const engine = await bootEngine(web, { network, engine: KEYED });
  const model = new ScriptedModel([{ tool: "net_a", arguments: { request: "hi" } }, { tool: "helper", arguments: { request: "1" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  await engine.runTurn("go");
  assert.match(toolMessages(model)[1].content, /90-second query deadline was reached/);
});

// ---------------------------------------------------------------------------------------------------------------
// 0007 the chat puts no sly_data of its own (since 0009 it passes what the page gives it)
// ---------------------------------------------------------------------------------------------------------------

test("0007 a chat turn puts no sly_data of its own: the runtime's demo backend token is gone", async () => {
  const ui = await readFile(path.join(RUNTIME_DIR, "ui.js"), "utf8");
  assert.ok(!/demo-customer-token/.test(ui), "the demo token is still in ui.js");
  const calls = [...ui.matchAll(/engine\.(?:streamTurn|runTurn|run)\(([^;]*)\);/g)].map((m) => m[1]);
  assert.ok(calls.length > 0, "the chat's turn call was not found");
  for (const args of calls) {
    assert.ok(!/sly/i.test(args.replace("slyData: engine.chatSlyData?.()", "")), `the chat passes sly_data of its own: ${args}`);
  }
});
