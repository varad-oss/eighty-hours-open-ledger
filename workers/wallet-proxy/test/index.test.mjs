import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { ProxyState } from "../src/index.js";
import { KEY, WALLET, MODEL, baseEnv, fakeUpstream, chatBody, chatRequest } from "./helpers/setup.mjs";

class FakeDoStorage {
  map = new Map();
  async get(key) {
    return structuredClone(this.map.get(key));
  }
  async put(keyOrEntries, value) {
    if (typeof keyOrEntries === "string") {
      this.map.set(keyOrEntries, structuredClone(value));
    } else {
      for (const [k, v] of Object.entries(keyOrEntries)) {
        this.map.set(k, structuredClone(v));
      }
    }
  }
  async delete(keys) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.map.delete(k);
    }
  }
  async list({ prefix = "" } = {}) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
}

/** A fake Durable Object namespace that routes every name to one ProxyState. */
function namespace(storage = new FakeDoStorage()) {
  const object = new ProxyState({ storage }, {});
  const names = [];
  return {
    names,
    storage,
    idFromName(name) {
      names.push(name);
      return name;
    },
    get() {
      return { fetch: (request) => object.fetch(request) };
    },
  };
}

function envWith(ns, over = {}) {
  return { ...baseEnv(over), PROXY_STATE: ns };
}

test("the Worker proxies a chat request through the Durable Object store", async () => {
  const upstream = fakeUpstream();
  const real = globalThis.fetch;
  globalThis.fetch = upstream.fetch;
  try {
    const ns = namespace();
    const res = await worker.fetch(chatRequest(), envWith(ns));
    assert.equal(res.status, 200);
    assert.equal(upstream.calls.length, 1);
    assert.equal(upstream.calls[0].headers.get("authorization"), `Bearer ${KEY}`);
    assert.deepEqual(ns.names, ["global"].concat(ns.names.slice(1)), "one object holds the counters");
    assert.ok([...ns.storage.map.keys()].some((k) => k.startsWith("spend:")));
    assert.ok([...ns.storage.map.keys()].some((k) => k.startsWith("rate:")));
  } finally {
    globalThis.fetch = real;
  }
});

test("the cap holds across Worker invocations because the counters live in the Durable Object", async () => {
  const upstream = fakeUpstream();
  const real = globalThis.fetch;
  globalThis.fetch = upstream.fetch;
  try {
    const ns = namespace();
    const env = envWith(ns, { MONTHLY_CAP_TOKENS: "600" });
    // estimate = 200 (a 400-byte messages array, halved) + 400 = 600: the whole month in one request
    const wrapper = JSON.stringify([{ role: "user", content: "" }]).length;
    const body = chatBody({ messages: [{ role: "user", content: "x".repeat(400 - wrapper) }], max_tokens: 400 });
    assert.equal((await worker.fetch(chatRequest(body), env)).status, 200);
    const res = await worker.fetch(chatRequest(body), env);
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, "default_inference_capped");
    assert.equal(upstream.calls.length, 1);
    const status = await worker.fetch(new Request("https://proxy.example/status"), env);
    assert.deepEqual(await status.json(), { available: false, reason: "capped", model: MODEL });
  } finally {
    globalThis.fetch = real;
  }
});

test("without the Durable Object binding the Worker fails closed (503), still answers OPTIONS, and never forwards", async () => {
  const upstream = fakeUpstream();
  const real = globalThis.fetch;
  globalThis.fetch = upstream.fetch;
  try {
    const res = await worker.fetch(chatRequest(), baseEnv());
    assert.equal(res.status, 503);
    assert.equal(upstream.calls.length, 0);
    const pre = await worker.fetch(new Request("https://proxy.example/v1/chat/completions", { method: "OPTIONS", headers: { origin: WALLET } }), baseEnv());
    assert.equal(pre.status, 204);
  } finally {
    globalThis.fetch = real;
  }
});

test("ProxyState rejects anything but a known store operation", async () => {
  const object = new ProxyState({ storage: new FakeDoStorage() }, {});
  const call = (method, path, body) => object.fetch(new Request(`https://state.internal${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }));
  assert.equal((await call("GET", "/store")).status, 405);
  assert.equal((await call("POST", "/other", {})).status, 404);
  assert.equal((await call("POST", "/store", { op: "constructor", args: [] })).status, 400);
  assert.equal((await call("POST", "/store", { op: "reserveSpend", args: "x" })).status, 400);
  const res = await call("POST", "/store", { op: "reserveSpend", args: ["2026-11", 5, 10] });
  assert.deepEqual(await res.json(), { result: true });
  const bad = await call("POST", "/store", { op: "reserveSpend", args: ["2026-11", -5, 10] });
  assert.equal(bad.status, 400);
});

test("ProxyState addSpend and incrRate work through RemoteStore", async () => {
  const { RemoteStore } = await import("../src/store.js");
  const ns = namespace();
  const store = new RemoteStore(ns.get(ns.idFromName("global")));
  await store.addSpend("2026-11", 40);
  assert.equal(await store.getSpend("2026-11"), 40);
  assert.equal(await store.reserveSpend("2026-11", 30, 100), true);
  assert.equal(await store.reserveSpend("2026-11", 31, 100), false);
  assert.equal(await store.incrRate("1.2.3.4", 60), 1);
  assert.equal(await store.incrRate("1.2.3.4", 60), 2);
  await assert.rejects(store.addSpend("2026-11", -1), /400/);
  assert.equal(await store.reserveClient("2026-11-19", "1.2.3.4", 80, 100), true);
  assert.equal(await store.reserveClient("2026-11-19", "1.2.3.4", 80, 100), false);
  await store.releaseClient("2026-11-19", "1.2.3.4", 80);
  await store.addClient("2026-11-19", "1.2.3.4", 100);
  assert.equal(await store.reserveClient("2026-11-19", "1.2.3.4", 1, 100), false);
});
