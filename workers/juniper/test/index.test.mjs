import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { JuniperState, normalizeClientIp } from "../src/index.js";
import { CALLER_ORIGIN, FORM_HASH, juniperConfig, mcpRequest, rpc, toolJson, checkStandardHeaders } from "./helpers/setup.mjs";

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
}

/** Split a config into the Worker's public JSON variable and its private-key secret. */
async function envFor(over = {}) {
  const { privateJwk, ...config } = await juniperConfig(over);
  return { env: { JUNIPER_CONFIG: JSON.stringify(config), JUNIPER_PRIVATE_JWK: JSON.stringify(privateJwk) }, privateJwk, config };
}

/** Capture console.error lines while running `fn`. */
async function captureErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

function withIp(request, ip) {
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", ip);
  return new Request(request, { headers });
}

test("JuniperState builds the handler from the config and the secret, and answers tools/list", async () => {
  const { env } = await envFor();
  const object = new JuniperState({ storage: new FakeDoStorage() }, env);
  const res = await object.fetch(withIp(mcpRequest(rpc("tools/list", {})), "203.0.113.7"));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.tools.length, 2);
});

test("the receipt counter lives in the Durable Object storage and is the only key", async () => {
  const { env } = await envFor();
  const storage = new FakeDoStorage();
  const call = () => new JuniperState({ storage }, env).fetch(withIp(mcpRequest(rpc("tools/call", { name: "submit_verification", arguments: { form_hash: FORM_HASH, attestation_hashes: [] } })), "203.0.113.7"));
  await call();
  await call();
  assert.deepEqual([...storage.map.entries()], [["receipts", 2]]);
});

test("the Worker forwards every request to the one Durable Object", async () => {
  const { env } = await envFor();
  const object = new JuniperState({ storage: new FakeDoStorage() }, env);
  const names = [];
  const namespace = {
    idFromName: (name) => {
      names.push(name);
      return { name };
    },
    get: () => ({ fetch: (request) => object.fetch(request) }),
  };
  const res = await worker.fetch(withIp(mcpRequest(rpc("initialize", {})), "203.0.113.7"), { ...env, JUNIPER_STATE: namespace });
  assert.equal(res.status, 200);
  assert.deepEqual(names, ["state"]);
});

test("the client id comes from CF-Connecting-IP only; X-Forwarded-For is ignored", async () => {
  const { env } = await envFor();
  const object = new JuniperState({ storage: new FakeDoStorage() }, env);
  const statuses = [];
  for (let i = 0; i < 31; i++) {
    const req = mcpRequest(rpc("tools/list", {}));
    req.headers.set("cf-connecting-ip", "203.0.113.7");
    req.headers.set("x-forwarded-for", `10.9.9.${i}`);
    statuses.push((await object.fetch(req)).status);
  }
  assert.equal(statuses.filter((s) => s === 200).length, 30);
  assert.equal(statuses[30], 429);
  const other = await object.fetch(withIp(mcpRequest(rpc("tools/list", {})), "198.51.100.9"));
  assert.equal(other.status, 200);
});

test("normalizeClientIp keeps IPv4, maps IPv4-in-IPv6 and truncates IPv6 to its /64", () => {
  assert.equal(normalizeClientIp("203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeClientIp("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeClientIp("2001:db8:0:1:aaaa:bbbb:cccc:dddd"), "2001:db8:0:1::");
  assert.equal(normalizeClientIp("2001:db8:0:1::5"), "2001:db8:0:1::");
  assert.equal(normalizeClientIp("not an address"), "unknown");
  assert.equal(normalizeClientIp(null), "unknown");
});

test("a missing private key is a 500 with CORS headers and a fixed log line", async () => {
  const { env, privateJwk } = await envFor();
  const lines = await captureErrors(async () => {
    const object = new JuniperState({ storage: new FakeDoStorage() }, { JUNIPER_CONFIG: env.JUNIPER_CONFIG });
    const res = await object.fetch(withIp(mcpRequest(rpc("tools/list", {})), "203.0.113.7"));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "internal" });
    checkStandardHeaders(res, assert.equal);
    assert.equal(res.headers.get("access-control-allow-origin"), CALLER_ORIGIN);
  });
  assert.deepEqual(lines, ["juniper: JUNIPER_PRIVATE_JWK missing or not JSON"]);
  assert.equal(lines.join().includes(privateJwk.d), false);
});

test("a missing or unparsable config is a 500 with the standard headers, even through the Worker", async () => {
  const lines = await captureErrors(async () => {
    for (const env of [{}, { JUNIPER_CONFIG: "REPLACE_AT_DEPLOY_TIME_NOT_JSON" }, { JUNIPER_CONFIG: "[1]" }]) {
      const object = new JuniperState({ storage: new FakeDoStorage() }, env);
      const res = await object.fetch(mcpRequest(rpc("tools/list", {})));
      assert.equal(res.status, 500);
      checkStandardHeaders(res, assert.equal);
      assert.deepEqual(await res.json(), { error: "internal" });
    }
  });
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => l === "juniper: JUNIPER_CONFIG missing or not a JSON object"));
});

test("the Worker answers 500 with CORS headers when the Durable Object binding is missing", async () => {
  const { env } = await envFor();
  const lines = await captureErrors(async () => {
    const res = await worker.fetch(mcpRequest(rpc("tools/list", {})), env);
    assert.equal(res.status, 500);
    checkStandardHeaders(res, assert.equal);
    assert.equal(res.headers.get("access-control-allow-origin"), CALLER_ORIGIN);
  });
  assert.deepEqual(lines, ["juniper: JUNIPER_STATE binding missing"]);
});

test("a malformed config is a 500 naming only the step, never a value", async () => {
  const { env, privateJwk } = await envFor({ seeded: { "bad-ref": { income_monthly: 0, exemption_on_file: null } } });
  const lines = await captureErrors(async () => {
    const object = new JuniperState({ storage: new FakeDoStorage() }, env);
    const res = await object.fetch(withIp(mcpRequest(rpc("tools/list", {})), "203.0.113.7"));
    assert.equal(res.status, 500);
    checkStandardHeaders(res, assert.equal);
  });
  assert.deepEqual(lines, ["juniper: JUNIPER_CONFIG failed validation"]);
  assert.equal(lines.join().includes(privateJwk.d), false);
});

test("a private key that does not match the published key is a 500 with a fixed log line", async () => {
  const { generateKeyPair } = await import("@ohl/ledger/crypto");
  const other = await generateKeyPair();
  const { env, privateJwk } = await envFor();
  const lines = await captureErrors(async () => {
    const object = new JuniperState({ storage: new FakeDoStorage() }, { ...env, JUNIPER_PRIVATE_JWK: JSON.stringify(other.privateJwk) });
    const res = await object.fetch(withIp(mcpRequest(rpc("tools/list", {})), "203.0.113.7"));
    assert.equal(res.status, 500);
    checkStandardHeaders(res, assert.equal);
    assert.equal(res.headers.get("access-control-allow-origin"), CALLER_ORIGIN);
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "juniper: JUNIPER_PRIVATE_JWK does not match the published key");
  assert.equal(lines.join().includes(privateJwk.d), false);
  assert.equal(lines.join().includes(other.privateJwk.d), false);
});

test("end to end through the Worker: Maria's lookup and a verifiable receipt", async () => {
  const { env, config } = await envFor();
  const object = new JuniperState({ storage: new FakeDoStorage() }, env);
  const namespace = { idFromName: (n) => n, get: () => ({ fetch: (r) => object.fetch(r) }) };
  const full = { ...env, JUNIPER_STATE: namespace };
  const lookup = await worker.fetch(withIp(mcpRequest(rpc("tools/call", { name: "state_records_lookup", arguments: { case_ref: "JNP-2026-0041873" } })), "203.0.113.7"), full);
  assert.equal(toolJson(await lookup.json()).income_monthly, 0);
  const submit = await worker.fetch(withIp(mcpRequest(rpc("tools/call", { name: "submit_verification", arguments: { form_hash: FORM_HASH, attestation_hashes: [] } })), "203.0.113.7"), full);
  const signed = toolJson(await submit.json());
  assert.equal(signed.receipt.v, "receipt.v1");
  assert.equal(config.publicJwk.crv, "Ed25519");
});
