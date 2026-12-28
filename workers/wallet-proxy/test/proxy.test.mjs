import { test } from "node:test";
import assert from "node:assert/strict";
import { handleProxy } from "../src/proxy.js";
import { InMemoryStore } from "../src/store.js";
import { KEY, WALLET, MODEL, rig, chatBody, chatRequest, clock } from "./helpers/setup.mjs";

const UPSTREAM_URL = "https://api.otari.ai/api/v1/chat/completions";

/** Run one request through the handler and return the response with its text. */
async function run(req, { env, deps }) {
  const res = await handleProxy(req, env, deps);
  return { res, text: await res.text() };
}

/** Assert an error response's body never carries the key. */
function noKey(text) {
  assert.ok(!text.includes(KEY), "the response body must not contain the key");
  assert.ok(!text.includes("DO-NOT-LEAK"), "the response body must not contain any part of the key");
}

// ---- forwarding -----------------------------------------------------------------------------

test("forwards the body to Otari with our key, clamped max_tokens and only allowlisted fields", async () => {
  const { env, deps, upstream } = rig();
  const body = chatBody({
    max_tokens: 99999,
    temperature: 0.2,
    stream: false,
    user: "someone@example.com",
    metadata: { who: "me" },
    n: 50,
    logit_bias: { 1: 100 },
    store: true,
  });
  const { res, text } = await run(chatRequest(body), { env, deps });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(text).id, "c1");
  assert.equal(upstream.calls.length, 1);
  const call = upstream.calls[0];
  assert.equal(call.url, UPSTREAM_URL);
  assert.equal(call.init.method, "POST");
  assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(call.headers.get("content-type"), "application/json");
  assert.deepEqual(call.body, {
    model: MODEL,
    messages: [{ role: "user", content: "Hello" }],
    stream: false,
    temperature: 0.2,
    max_tokens: 2048,
  });
});

test("sets max_tokens to the clamp when absent, keeps a smaller one, and maps max_completion_tokens", async () => {
  const absent = rig();
  await run(chatRequest(chatBody()), absent);
  assert.equal(absent.upstream.calls[0].body.max_tokens, 2048);

  const small = rig();
  await run(chatRequest(chatBody({ max_tokens: 100 })), small);
  assert.equal(small.upstream.calls[0].body.max_tokens, 100);

  const completion = rig({ env: { MAX_TOKENS_CLAMP: "500" } });
  await run(chatRequest(chatBody({ max_completion_tokens: 9000 })), completion);
  assert.equal(completion.upstream.calls[0].body.max_tokens, 500);
  assert.equal("max_completion_tokens" in completion.upstream.calls[0].body, false);
});

test("passes tools, tool_choice, response_format, stop, seed, top_p through", async () => {
  const { env, deps, upstream } = rig();
  const extra = {
    tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
    tool_choice: "auto",
    response_format: { type: "json_object" },
    stop: ["END"],
    seed: 7,
    top_p: 0.9,
  };
  await run(chatRequest(chatBody(extra)), { env, deps });
  for (const [k, v] of Object.entries(extra)) {
    assert.deepEqual(upstream.calls[0].body[k], v, k);
  }
});

test("drops inbound Authorization, Cookie and X-* headers; sends only our own", async () => {
  const { env, deps, upstream } = rig();
  const req = chatRequest(chatBody(), {
    headers: {
      authorization: "Bearer attacker-key",
      cookie: "session=abc",
      "x-api-key": "attacker",
      "x-forwarded-for": "1.2.3.4",
      "x-anything": "1",
    },
  });
  const { res } = await run(req, { env, deps });
  assert.equal(res.status, 200);
  const h = upstream.calls[0].headers;
  assert.equal(h.get("authorization"), `Bearer ${KEY}`);
  assert.equal(h.get("cookie"), null);
  assert.equal(h.get("x-api-key"), null);
  assert.equal(h.get("x-forwarded-for"), null);
  assert.equal(h.get("x-anything"), null);
  assert.equal(h.get("origin"), null);
  assert.ok(!JSON.stringify(upstream.calls[0].init).includes("attacker"));
});

test("streams the upstream body through byte for byte, with status and Content-Type, minus Set-Cookie", async () => {
  const chunks = ["data: {\"a\":1}\n\n", "data: {\"é\":\"ü\"}\n\n", "data: [DONE]\n\n"].map((s) => new TextEncoder().encode(s));
  const { env, deps } = rig({
    respond: () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const ch of chunks) {
              c.enqueue(ch);
            }
            c.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream", "Set-Cookie": "s=1", "X-Upstream-Authorization": "Bearer secret", "Authorization": "x" } },
      ),
  });
  const res = await handleProxy(chatRequest(chatBody({ stream: true })), env, deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("authorization"), null);
  assert.equal(res.headers.get("x-upstream-authorization"), null);
  const got = new Uint8Array(await res.arrayBuffer());
  const want = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    want.set(c, o);
    o += c.length;
  }
  assert.deepEqual(got, want);
});

test("an upstream 402 is a fixed error: neither its body text nor the key reaches the client", async () => {
  const { env, deps } = rig({ respond: () => new Response(JSON.stringify({ error: `budget exceeded for key ${KEY}` }), { status: 402, headers: { "Content-Type": "application/json" } }) });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 402);
  assert.deepEqual(JSON.parse(text), { error: "upstream_error", status: 402 });
  assert.ok(!text.includes("budget exceeded"));
  noKey(text);
});

test("an upstream 429 is 503 upstream_busy", async () => {
  const { env, deps } = rig({ respond: () => new Response('{"error":"rate limit, retry in 3s"}', { status: 429, headers: { "Retry-After": "3" } }) });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 503);
  assert.deepEqual(JSON.parse(text), { error: "upstream_busy" });
  assert.equal(res.headers.get("retry-after"), null);
});

test("an upstream 5xx is 502 upstream_error with the status; a stack-like body is dropped", async () => {
  const stack = "TypeError: boom\n    at handler (/srv/otari/app.js:10:5)\n    at secret-internal-host.example";
  for (const status of [500, 503]) {
    const { env, deps } = rig({ respond: () => new Response(stack, { status, headers: { "Content-Type": "text/plain" } }) });
    const { res, text } = await run(chatRequest(), { env, deps });
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(text), { error: "upstream_error", status });
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.ok(!text.includes("secret-internal-host"));
  }
});

test("an upstream 400 or 404 keeps its status with a fixed body", async () => {
  for (const status of [400, 404]) {
    const { env, deps } = rig({ respond: () => new Response("model not found: internal-id-123", { status }) });
    const { res, text } = await run(chatRequest(), { env, deps });
    assert.equal(res.status, status);
    assert.deepEqual(JSON.parse(text), { error: "upstream_error", status });
  }
});

// ---- CORS -----------------------------------------------------------------------------------

test("OPTIONS answers 204 with CORS before anything else, even when unconfigured", async () => {
  const { env, deps, upstream } = rig({ env: { MONTHLY_CAP_TOKENS: undefined } });
  const res = await handleProxy(new Request("https://proxy.example/v1/chat/completions", { method: "OPTIONS", headers: { origin: WALLET } }), env, deps);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), WALLET);
  assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  assert.equal(res.headers.get("access-control-allow-headers"), "Content-Type, Accept");
  assert.equal(res.headers.get("access-control-max-age"), "600");
  assert.equal(res.headers.get("vary"), "Origin");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(upstream.calls.length, 0);
  const other = await handleProxy(new Request("https://proxy.example/anything", { method: "OPTIONS", headers: { origin: "https://evil.example" } }), env, deps);
  assert.equal(other.status, 204);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("every response, errors included, carries the CORS headers and echoes only an allowed Origin", async () => {
  const { env, deps } = rig();
  const ok = await handleProxy(chatRequest(), env, deps);
  const bad = await handleProxy(chatRequest("{nope"), env, deps);
  const notFound = await handleProxy(chatRequest(chatBody(), { path: "/nope" }), env, deps);
  const denied = await handleProxy(chatRequest(chatBody(), { origin: "https://evil.example" }), env, deps);
  for (const res of [ok, bad, notFound, denied]) {
    assert.equal(res.headers.get("vary"), "Origin");
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
    assert.equal(res.headers.get("access-control-allow-headers"), "Content-Type, Accept");
    assert.equal(res.headers.get("access-control-max-age"), "600");
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(ok.headers.get("access-control-allow-origin"), WALLET);
  assert.equal(bad.headers.get("access-control-allow-origin"), WALLET);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

// ---- origin, route, body ----------------------------------------------------------------------

test("a disallowed Origin is 403 origin_not_allowed and never forwards", async () => {
  const { env, deps, upstream } = rig();
  const { res, text } = await run(chatRequest(chatBody(), { origin: "https://evil.example" }), { env, deps });
  assert.equal(res.status, 403);
  assert.deepEqual(JSON.parse(text), { error: "origin_not_allowed" });
  assert.equal(upstream.calls.length, 0);
  noKey(text);
  // exact match only: a lookalike or a trailing slash is not allowed
  for (const origin of [`${WALLET}.evil.example`, `${WALLET}/`, "http://wallet.example", WALLET.toUpperCase()]) {
    assert.equal((await handleProxy(chatRequest(chatBody(), { origin }), env, deps)).status, 403, origin);
  }
  assert.equal(upstream.calls.length, 0);
});

test("a missing Origin is 403", async () => {
  const { env, deps, upstream } = rig();
  const { res, text } = await run(chatRequest(chatBody(), { origin: null }), { env, deps });
  assert.equal(res.status, 403);
  assert.deepEqual(JSON.parse(text), { error: "origin_not_allowed" });
  assert.equal(upstream.calls.length, 0);
});

test("an empty ALLOWED_ORIGINS rejects everything (fails closed)", async () => {
  const { env, deps, upstream } = rig({ env: { ALLOWED_ORIGINS: "" } });
  assert.equal((await handleProxy(chatRequest(), env, deps)).status, 403);
  assert.equal(upstream.calls.length, 0);
});

test("non-chat paths and methods are 404", async () => {
  const { env, deps, upstream } = rig();
  for (const [path, method] of [["/", "GET"], ["/v1/models", "GET"], ["/v1/chat/completions/x", "POST"], ["/v1/chat/completions", "GET"], ["/status", "POST"]]) {
    const req = new Request(`https://proxy.example${path}`, { method, headers: { origin: WALLET }, body: method === "POST" ? "{}" : undefined });
    const { res, text } = await run(req, { env, deps });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.deepEqual(JSON.parse(text), { error: "not_found" });
  }
  assert.equal(upstream.calls.length, 0);
});

test("a body over 65,536 bytes is 413, and the stream is not read much past the cap", async () => {
  const { env, deps, upstream } = rig();
  const chunk = new Uint8Array(1024).fill(0x61);
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (pulled > 10 * 1024 * 1024) {
        controller.close();
        return;
      }
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const req = new Request("https://proxy.example/v1/chat/completions", {
    method: "POST",
    headers: { origin: WALLET, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body: stream,
    duplex: "half",
  });
  const { res, text } = await run(req, { env, deps });
  assert.equal(res.status, 413);
  assert.deepEqual(JSON.parse(text), { error: "payload_too_large" });
  assert.ok(pulled <= 65536 + 2 * 1024, `consumed ${pulled} bytes`);
  assert.equal(upstream.calls.length, 0);
});

test("an exact 65,537-byte body is 413; an exact 65,536-byte body is accepted", async () => {
  const sized = (n) => {
    const base = JSON.stringify(chatBody({ metadata: "" }));
    const pad = n - new TextEncoder().encode(base).length;
    return JSON.stringify(chatBody({ metadata: "x".repeat(pad) }));
  };
  const over = sized(65537);
  const exact = sized(65536);
  assert.equal(new TextEncoder().encode(over).length, 65537);
  assert.equal(new TextEncoder().encode(exact).length, 65536);
  const a = rig({ env: { MONTHLY_CAP_TOKENS: "1000000000" } });
  assert.equal((await handleProxy(chatRequest(over), a.env, a.deps)).status, 413);
  assert.equal(a.upstream.calls.length, 0);
  const b = rig({ env: { MONTHLY_CAP_TOKENS: "1000000000" } });
  assert.equal((await handleProxy(chatRequest(exact), b.env, b.deps)).status, 200);
  assert.equal(b.upstream.calls.length, 1);
});

test("a declared Content-Length over the cap is 413 without reading the body", async () => {
  const { env, deps, upstream } = rig();
  let pulled = 0;
  const req = new Request("https://proxy.example/v1/chat/completions", {
    method: "POST",
    headers: { origin: WALLET, "content-length": "70000" },
    body: new ReadableStream(
      {
        pull() {
          pulled += 1;
          throw new Error("must not be read");
        },
      },
      { highWaterMark: 0 },
    ),
    duplex: "half",
  });
  const res = await handleProxy(req, env, deps);
  assert.equal(res.status, 413);
  assert.equal(pulled, 0);
  assert.equal(upstream.calls.length, 0);
});

test("malformed JSON is 400 bad_json; a non-object body is 400", async () => {
  const { env, deps, upstream } = rig();
  for (const body of ["{nope", "", "[1,2]", "null", "42"]) {
    const { res, text } = await run(chatRequest(body), { env, deps });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(["bad_json", "bad_request"].includes(JSON.parse(text).error));
    noKey(text);
  }
  assert.equal(JSON.parse((await run(chatRequest("{nope"), { env, deps })).text).error, "bad_json");
  assert.equal(upstream.calls.length, 0);
});

test("a model outside ALLOWED_MODELS is 400 model_not_allowed and lists the allowed ones", async () => {
  const { env, deps, upstream } = rig({ env: { ALLOWED_MODELS: "alibaba/qwen3.8-flash, other/model" } });
  for (const model of ["openai/gpt-5", undefined, 7, "ALIBABA/QWEN3.8-FLASH"]) {
    const { res, text } = await run(chatRequest(chatBody({ model })), { env, deps });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(text), { error: "model_not_allowed", allowed: ["alibaba/qwen3.8-flash", "other/model"] });
  }
  assert.equal(upstream.calls.length, 0);
  assert.equal((await handleProxy(chatRequest(chatBody({ model: "other/model" })), env, deps)).status, 200);
});

test("the default ALLOWED_MODELS is alibaba/qwen3.8-flash", async () => {
  const { env, deps } = rig();
  const { text } = await run(chatRequest(chatBody({ model: "x/y" })), { env, deps });
  assert.deepEqual(JSON.parse(text).allowed, ["alibaba/qwen3.8-flash"]);
});

test("messages must be a non-empty array of at most 100 objects; stream must be a boolean", async () => {
  const { env, deps, upstream } = rig({ env: { MONTHLY_CAP_TOKENS: "1000000000" } });
  const bad = [
    { messages: undefined },
    { messages: [] },
    { messages: "hi" },
    { messages: [1] },
    { messages: [null] },
    { messages: [[]] },
    { messages: Array.from({ length: 101 }, () => ({ role: "user", content: "x" })) },
    { stream: "yes" },
    { max_tokens: "lots" },
    { max_tokens: -1 },
    { max_tokens: 0 },
  ];
  for (const over of bad) {
    const { res, text } = await run(chatRequest(chatBody(over)), { env, deps });
    assert.equal(res.status, 400, JSON.stringify(over).slice(0, 60));
    noKey(text);
  }
  assert.equal(upstream.calls.length, 0);
  const hundred = Array.from({ length: 100 }, () => ({ role: "user", content: "x" }));
  assert.equal((await handleProxy(chatRequest(chatBody({ messages: hundred })), env, deps)).status, 200);
});

// ---- rate limit -------------------------------------------------------------------------------

test("the 21st request in a minute from one client is 429 rate_limited with Retry-After; another client is unaffected", async () => {
  const { env, deps, upstream } = rig();
  for (let i = 1; i <= 20; i++) {
    assert.equal((await handleProxy(chatRequest(chatBody(), { ip: "198.51.100.1" }), env, deps)).status, 200, `request ${i}`);
  }
  const { res, text } = await run(chatRequest(chatBody(), { ip: "198.51.100.1" }), { env, deps });
  assert.equal(res.status, 429);
  assert.deepEqual(JSON.parse(text), { error: "rate_limited" });
  const retry = Number(res.headers.get("retry-after"));
  assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60, `Retry-After ${retry}`);
  assert.equal(upstream.calls.length, 20, "the limited request was not forwarded");
  assert.equal((await handleProxy(chatRequest(chatBody(), { ip: "198.51.100.2" }), env, deps)).status, 200);
});

test("the limit comes from RATE_PER_MIN and resets in the next minute", async () => {
  const { env, deps, clk } = rig({ env: { RATE_PER_MIN: "2" } });
  const go = () => handleProxy(chatRequest(), env, deps);
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 429);
  clk.t = new Date(clk.t.getTime() + 60_000);
  assert.equal((await go()).status, 200);
});

test("a missing CF-Connecting-IP shares the 'unknown' client", async () => {
  const { env, deps } = rig({ env: { RATE_PER_MIN: "1" } });
  assert.equal((await handleProxy(chatRequest(chatBody(), { ip: null }), env, deps)).status, 200);
  assert.equal((await handleProxy(chatRequest(chatBody(), { ip: null }), env, deps)).status, 429);
});

// ---- spend cap (Review Focus 5) -----------------------------------------------------------------

test("when reserveSpend fails: 429 default_inference_capped, and the upstream fetch is NEVER called", async () => {
  const store = new InMemoryStore();
  store.reserveSpend = async () => false;
  const { env, deps, upstream } = rig({ store });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 429);
  assert.deepEqual(JSON.parse(text), {
    error: "default_inference_capped",
    message: "The free model has reached its monthly limit. Add your own key in AI model settings to continue.",
  });
  assert.equal(upstream.calls.length, 0);
  noKey(text);
});

test("cap numbers: with a cap of 1000 and an estimate of 600 the first passes and the second is capped", async () => {
  const { env, deps, upstream } = rig({ env: { MONTHLY_CAP_TOKENS: "1000" } });
  // estimate = ceil(JSON.stringify(messages).length / 2) + max_tokens = 200 + 400 = 600
  const wrapper = (content) => JSON.stringify([{ role: "user", content }]);
  const content = "x".repeat(400 - wrapper("").length);
  const messages = [{ role: "user", content }];
  assert.equal(JSON.stringify(messages).length, 400);
  const body = chatBody({ messages, max_tokens: 400 });
  assert.equal((await handleProxy(chatRequest(body), env, deps)).status, 200);
  assert.equal(await deps.store.getSpend("2026-11"), 600);
  const { res, text } = await run(chatRequest(body), { env, deps });
  assert.equal(res.status, 429);
  assert.equal(JSON.parse(text).error, "default_inference_capped");
  assert.equal(upstream.calls.length, 1, "the second request never reached the upstream");
  assert.equal(await deps.store.getSpend("2026-11"), 600, "a refused reservation adds nothing");
});

test("tools count toward the estimate", async () => {
  const { env, deps } = rig({ env: { MONTHLY_CAP_TOKENS: "1000000" } });
  const tools = [{ type: "function", function: { name: "f", description: "d".repeat(4000) } }];
  await handleProxy(chatRequest(chatBody({ tools, max_tokens: 10 })), env, deps);
  const messagesOnly = Math.ceil(JSON.stringify([{ role: "user", content: "Hello" }]).length / 2) + 10;
  assert.ok((await deps.store.getSpend("2026-11")) >= messagesOnly + 2000);
});

test("MONTHLY_CAP_TOKENS missing or invalid: 503 default_inference_unconfigured and no fetch", async () => {
  for (const value of [undefined, "", "abc", "0", "-5", "1.5", "1e3", "NaN", " "]) {
    const { env, deps, upstream } = rig({ env: { MONTHLY_CAP_TOKENS: value } });
    const { res, text } = await run(chatRequest(), { env, deps });
    assert.equal(res.status, 503, String(value));
    assert.deepEqual(JSON.parse(text), { error: "default_inference_unconfigured" });
    assert.equal(upstream.calls.length, 0);
    noKey(text);
  }
});

test("OTARI_KEY missing is also unconfigured", async () => {
  const { env, deps, upstream } = rig({ env: { OTARI_KEY: undefined } });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 503);
  assert.deepEqual(JSON.parse(text), { error: "default_inference_unconfigured" });
  assert.equal(upstream.calls.length, 0);
});

test("month rollover: the count starts again in a new UTC month", async () => {
  const { env, deps, clk, upstream } = rig({ env: { MONTHLY_CAP_TOKENS: "700" }, extra: {} });
  clk.t = new Date("2026-11-30T23:59:59Z");
  const body = chatBody({ max_tokens: 500 }); // estimate 500 + a few
  assert.equal((await handleProxy(chatRequest(body), env, deps)).status, 200);
  assert.equal((await handleProxy(chatRequest(body, { ip: "198.51.100.9" }), env, deps)).status, 429);
  clk.t = new Date("2026-12-01T00:00:00Z");
  assert.equal((await handleProxy(chatRequest(body), env, deps)).status, 200);
  assert.equal(upstream.calls.length, 2);
  assert.ok((await deps.store.getSpend("2026-12")) > 0);
});

test("a failing store fails closed: 503 and no forward", async () => {
  const store = new InMemoryStore();
  store.reserveSpend = async () => {
    throw new Error("storage down");
  };
  const { env, deps, upstream } = rig({ store });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 503);
  assert.deepEqual(JSON.parse(text), { error: "unavailable" });
  assert.equal(upstream.calls.length, 0);
  noKey(text);
  const none = await handleProxy(chatRequest(), env, { ...deps, store: undefined });
  assert.equal(none.status, 503);
  assert.equal(upstream.calls.length, 0);
});

// ---- upstream failures --------------------------------------------------------------------------

test("upstream 401 and 403 become 502 upstream_auth without leaking the key", async () => {
  for (const status of [401, 403]) {
    const { env, deps } = rig({ respond: () => new Response(JSON.stringify({ error: `bad key ${KEY}` }), { status, headers: { "Content-Type": "application/json" } }) });
    const { res, text } = await run(chatRequest(), { env, deps });
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(text), { error: "upstream_auth" });
    noKey(text);
  }
});

test("an upstream network error is 502 upstream_unreachable", async () => {
  const { env, deps } = rig({
    respond: () => {
      throw new TypeError(`fetch failed for key ${KEY}`);
    },
  });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "upstream_unreachable" });
  noKey(text);
});

test("an upstream timeout is 504 upstream_timeout (the default is 60 seconds)", async () => {
  const hang = (url, init) =>
    new Promise((resolve, reject) => {
      // An open connection keeps Node running; the signal's own timer does not.
      const open = setTimeout(() => {}, 5000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(open);
        reject(init.signal.reason);
      });
    });
  const { env, deps, upstream } = rig({ respond: hang, extra: { timeoutMs: 25 } });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 504);
  assert.deepEqual(JSON.parse(text), { error: "upstream_timeout" });
  noKey(text);
  assert.ok(upstream.calls[0].init.signal instanceof AbortSignal);

  // with no override the signal is armed for 60 seconds
  const seen = rig({ respond: () => new Response("{}", { headers: { "Content-Type": "application/json" } }) });
  const realTimeout = AbortSignal.timeout;
  /** @type {number[]} */
  const asked = [];
  AbortSignal.timeout = (ms) => {
    asked.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    await handleProxy(chatRequest(), seen.env, seen.deps);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.deepEqual(asked, [60000]);
});

test("UPSTREAM_BASE overrides the destination (a trailing slash is tolerated)", async () => {
  const { env, deps, upstream } = rig({ env: { UPSTREAM_BASE: "https://router.example/v9/" } });
  await handleProxy(chatRequest(), env, deps);
  assert.equal(upstream.calls[0].url, "https://router.example/v9/chat/completions");
});

test("fetch defaults to globalThis.fetch", async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response("{}", { headers: { "Content-Type": "application/json" } });
  };
  try {
    const { env } = rig();
    const res = await handleProxy(chatRequest(), env, { store: new InMemoryStore(), now: () => clock().t });
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(seen, [UPSTREAM_URL]);
});

// ---- /status ------------------------------------------------------------------------------------

test("/status is available, then capped once the monthly budget is used, and never shows the key or numbers", async () => {
  const { env, deps } = rig({ env: { MONTHLY_CAP_TOKENS: "600" } });
  const status = async () => {
    const res = await handleProxy(new Request("https://proxy.example/status", { headers: { origin: WALLET } }), env, deps);
    return { res, text: await res.text() };
  };
  let s = await status();
  assert.equal(s.res.status, 200);
  assert.deepEqual(JSON.parse(s.text), { available: true, model: MODEL });
  assert.equal(s.res.headers.get("access-control-allow-origin"), WALLET);

  const wrapper = JSON.stringify([{ role: "user", content: "" }]).length;
  const body = chatBody({ messages: [{ role: "user", content: "x".repeat(400 - wrapper) }], max_tokens: 400 });
  assert.equal((await handleProxy(chatRequest(body), env, deps)).status, 200);
  // 600 of 600 used: not even one more token fits
  s = await status();
  assert.deepEqual(JSON.parse(s.text), { available: false, reason: "capped", model: MODEL });
  noKey(s.text);
  assert.ok(!/\d/.test(s.text.replace(MODEL, "")), "no numbers in the status body");
});

test("/status reports unconfigured when the cap is missing, and works without an Origin header", async () => {
  const { env, deps } = rig({ env: { MONTHLY_CAP_TOKENS: undefined } });
  const res = await handleProxy(new Request("https://proxy.example/status"), env, deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { available: false, reason: "unconfigured", model: MODEL });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("/status model is the first allowed model", async () => {
  const { env, deps } = rig({ env: { ALLOWED_MODELS: "b/second,a/first" } });
  assert.equal((await (await handleProxy(new Request("https://proxy.example/status"), env, deps)).json()).model, "b/second");
});

test("/status does not spend anything", async () => {
  const { env, deps } = rig();
  await handleProxy(new Request("https://proxy.example/status"), env, deps);
  assert.equal(await deps.store.getSpend("2026-11"), 0);
});

// ---- the key never leaks -------------------------------------------------------------------------

test("no code path logs: console is untouched across a mix of requests", async () => {
  const seen = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...a) => seen.push(a);
  }
  try {
    const { env, deps } = rig({ respond: () => { throw new Error("boom"); } });
    await handleProxy(chatRequest(), env, deps);
    await handleProxy(chatRequest("{x"), env, deps);
    await handleProxy(chatRequest(chatBody(), { origin: "https://evil.example" }), env, deps);
  } finally {
    Object.assign(console, saved);
  }
  assert.deepEqual(seen, []);
});

test("an upstream redirect is not followed or passed on: 502 upstream_unreachable", async () => {
  const { env, deps, upstream } = rig({ respond: () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }) });
  const { res, text } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "upstream_unreachable" });
  assert.equal(res.headers.get("location"), null);
  assert.equal(upstream.calls[0].init.redirect, "manual");
  noKey(text);
});

// ---- spend bound: content, prompt size, estimate, reconciliation ------------------------------------

/** A messages array whose JSON is exactly `n` bytes. */
function messagesOfBytes(n, fill = "7") {
  const wrapper = JSON.stringify([{ role: "user", content: "" }]).length;
  const messages = [{ role: "user", content: fill.repeat(n - wrapper) }];
  assert.equal(new TextEncoder().encode(JSON.stringify(messages)).length, n);
  return messages;
}

test("a digit flood at the prompt cap reserves at least 24,000 tokens", async () => {
  const { env, deps, upstream } = rig();
  const res = await handleProxy(chatRequest(chatBody({ messages: messagesOfBytes(48000), max_tokens: 1 })), env, deps);
  assert.equal(res.status, 200);
  assert.equal(await deps.store.getSpend("2026-11"), 24001);
  assert.equal(upstream.calls.length, 1);
});

test("a prompt of 48,001 bytes is 413 prompt_too_large and never forwards; 48,000 is accepted", async () => {
  const { env, deps, upstream } = rig();
  const { res, text } = await run(chatRequest(chatBody({ messages: messagesOfBytes(48001) })), { env, deps });
  assert.equal(res.status, 413);
  assert.deepEqual(JSON.parse(text), { error: "prompt_too_large" });
  assert.equal(upstream.calls.length, 0);
  assert.equal(await deps.store.getSpend("2026-11"), 0, "nothing reserved");
  assert.equal((await handleProxy(chatRequest(chatBody({ messages: messagesOfBytes(48000) })), env, deps)).status, 200);
});

test("the prompt cap counts tools and measures UTF-8 bytes, not characters", async () => {
  const a = rig();
  const tools = [{ type: "function", function: { name: "f", description: "d".repeat(9000) } }];
  assert.equal((await handleProxy(chatRequest(chatBody({ messages: messagesOfBytes(40000), tools })), a.env, a.deps)).status, 413);
  const b = rig();
  // 20,000 three-byte characters are 60,000 bytes
  const cjk = [{ role: "user", content: "漢".repeat(20000) }];
  assert.equal((await handleProxy(chatRequest(chatBody({ messages: cjk })), b.env, b.deps)).status, 413);
  assert.equal(b.upstream.calls.length + a.upstream.calls.length, 0);
});

test("only text content is allowed: image, audio and file parts are 400 unsupported_content", async () => {
  const { env, deps, upstream } = rig();
  const parts = [
    [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "https://x.example/a.png" } }],
    [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }],
    [{ type: "file", file: { file_data: "AAAA" } }],
    [{ type: "text" }],
    [{ type: "text", text: 5 }],
    ["plain"],
    { type: "text", text: "not an array" },
    42,
  ];
  for (const content of parts) {
    const { res, text } = await run(chatRequest(chatBody({ messages: [{ role: "user", content }] })), { env, deps });
    assert.equal(res.status, 400, JSON.stringify(content));
    assert.deepEqual(JSON.parse(text), { error: "unsupported_content" });
  }
  assert.equal((await run(chatRequest(chatBody({ messages: [{ role: "user" }] })), { env, deps })).res.status, 400);
  assert.equal(upstream.calls.length, 0);
});

test("text parts, tool messages and an assistant message with null content and tool_calls are accepted", async () => {
  const { env, deps, upstream } = rig();
  const messages = [
    { role: "system", content: "be brief" },
    { role: "user", content: [{ type: "text", text: "weather?" }, { type: "text", text: "in Paris" }] },
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "w", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "sunny" },
  ];
  assert.equal((await handleProxy(chatRequest(chatBody({ messages })), env, deps)).status, 200);
  assert.deepEqual(upstream.calls[0].body.messages, messages);
  assert.equal((await handleProxy(chatRequest(chatBody({ messages: [{ role: "user", content: null }] })), env, deps)).status, 400);
});

test("tools, tool_choice and response_format over 16 KB are refused", async () => {
  const big = "x".repeat(16 * 1024);
  for (const over of [
    { tools: [{ type: "function", function: { name: "f", description: big } }] },
    { tool_choice: { type: "function", function: { name: big } } },
    { response_format: { type: "json_schema", json_schema: { name: big } } },
  ]) {
    const { env, deps, upstream } = rig();
    const { res, text } = await run(chatRequest(chatBody(over)), { env, deps });
    assert.equal(res.status, 400, Object.keys(over)[0]);
    assert.equal(JSON.parse(text).error, "bad_request");
    assert.equal(JSON.parse(text).field, Object.keys(over)[0]);
    assert.equal(upstream.calls.length, 0);
  }
});

test("reconcile: a non-streamed answer whose usage exceeds the reservation adds the difference", async () => {
  const reply = (usage) => () => new Response(JSON.stringify({ id: "c", usage }), { status: 200, headers: { "Content-Type": "application/json" } });
  const { env, deps } = rig({ respond: reply({ total_tokens: 5000 }) });
  const res = await handleProxy(chatRequest(chatBody({ max_tokens: 100 })), env, deps);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, "c", "the client still gets the whole body");
  assert.equal(await deps.store.getSpend("2026-11"), 5000, "spend is the real usage");
});

test("reconcile never refunds and ignores absent or malformed usage", async () => {
  const cases = [
    new Response(JSON.stringify({ usage: { total_tokens: 3 } }), { headers: { "Content-Type": "application/json" } }),
    new Response(JSON.stringify({ id: "no usage" })),
    new Response(JSON.stringify({ usage: { total_tokens: "99999" } })),
    new Response(JSON.stringify({ usage: { total_tokens: -5 } })),
    new Response(JSON.stringify({ usage: { total_tokens: 1.5e9 + 0.5 } })),
    new Response(JSON.stringify({ usage: null })),
    new Response("not json at all"),
    new Response(JSON.stringify([1, 2])),
  ];
  for (const response of cases) {
    const { env, deps } = rig({ respond: () => response });
    const res = await handleProxy(chatRequest(chatBody({ max_tokens: 100 })), env, deps);
    assert.equal(res.status, 200);
    await res.text();
    const reserved = Math.ceil(JSON.stringify([{ role: "user", content: "Hello" }]).length / 2) + 100;
    assert.equal(await deps.store.getSpend("2026-11"), reserved, "only the reservation");
  }
});

test("reconcile skips streamed answers and bodies over 256 KB, and a failing addSpend does not fail the request", async () => {
  const usage = JSON.stringify({ usage: { total_tokens: 90000 } });
  const streamed = rig({ respond: () => new Response(usage, { headers: { "Content-Type": "text/event-stream" } }) });
  await (await handleProxy(chatRequest(chatBody({ stream: true, max_tokens: 100 })), streamed.env, streamed.deps)).text();
  const reservedStream = Math.ceil(JSON.stringify([{ role: "user", content: "Hello" }]).length / 2) + 100;
  assert.equal(await streamed.deps.store.getSpend("2026-11"), reservedStream);

  const huge = JSON.stringify({ usage: { total_tokens: 90000 }, pad: "x".repeat(300 * 1024) });
  const big = rig({ respond: () => new Response(huge, { headers: { "Content-Type": "application/json" } }) });
  const out = await handleProxy(chatRequest(chatBody({ max_tokens: 100 })), big.env, big.deps);
  assert.equal((await out.text()).length, huge.length, "the client still gets the whole body");
  assert.equal(await big.deps.store.getSpend("2026-11"), reservedStream);

  const failing = rig({ respond: () => new Response(usage, { headers: { "Content-Type": "application/json" } }) });
  failing.store.addSpend = async () => {
    throw new Error("down");
  };
  const logged = [];
  const saved = console.error;
  console.error = (...a) => logged.push(a);
  try {
    const res = await handleProxy(chatRequest(chatBody({ max_tokens: 100 })), failing.env, failing.deps);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).usage.total_tokens, 90000);
  } finally {
    console.error = saved;
  }
  assert.deepEqual(logged, [["proxy: spend reconcile failed"]]);
});

// ---- configuration and logging ---------------------------------------------------------------------

test("UPSTREAM_BASE must be a plain https URL, else the proxy is unconfigured (503) and /status says so", async () => {
  for (const base of ["http://api.otari.ai/api/v1", "ftp://x.example", "not a url", "https://user:pw@x.example/v1", "https://x.example/v1?key=1", "javascript:alert(1)"]) {
    const { env, deps, upstream } = rig({ env: { UPSTREAM_BASE: base } });
    const { res, text } = await run(chatRequest(), { env, deps });
    assert.equal(res.status, 503, base);
    assert.deepEqual(JSON.parse(text), { error: "default_inference_unconfigured" });
    assert.equal(upstream.calls.length, 0);
    const st = await (await handleProxy(new Request("https://proxy.example/status"), env, deps)).json();
    assert.equal(st.reason, "unconfigured");
  }
});

test("a store failure logs one fixed line and nothing else", async () => {
  const store = new InMemoryStore();
  store.reserveSpend = async () => {
    throw new Error(`secret detail ${KEY}`);
  };
  const { env, deps } = rig({ store });
  const logged = [];
  const saved = console.error;
  console.error = (...a) => logged.push(a);
  try {
    await handleProxy(chatRequest(chatBody({ messages: [{ role: "user", content: "private words" }] })), env, deps);
  } finally {
    console.error = saved;
  }
  assert.deepEqual(logged, [["proxy: store unavailable"]]);
});

// ---- daily budget per connection (Ruling 29) ----------------------------------------------------
//
// Keyed on CF-Connecting-IP only. The Origin header is a filter that any script can set, so it decides nothing here.

/** 300 tokens of reservation for one request: ceil(bytes of the messages / 2) + max_tokens. */
const sixHundredth = () => {
  const wrapper = (content) => JSON.stringify([{ role: "user", content }]);
  const messages = [{ role: "user", content: "x".repeat(400 - wrapper("").length) }];
  return chatBody({ messages, max_tokens: 100 });
};
const DAY = "2026-11-19";

test("one IP cannot exceed its daily budget: the next request is 429 client_daily_capped, not forwarded, and says when to come back", async () => {
  const { env, deps, upstream } = rig({ env: { IP_DAILY_CAP_TOKENS: "700" } });
  const go = (ip, origin) => run(chatRequest(sixHundredth(), { ip, origin }), { env, deps });
  assert.equal((await go("198.51.100.1", WALLET)).res.status, 200);
  assert.equal((await go("198.51.100.1", WALLET)).res.status, 200);
  const { res, text } = await go("198.51.100.1", WALLET);
  assert.equal(res.status, 429);
  assert.deepEqual(JSON.parse(text), { error: "client_daily_capped", message: "The free model has reached today's limit for your connection. Add your own key in AI model settings to continue." });
  assert.equal(Number(res.headers.get("retry-after")), 12 * 3600 - 30, "seconds to the next UTC day");
  assert.equal(upstream.calls.length, 2);
  noKey(text);
  // Another allowed origin, spoofed or not, buys nothing: the budget is the connection's.
  assert.equal((await go("198.51.100.1", "https://juniper.example")).res.status, 429);
  assert.equal((await go("198.51.100.2", WALLET)).res.status, 200, "another connection has its own budget");
  assert.equal(upstream.calls.length, 3);
  assert.equal(await deps.store.getSpend("2026-11"), 900, "a refused request adds nothing to the month");
});

test("an IPv6 connection's whole /64 shares one daily budget, and the budget starts again the next UTC day", async () => {
  const { env, deps, clk } = rig({ env: { IP_DAILY_CAP_TOKENS: "300" } });
  const go = async (ip) => (await handleProxy(chatRequest(sixHundredth(), { ip }), env, deps)).status;
  assert.equal(await go("2001:db8:1:2::1"), 200);
  assert.equal(await go("2001:db8:1:2:ffff:ffff:ffff:ffff"), 429);
  clk.t = new Date("2026-11-20T00:00:01Z");
  assert.equal(await go("2001:db8:1:2::1"), 200);
});

test("the daily budget is 200,000 tokens when the variable is missing or not a positive integer", async () => {
  for (const value of [undefined, "", "0", "-5", "lots"]) {
    const { env, deps } = rig({ env: { IP_DAILY_CAP_TOKENS: value } });
    await deps.store.reserveClient(DAY, "203.0.113.7", 200_000 - 300, 200_000);
    assert.equal((await handleProxy(chatRequest(sixHundredth()), env, deps)).status, 200, `${value}`);
    assert.equal((await handleProxy(chatRequest(sixHundredth()), env, deps)).status, 429, `${value}`);
  }
});

test("the monthly cap still holds across many connections, and a month refusal costs a connection none of its day", async () => {
  const { env, deps, upstream } = rig({ env: { IP_DAILY_CAP_TOKENS: "1000", MONTHLY_CAP_TOKENS: "700" } });
  const go = (ip) => run(chatRequest(sixHundredth(), { ip }), { env, deps });
  assert.equal((await go("198.51.100.1")).res.status, 200);
  assert.equal((await go("198.51.100.2")).res.status, 200);
  for (let i = 0; i < 5; i++) {
    const { res, text } = await go("198.51.100.3");
    assert.equal(res.status, 429);
    assert.equal(JSON.parse(text).error, "default_inference_capped");
  }
  assert.equal(upstream.calls.length, 2);
  assert.equal(await deps.store.getSpend("2026-11"), 600);
  // The five refusals were given back: the same day, with a higher month, this connection still has its whole budget.
  const more = { ...env, MONTHLY_CAP_TOKENS: "100000" };
  for (let i = 0; i < 3; i++) {
    assert.equal((await handleProxy(chatRequest(sixHundredth(), { ip: "198.51.100.3" }), more, deps)).status, 200, `request ${i}`);
  }
});

test("when both the day and the month are used up the answer is the month's", async () => {
  const { env, deps } = rig({ env: { IP_DAILY_CAP_TOKENS: "300", MONTHLY_CAP_TOKENS: "300" } });
  assert.equal((await handleProxy(chatRequest(sixHundredth()), env, deps)).status, 200);
  assert.equal((await (await handleProxy(chatRequest(sixHundredth()), env, deps)).json()).error, "default_inference_capped");
});

test("usage reported above the reservation counts against the connection's day too", async () => {
  const respond = () => new Response(JSON.stringify({ choices: [], usage: { total_tokens: 900 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  const { env, deps } = rig({ env: { IP_DAILY_CAP_TOKENS: "1000" }, respond });
  assert.equal((await handleProxy(chatRequest(sixHundredth()), env, deps)).status, 200);
  assert.equal((await handleProxy(chatRequest(sixHundredth()), env, deps)).status, 429);
  assert.equal(await deps.store.getSpend("2026-11"), 900);
});

test("a store failure on the daily budget fails closed", async () => {
  const store = new InMemoryStore();
  store.reserveClient = async () => {
    throw new Error("storage down");
  };
  const { env, deps, upstream } = rig({ store });
  const { res } = await run(chatRequest(), { env, deps });
  assert.equal(res.status, 503);
  assert.equal(upstream.calls.length, 0);
});
