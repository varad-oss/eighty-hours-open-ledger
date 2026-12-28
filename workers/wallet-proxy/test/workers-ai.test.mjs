// The free assistant on Cloudflare's own models: the Worker's AI binding, no key. The binding is a fake; no real
// model is called. Shapes follow Cloudflare's function-calling page (an OpenAI-style `choices` answer).

import assert from "node:assert/strict";
import { test } from "node:test";

import { handleProxy } from "../src/proxy.js";
import { chatBody, chatRequest, KEY, MODEL, rig } from "./helpers/setup.mjs";

const SERVED = "@cf/google/gemma-4-26b-a4b-it";
const CALL = { id: "call_1", type: "function", function: { name: "rules_explainer", arguments: '{"question":"why"}' } };

/** @param {(model: string, input: any) => unknown} answer @param {Record<string, any>} [over] A rig whose env has the AI binding and no key. */
function aiRig(answer, over = {}) {
  /** @type {{ model: string, input: any }[]} */
  const runs = [];
  const AI = {
    async run(/** @type {string} */ model, /** @type {any} */ input) {
      runs.push({ model, input });
      return answer(model, input);
    },
  };
  return { ...rig({ ...over, env: { OTARI_KEY: undefined, AI, ...over.env } }), runs };
}

const says = (/** @type {string} */ content, usage = { total_tokens: 12 }) => ({ id: "c1", model: SERVED, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage });

/** @param {string} body @returns {any[]} The JSON events of an SSE body, after checking that it ends with [DONE]. */
function events(body) {
  const lines = body.split("\n\n").filter(Boolean).map((l) => l.replace(/^data: /, ""));
  assert.equal(lines.pop(), "[DONE]");
  return lines.map((l) => JSON.parse(l));
}

test("with the AI binding the proxy needs no key, runs the configured Cloudflare model and calls no other server", async () => {
  const r = aiRig(() => says("hi"));
  const res = await handleProxy(chatRequest(chatBody({ temperature: 0.2 })), r.env, r.deps);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, "hi");
  assert.deepEqual(r.runs.map((x) => x.model), [SERVED]);
  assert.deepEqual(r.runs[0].input, { messages: [{ role: "user", content: "Hello" }], temperature: 0.2, max_tokens: 2048, chat_template_kwargs: { enable_thinking: false } });
  assert.equal(r.upstream.calls.length, 0);
});

test("the binding wins over a key that is still set; the key is not used", async () => {
  const r = aiRig(() => says("hi"), { env: { OTARI_KEY: KEY } });
  await handleProxy(chatRequest(), r.env, r.deps);
  assert.equal(r.runs.length, 1);
  assert.equal(r.upstream.calls.length, 0);
});

test("WORKERS_AI_MODEL chooses the model; a value that is not a Cloudflare model id disables the proxy", async () => {
  const other = aiRig(() => says("hi"), { env: { WORKERS_AI_MODEL: "@cf/zai-org/glm-4.7-flash" } });
  await handleProxy(chatRequest(), other.env, other.deps);
  assert.equal(other.runs[0].model, "@cf/zai-org/glm-4.7-flash");
  const bad = aiRig(() => says("hi"), { env: { WORKERS_AI_MODEL: "gemma" } });
  const res = await handleProxy(chatRequest(), bad.env, bad.deps);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "default_inference_unconfigured");
  assert.equal(bad.runs.length, 0);
});

test("the caller still has to ask for a listed model: the binding is not a way to choose any Cloudflare model", async () => {
  const r = aiRig(() => says("hi"));
  const res = await handleProxy(chatRequest(chatBody({ model: SERVED })), r.env, r.deps);
  assert.equal(res.status, 400);
  assert.equal(r.runs.length, 0);
});

test("a streaming caller gets the whole answer as events, and the model is asked for a whole answer", async () => {
  const r = aiRig(() => says("The notice asks for 80 hours."));
  const res = await handleProxy(chatRequest(chatBody({ stream: true })), r.env, r.deps);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(r.runs[0].input.stream, undefined);
  const got = events(await res.text());
  assert.equal(got.map((e) => e.choices[0]?.delta?.content ?? "").join(""), "The notice asks for 80 hours.");
  assert.equal(got.at(-1).choices[0].finish_reason, "stop");
  assert.equal(got.at(-1).usage.total_tokens, 12);
});

test("tools go to the model and its tool calls come back, streamed with an index, and whole", async () => {
  const tools = [{ type: "function", function: { name: "rules_explainer", description: "Explains.", parameters: { type: "object", properties: {} } } }];
  const answer = () => ({ choices: [{ message: { role: "assistant", content: null, tool_calls: [CALL] }, finish_reason: "tool_calls" }] });
  const streamed = aiRig(answer);
  const res = await handleProxy(chatRequest(chatBody({ stream: true, tools })), streamed.env, streamed.deps);
  assert.deepEqual(streamed.runs[0].input.tools, tools);
  const got = events(await res.text());
  assert.deepEqual(got[0].choices[0].delta.tool_calls, [{ index: 0, ...CALL }]);
  assert.equal(got.at(-1).choices[0].finish_reason, "tool_calls");
  const whole = aiRig(answer);
  const json = await (await handleProxy(chatRequest(chatBody({ tools })), whole.env, whole.deps)).json();
  assert.deepEqual(json.choices[0].message.tool_calls, [CALL]);
});

test("real usage above the reservation is added for a streaming caller too", async () => {
  const r = aiRig(() => says("hi", { total_tokens: 9000 }));
  await handleProxy(chatRequest(chatBody({ stream: true })), r.env, r.deps);
  assert.equal(await r.store.getSpend("2026-11"), 9000);
});

test("the day's free allowance used up: its own code, a wait until midnight UTC, and none of Cloudflare's words", async () => {
  for (const message of ["4006: you have used up your daily free allocation of 10,000 neurons, please upgrade SECRET-ACCOUNT", "3036: Account limited SECRET-ACCOUNT"]) {
    const r = aiRig(() => {
      throw new Error(message);
    });
    const res = await handleProxy(chatRequest(), r.env, r.deps);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), String(11 * 3600 + 59 * 60 + 30));
    const body = await res.text();
    assert.equal(JSON.parse(body).error, "default_inference_daily_capped");
    assert.doesNotMatch(body, /SECRET-ACCOUNT|neurons/);
  }
});

test("a busy model, any other failure and an answer of an unknown shape are fixed errors with no detail", async () => {
  const fail = (/** @type {string} */ m) => () => {
    throw new Error(m);
  };
  /** @type {[() => unknown, number, string][]} */
  const cases = [
    [fail("3040: No more data centers to forward the request to SECRET"), 503, "upstream_busy"],
    [fail("429: rate limited SECRET"), 503, "upstream_busy"],
    [fail("5007: No such model SECRET"), 502, "upstream_error"],
    [() => ({ response: "SECRET" }), 502, "upstream_error"],
    [() => null, 502, "upstream_error"],
  ];
  for (const [answer, status, error] of cases) {
    const r = aiRig(answer);
    const res = await handleProxy(chatRequest(), r.env, r.deps);
    const body = await res.text();
    assert.equal(res.status, status, body);
    assert.equal(JSON.parse(body).error, error);
    assert.doesNotMatch(body, /SECRET/);
  }
});

test("a model that does not answer in time is a timeout", async () => {
  const r = aiRig(() => new Promise(() => undefined), { extra: { timeoutMs: 20 } });
  const alive = setTimeout(() => undefined, 2000);
  const res = await handleProxy(chatRequest(), r.env, r.deps);
  clearTimeout(alive);
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error, "upstream_timeout");
});

test("the limits come first: a capped month never reaches the model; /status names what answers", async () => {
  const r = aiRig(() => says("hi"), { env: { MONTHLY_CAP_TOKENS: "10" } });
  assert.equal((await handleProxy(chatRequest(), r.env, r.deps)).status, 429);
  assert.equal(r.runs.length, 0);
  const ok = aiRig(() => says("hi"));
  const status = await (await handleProxy(new Request("https://proxy.example/status"), ok.env, ok.deps)).json();
  assert.deepEqual(status, { available: true, model: MODEL, served_by: SERVED });
});

test("a stalled run gets one second try, and the first answer wins; a quick run gets none", async () => {
  let n = 0;
  const stalled = aiRig(() => (++n === 1 ? new Promise(() => undefined) : says("second", { total_tokens: 1500 })), { extra: { hedgeMs: 10, timeoutMs: 1000 } });
  const res = await handleProxy(chatRequest(), stalled.env, stalled.deps);
  assert.equal((await res.json()).choices[0].message.content, "second");
  assert.equal(stalled.runs.length, 2);
  assert.equal(await stalled.store.getSpend("2026-11"), 3000, "both runs are counted");
  const quick = aiRig(() => says("hi"), { extra: { hedgeMs: 10 } });
  await handleProxy(chatRequest(), quick.env, quick.deps);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(quick.runs.length, 1);
});

test("a failure is reported at once, or after the second try when that is still running", async () => {
  const fast = aiRig(() => Promise.reject(new Error("5007")), { extra: { hedgeMs: 10 } });
  assert.equal((await handleProxy(chatRequest(), fast.env, fast.deps)).status, 502);
  assert.equal(fast.runs.length, 1);
  let n = 0;
  const late = aiRig(() => (++n === 1 ? new Promise((_r, reject) => setTimeout(() => reject(new Error("3040")), 30)) : new Promise((r) => setTimeout(() => r(says("ok")), 60))), { extra: { hedgeMs: 10 } });
  assert.equal((await handleProxy(chatRequest(), late.env, late.deps)).status, 200);
});

// ---- neurons: one connection's share ------------------------------------------------------------

// chatBody() reserves 18 estimated input tokens and 2048 output tokens: 57 neurons.
const RESERVED = 57;

/** @param {Record<string, any>} usage @param {string} cap How many of `n` calls from one connection get an answer. */
async function answered(usage, cap, n, over = {}) {
  const r = aiRig(() => says("hi", usage), { ...over, env: { IP_DAILY_CAP_NEURONS: cap, ...over.env } });
  for (let i = 0; i < n; i++) {
    await handleProxy(chatRequest(), r.env, r.deps);
  }
  return r.runs.length;
}

test("a connection's budget is in neurons, reserved before the run from the estimated input and max_tokens", async () => {
  assert.equal(await answered({}, String(RESERVED), 1), 1);
  const r = aiRig(() => says("hi"), { env: { IP_DAILY_CAP_NEURONS: String(RESERVED - 1), IP_DAILY_CAP_TOKENS: "1000000" } });
  const res = await handleProxy(chatRequest(), r.env, r.deps);
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, "client_daily_capped");
  assert.equal(r.runs.length, 0);
});

test("the reservation is settled to the answer's neurons, up or down", async () => {
  // Used 0, 10, 20, 30, 40 leave room for 57 in 100; 50 does not.
  assert.equal(await answered({ neurons: 10 }, "100", 8), 5);
  assert.equal(await answered({ neurons: 500 }, "200", 3), 1);
});

test("without usage.neurons the tokens are priced at the model's rates, and usage.neurons wins when both are there", async () => {
  // 1,000 in and 1,000 out: 9.091 + 27.273, rounded up to 37.
  const tokens = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
  assert.equal(await answered(tokens, String(37 + RESERVED), 2), 2);
  assert.equal(await answered(tokens, String(36 + RESERVED), 2), 1);
  assert.equal(await answered({ ...tokens, neurons: 1.2 }, String(2 + RESERVED), 2), 2);
});

test("an answer that reports no usage keeps its reservation", async () => {
  assert.equal(await answered({}, String(2 * RESERVED - 1), 2), 1);
});

test("a second try doubles the settled neurons", async () => {
  for (const [cap, status] of /** @type {const} */ ([[20 + RESERVED, 200], [19 + RESERVED, 429]])) {
    let n = 0;
    const r = aiRig(() => (++n === 1 ? new Promise(() => undefined) : says("second", { neurons: 10 })), { env: { IP_DAILY_CAP_NEURONS: String(cap) }, extra: { hedgeMs: 10, timeoutMs: 1000 } });
    await handleProxy(chatRequest(), r.env, r.deps);
    assert.equal((await handleProxy(chatRequest(), r.env, { ...r.deps, hedgeMs: 500 })).status, status);
  }
});

test("by default a connection gets 2,500 neurons: eleven questions of about 220, each four calls, are not refused early", async () => {
  const r = aiRig(() => says("hi", { neurons: 55 }));
  const body = chatBody({ messages: [{ role: "user", content: "x".repeat(8000) }] });
  for (let i = 0; i < 44; i++) {
    // A new minute now and then, so that the rate limit plays no part.
    r.clk.t = new Date(r.clk.t.getTime() + 5000);
    assert.equal((await handleProxy(chatRequest(body), r.env, r.deps)).status, 200, `call ${i}`);
  }
  assert.equal((await (await handleProxy(chatRequest(body), r.env, r.deps)).json()).error, "client_daily_capped");
});

// ---- neurons: everybody's day -------------------------------------------------------------------

/** @param {ReturnType<typeof aiRig>} r What /status says now. */
const availability = async (r) => (await handleProxy(new Request("https://proxy.example/status"), r.env, r.deps)).json();
const SPENT = { available: false, reason: "daily_capped", model: MODEL, served_by: SERVED };

/** @param {ReturnType<typeof aiRig>} r The day is spent: nobody's request reaches the model, until 00:00 UTC. */
async function assertSpentUntilMidnight(r) {
  const before = r.runs.length;
  assert.deepEqual(await availability(r), SPENT);
  const res = await handleProxy(chatRequest(chatBody(), { ip: "198.51.100.200" }), r.env, r.deps);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), String(11 * 3600 + 59 * 60 + 30));
  assert.equal((await res.json()).error, "default_inference_daily_capped");
  assert.equal(r.runs.length, before);
  r.clk.t = new Date("2026-11-19T23:59:59Z");
  assert.deepEqual(await availability(r), SPENT);
  r.clk.t = new Date("2026-11-20T00:00:00Z");
  assert.equal((await availability(r)).available, true);
}

test("once everybody's settled neurons reach the day's 10,000, /status says so and the model is not called", async () => {
  let neurons = 9999;
  const r = aiRig(() => says("hi", { neurons }));
  await handleProxy(chatRequest(), r.env, r.deps);
  assert.equal((await availability(r)).available, true);
  neurons = 1;
  await handleProxy(chatRequest(chatBody(), { ip: "198.51.100.1" }), r.env, r.deps);
  await assertSpentUntilMidnight(r);
});

test("DAILY_CAP_NEURONS sets the shared limit (a paid plan can raise it)", async () => {
  const r = aiRig(() => says("hi", { neurons: 10_000 }), { env: { DAILY_CAP_NEURONS: "100000" } });
  await handleProxy(chatRequest(), r.env, r.deps);
  assert.equal((await availability(r)).available, true);
});

test("after Cloudflare says the allowance is used up, the model is not asked again until 00:00 UTC", async () => {
  const r = aiRig(() => {
    throw new Error("4006: you have used up your daily free allocation of 10,000 neurons");
  });
  await handleProxy(chatRequest(), r.env, r.deps);
  await assertSpentUntilMidnight(r);
});

test("an id that only contains the code's digits is not read as a used-up day", async () => {
  const r = aiRig(() => {
    throw new Error("5007: No such model (request 1b9d6bcd-3036-4006-9b2d-ab8dfbbd4bed)");
  });
  assert.equal((await handleProxy(chatRequest(), r.env, r.deps)).status, 502);
  assert.equal((await availability(r)).available, true);
});

test("a store that cannot read the day's count fails closed", async () => {
  const r = aiRig(() => says("hi"));
  const read = r.store.getSpend.bind(r.store);
  r.store.getSpend = async (/** @type {string} */ key) => {
    if (key.startsWith("neurons:")) {
      throw new Error("down");
    }
    return read(key);
  };
  const real = console.error;
  console.error = () => undefined;
  try {
    assert.equal((await handleProxy(chatRequest(), r.env, r.deps)).status, 503);
    assert.equal((await handleProxy(new Request("https://proxy.example/status"), r.env, r.deps)).status, 503);
    assert.equal(r.runs.length, 0);
  } finally {
    console.error = real;
  }
});
