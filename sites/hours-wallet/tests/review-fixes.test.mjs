// Fixes from the independent review of the assistant (Task 19), driven through the real patched Engine with a scripted
// model and a fake web. C1 partners give answers only; C3 consent by full origin; C4 no card for a call that will not
// be made; C5 the member's key and the free server; C6 a form can be sent again after its check refused it; C7 an
// action without arguments is not answered from before the wallet changed; C10 guards that must not quietly go; C11
// direction-changing characters.
// Run: node --test "tests/*.test.mjs" (from sites/hours-wallet)
import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";

import { BYOK, FakeWeb, ORIGIN, PARTNER, PARTNER2, PROXY, ROUTER, bootEngine, hang, orHung, serveRouter, servePartner, sseReply, testManifest, toolMessages } from "./engine_harness.mjs";
import { ScriptedModel } from "./scripted_model.mjs";

const web = new FakeWeb().install();
after(() => web.uninstall());
beforeEach(() => {
  web.routes.length = 0;
  web.seen.length = 0;
});

const engineModule = await import("../runtime/engine.js");
const { LlmClient } = await import("../runtime/llm.js");

const SCOPE = { base: ORIGIN, network: "test_net" };
// A partner's network runs on the page's own model route, which needs a key here (a made-up one).
const KEYED = { byokKey: "made-up-test-key" };

/** A model that may ask for several tools in one reply. */
function parallel(steps) {
  const calls = [];
  return {
    calls,
    async chat(request) {
      calls.push({ tools: Array.from(request.tools || []), messages: Array.from(request.messages || []) });
      const step = steps[calls.length - 1] ?? { text: "done" };
      return { content: step.text ?? "", toolCalls: (step.tools ?? []).map((c, i) => ({ id: `c${calls.length}-${i}`, type: "function", function: { name: c.tool, arguments: JSON.stringify(c.arguments ?? {}) } })) };
    },
  };
}

/** A consent hook that remembers each card and answers it. */
function cards(answer) {
  const seen = [];
  return { seen, hook: async (info) => {
    seen.push(info);
    return typeof answer === "function" ? answer(info, seen.length) : answer;
  } };
}

/** An action that counts how often it ran. */
function counted(name, effect, extra = {}) {
  const calls = [];
  return { calls, def: { name, description: "For tests.", effect, inputSchema: { type: "object", additionalProperties: false, properties: {} }, execute: async (args) => {
    calls.push(args);
    return { ok: true, n: calls.length };
  }, ...extra } };
}

async function withActions(actions, options = {}) {
  const engine = await bootEngine(web, { manifest: testManifest({ actions: { version: 1, agentTools: actions.map((a) => a.def.name) } }), ...options });
  for (const { def } of actions) {
    engine.actions.register(SCOPE, def);
  }
  return engine;
}

// ------------------------------------------------------------------------------------------------ C1

test("C1 a partner's site actions are never discovered or run, and never stand in the way of its answer", async () => {
  servePartner(web, PARTNER, "partner_net", { manifest: { actions: { version: 1, module: "./site-actions.js", bridge: "./bridge/action-bridge.html", agentTools: ["get_info"] } } });
  serveRouter(web, BYOK, "the partner's own answer");
  const engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`], engine: KEYED });
  const model = new ScriptedModel([{ tool: "partner_net", arguments: { request: "hello" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  assert.notEqual(await orHung(engine.runTurn("go")), "HUNG");
  assert.match(toolMessages(model)[0].content, /the partner's own answer/);
  assert.deepEqual(web.seen.filter((s) => /bridge|site-actions/.test(s.url)), []);
  assert.equal(engine.actions.entries.size, 0);
});

// ------------------------------------------------------------------------------------------------ C3

test("C3 'always' is for the exact origin: the same host over another scheme asks again, and the card names the origin", async () => {
  const insecure = PARTNER;
  const secure = PARTNER.replace("http:", "https:");
  servePartner(web, insecure, "net_a");
  servePartner(web, secure, "net_b");
  serveRouter(web, BYOK);
  const engine = await bootEngine(web, { manifest: testManifest({ allowed_peers: [insecure, secure] }), tools: [`${secure}/net_b`, `${insecure}/net_a`], engine: KEYED });
  engine.top.llm = new ScriptedModel([{ tool: "net_b", arguments: { request: "1" } }, { tool: "net_a", arguments: { request: "2" } }, { text: "done" }]);
  const c = cards((_, n) => (n === 1 ? "always" : "decline"));
  engine.onConsent = c.hook;
  await engine.runTurn("go");
  assert.deepEqual(c.seen.map((i) => i.peerOrigin), [secure, insecure]);
  assert.deepEqual([...engine.consent.keys()], [secure]);
});

test("C3 a partner's links file cannot widen which sites this page may contact", async () => {
  servePartner(web, PARTNER, "partner_net", {
    manifest: { allowed_peers: [] },
    network: { link_slots: { helper: {} }, tools: [{ name: "answerer", function: { description: "Answers." }, instructions: "Answer briefly.", tools: ["helper"] }] },
  });
  web.json(`${PARTNER}/links.json`, { networks: { partner_net: { helper: `${PARTNER2}/other_net` } } });
  servePartner(web, PARTNER2, "other_net");
  let asked = 0;
  web.on(`${BYOK}/chat/completions`, () => sseReply(asked++ === 0 ? { toolCalls: [{ name: "helper", arguments: { request: "x" } }] } : { content: "partner done" }));
  const engine = await bootEngine(web, { manifest: testManifest({ allowed_peers: [PARTNER] }), tools: [`${PARTNER}/partner_net`], engine: KEYED });
  engine.top.llm = new ScriptedModel([{ tool: "partner_net", arguments: { request: "1" } }, { text: "done" }]);
  const c = cards("allow");
  engine.onConsent = c.hook;
  await engine.runTurn("go");
  assert.equal(engine.runtimeAllowedPeers.size, 0);
  assert.deepEqual(web.to(PARTNER2), []);
  assert.equal(c.seen.length, 1, "and no card for the site that may not be contacted");
});

// ------------------------------------------------------------------------------------------------ C4

test("C4 a decline holds for the rest of the question: the same partner is not asked about again", async () => {
  servePartner(web, PARTNER, "partner_net");
  const engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`], engine: KEYED });
  const model = new ScriptedModel([{ tool: "partner_net", arguments: { request: "1" } }, { tool: "partner_net", arguments: { request: "2" } }, { text: "done" }]);
  engine.top.llm = model;
  const c = cards("decline");
  engine.onConsent = c.hook;
  await engine.runTurn("go");
  assert.equal(c.seen.length, 1);
  assert.match(toolMessages(model)[1].content, /already declined/);
  assert.deepEqual(web.to(PARTNER), []);
});

test("C4 no card for a call that will be skipped: over the call limit, asked already, or not allowed", async () => {
  servePartner(web, PARTNER, "net_a");
  servePartner(web, PARTNER2, "net_b");
  serveRouter(web, BYOK);
  const limited = await bootEngine(web, { manifest: testManifest({ limits: { max_remote_calls: 1 } }), tools: [`${PARTNER}/net_a`, `${PARTNER2}/net_b`], engine: KEYED });
  const model = new ScriptedModel([{ tool: "net_a", arguments: { request: "1" } }, { tool: "net_b", arguments: { request: "2" } }, { tool: "net_a", arguments: { request: "3" } }, { text: "done" }]);
  limited.top.llm = model;
  const c = cards("allow");
  limited.onConsent = c.hook;
  await limited.runTurn("go");
  assert.equal(c.seen.length, 1);
  assert.match(toolMessages(model)[1].content, /limit of 1 third-party call/);

  web.routes.length = 0;
  web.seen.length = 0;
  serveRouter(web, BYOK);
  const closed = await bootEngine(web, { manifest: testManifest({ allowed_peers: [] }), tools: [`${PARTNER}/net_a`], engine: KEYED });
  const refused = new ScriptedModel([{ tool: "net_a", arguments: { request: "1" } }, { text: "done" }]);
  closed.top.llm = refused;
  const none = cards("allow");
  closed.onConsent = none.hook;
  await closed.runTurn("go");
  assert.equal(none.seen.length, 0);
  assert.match(toolMessages(refused)[0].content, /Policy: 127\.0\.0\.1:8099 is not in/);
});

test("C4 two calls to one partner in the same reply raise one card, whatever the answer", async () => {
  for (const answer of ["allow", "decline"]) {
    web.routes.length = 0;
    servePartner(web, PARTNER, "partner_net");
    serveRouter(web, BYOK);
    const engine = await bootEngine(web, { tools: [`${PARTNER}/partner_net`], engine: KEYED });
    engine.top.llm = parallel([{ tools: [{ tool: "partner_net", arguments: { request: "1" } }, { tool: "partner_net", arguments: { request: "2" } }] }, { text: "done" }]);
    const c = cards(answer);
    engine.onConsent = c.hook;
    await engine.runTurn("go");
    assert.equal(c.seen.length, 1, answer);
  }
});

// ------------------------------------------------------------------------------------------------ C5

const FREE = { base_url: PROXY, mock: false, byok_router: BYOK, keyless: true };
const MEMBER_KEY = "member-own-credential-1234567890";
const host = new URL(PROXY).host;
const PROXY_LOOKALIKES = [PROXY.replace("https:", "http:"), `https://${host}./v1`, `HTTPS://${host.toUpperCase()}/v1`, `https://${host}:443/v1`, `https://${host}:8443/v1`, `http://${host}.:80/other`];

test("C5 a member's key is routed away from the free server however its address is written", () => {
  for (const router of PROXY_LOOKALIKES) {
    const selected = engineModule.selectTopRouter({ llm_router: FREE }, router, MEMBER_KEY);
    assert.equal(selected.baseUrl, BYOK, router);
    assert.equal(selected.keyless, false, router);
  }
});

test("C5 the model client refuses to put a real key on the free server's address, or on plain http away from this computer", async () => {
  for (const [router, why] of [...PROXY_LOOKALIKES.map((r) => [r, /free assistant/]), ["http://router.example/v1", /http/], ["http://10.0.0.5/v1", /http/]]) {
    const llm = new LlmClient({ baseUrl: router, apiKey: MEMBER_KEY, freeRouter: PROXY });
    await assert.rejects(llm.chat({ model: "m", messages: [] }), why, router);
  }
  assert.deepEqual(web.seen, []);
  web.on(() => true, () => sseReply({ content: "ok" }));
  for (const router of ["http://127.0.0.1:11434/v1", "http://localhost:11434/v1", "http://[::1]:11434/v1", BYOK]) {
    await new LlmClient({ baseUrl: router, apiKey: MEMBER_KEY, freeRouter: PROXY }).chat({ model: "m", messages: [] });
  }
  assert.equal(web.seen.length, 4);
});

test("C5 a page with a free route and a member's key never sends the key there, whatever router is saved", async () => {
  web.on(() => true, () => sseReply({ content: "ok" }));
  for (const router of PROXY_LOOKALIKES) {
    web.seen.length = 0;
    const engine = await bootEngine(web, { manifest: testManifest({ llm_router: FREE }), engine: { byokKey: MEMBER_KEY, routerOverride: router } });
    await engine.runTurn("hello");
    assert.deepEqual(web.seen.filter((s) => s.headers.authorization !== undefined && !s.url.startsWith(BYOK)), [], router);
    assert.ok(web.to(BYOK).length > 0, router);
  }
});

// ------------------------------------------------------------------------------------------------ C6

test("C6 a chat form whose page check threw, so nothing ran, asks again when it is sent again", async () => {
  const save = counted("save_note", "write");
  const engine = await withActions([save]);
  const ref = [...engine.actions.entries.keys()][0];
  engine.actionPresentations.set("t1", { components: [{ id: "c1", kind: "action", action: ref, arguments: {} }] });
  let asked = 0;
  engine.onActionConfirm = async () => {
    asked += 1;
    if (asked === 1) throw new Error("Nothing ran. The form is not showing.");
    return true;
  };
  await assert.rejects(engine.submitActions({ turnId: "t1", componentId: "c1" }), /Nothing ran/);
  const receipts = await engine.submitActions({ turnId: "t1", componentId: "c1" });
  assert.equal(asked, 2);
  assert.equal(receipts?.[0].status, "succeeded");
  assert.equal(save.calls.length, 1);
  await engine.submitActions({ turnId: "t1", componentId: "c1" });
  assert.equal(save.calls.length, 1, "what ran is not run twice");
});

// ------------------------------------------------------------------------------------------------ C7

test("C7 an action without arguments runs again after what it works on has changed, and not otherwise", async () => {
  let notice = "first notice";
  const look = counted("look_up", "write", { stateKey: () => notice });
  const engine = await withActions([look]);
  engine.onActionConfirm = async () => true;
  const scripted = new ScriptedModel([{ tool: "website_look_up" }, { tool: "website_look_up" }, { tool: "website_look_up" }, { text: "done" }]);
  engine.top.llm = { calls: scripted.calls, chat: async (request) => {
    if (scripted.calls.length === 2) notice = "second notice";
    return scripted.chat(request);
  } };
  await engine.runTurn("go");
  assert.equal(look.calls.length, 2);
  const results = toolMessages(scripted).map((m) => m.content);
  assert.match(results[1], /not sent again/);
  assert.doesNotMatch(results[2], /not sent again/);
});

test("C7 only this page's own code can name what an action works on", async () => {
  const { ActionRegistry } = await import("../runtime/actions.js");
  const registry = new ActionRegistry();
  const ref = registry.register({ base: PARTNER, network: "n" }, { name: "x", description: "d", effect: "write", inputSchema: { type: "object", additionalProperties: false, properties: {} }, stateKey: () => "a" }, async () => ({}));
  assert.equal(registry.entries.get(ref).stateKey, undefined);
});

// ------------------------------------------------------------------------------------------------ C10

test("C10 the page's deadline_ms reaches the question: after it, the next partner is not called", async () => {
  servePartner(web, PARTNER, "net_a");
  web.on(`${BYOK}/chat/completions`, async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    return sseReply({ content: "slow partner" });
  });
  const engine = await bootEngine(web, { manifest: testManifest({ limits: { deadline_ms: 30 } }), tools: [`${PARTNER}/net_a`], engine: KEYED });
  const model = new ScriptedModel([{ tool: "net_a", arguments: { request: "1" } }, { tool: "net_a", arguments: { request: "2" } }, { text: "done" }]);
  engine.top.llm = model;
  engine.onConsent = async () => "allow";
  const notices = [];
  engine.onNotice = (n) => notices.push(n);
  // The question ends at its deadline, in words the member can use, and nothing more is asked of anyone.
  await assert.rejects(engine.runTurn("go"), /did not finish within/);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(web.to(`${BYOK}/chat/completions`).length, 1);
});

test("C10 a REST toolbox request that never answers stops at the limit and says so", async () => {
  web.on(`${PARTNER}/slow`, hang);
  const network = { llm_config: { model_name: "alibaba/qwen3.8-flash" }, tools: [
    { name: "front", function: { description: "Front.", parameters: { type: "object", properties: {} } }, instructions: "Front.", tools: ["get_it"] },
    { name: "get_it", toolbox: "requests_get", args: { url: `${PARTNER}/slow`, method: "GET" } },
  ] };
  const engine = await bootEngine(web, { network, engine: { fetchTimeoutMs: 80 } });
  const model = new ScriptedModel([{ tool: "get_it" }, { text: "done" }]);
  engine.top.llm = model;
  const notices = [];
  engine.onNotice = (n) => notices.push(n);
  assert.notEqual(await orHung(engine.runTurn("go")), "HUNG");
  assert.match(toolMessages(model)[0].content, /did not respond within/);
  assert.equal(notices.filter((n) => n.kind === "timeout").length, 1);
});

test("C10 a chat form whose action never finishes tells the member the outcome is unknown", async () => {
  const slow = counted("slow_save", "write", { timeoutMs: 100, execute: () => new Promise(() => {}) });
  const engine = await withActions([slow]);
  const ref = [...engine.actions.entries.keys()][0];
  engine.actionPresentations.set("t1", { components: [{ id: "c1", kind: "action", action: ref, arguments: {} }] });
  engine.onActionConfirm = async () => true;
  const notices = [];
  engine.onNotice = (n) => notices.push(n);
  const receipts = await engine.submitActions({ turnId: "t1", componentId: "c1" });
  assert.equal(receipts?.[0].status, "unknown");
  assert.deepEqual(notices.map((n) => n.kind), ["unknown_outcome"]);
});

// ------------------------------------------------------------------------------------------------ C11

test("C11 the runtime's own dialog and the page's text names hidden and direction-changing characters", async () => {
  const { visible } = await import("../runtime/visible.js");
  assert.equal(visible("a\u202Eb\u2066c\u200Bd"), "a[U+202E]b[U+2066]c[U+200B]d");
  assert.equal(visible("plain é 👩‍👧"), "plain é 👩‍👧");
  const { StubDocument } = await import("./stub_document.mjs");
  const before = globalThis.document;
  try {
    const document = new StubDocument(null, new Set(), `${ORIGIN}/`);
    globalThis.document = /** @type {any} */ (document);
    /** @type {any} */ (document).createTextNode = (/** @type {string} */ words) => Object.assign(document.createElement("span"), { textContent: words });
    const { reviewActions } = await import("../runtime/action-transport.js");
    const answer = reviewActions([{ action: "pay", origin: PARTNER, effect: "write", destination: "https://good.example\u202Emoc.live", arguments: { note: "\u202Ex" }, description: "d" }], "Title \u202E");
    const dialog = document.body.children.at(-1);
    const shown = `${dialog.querySelector("h2").textContent} ${dialog.querySelector("pre").textContent}`;
    assert.ok(shown.includes("[U+202E]"));
    assert.ok(!shown.includes("\u202E"));
    dialog.pressEscape();
    await answer;
    const { h } = await import("../ui/dom.js");
    const node = h("p", { text: "x\u202Ey" }, "z\u2067");
    assert.ok(!node.textContent.includes("\u202E") && !node.textContent.includes("\u2067"));
  } finally {
    globalThis.document = before;
  }
});
