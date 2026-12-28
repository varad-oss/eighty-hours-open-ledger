import { test, mock } from "node:test";
import assert from "node:assert/strict";
import worker, { IssuerLog, normalizeClientIp } from "../src/index.js";
import { FakeDoStorage } from "./helpers/fake-do.mjs";
import { issuerConfig, issueRequest, issueBody, world, WALLET_ORIGIN } from "./helpers/setup.mjs";

/** Split an issuer config into the Worker's public JSON config and its two secrets. */
async function envFor(over = {}) {
  const { privateJwk, codes, ...config } = await issuerConfig("northgate", over);
  let reads = 0;
  const env = {
    get ISSUER_CONFIG() {
      reads += 1;
      return JSON.stringify(config);
    },
    ISSUER_PRIVATE_JWK: JSON.stringify(privateJwk),
    ISSUER_CODES: JSON.stringify(codes),
  };
  return { env, reads: () => reads, privateJwk, config, codes };
}

/** Run `fn` with console.error captured; returns the logged lines. */
async function captureErrors(fn) {
  const lines = [];
  const spy = mock.method(console, "error", (...args) => lines.push(args.map(String).join(" ")));
  try {
    await fn();
  } finally {
    spy.mock.restore();
  }
  return lines;
}

const keysRequest = () => new Request("https://issuer.example/.well-known/attest-keys.json");
const withIp = (body, ip) => {
  const req = issueRequest(body);
  if (ip !== null) {
    req.headers.set("cf-connecting-ip", ip);
  }
  return req;
};

test("IssuerLog builds the handler from the config and the secrets, parsed once", async () => {
  const { env, reads } = await envFor();
  const log = new IssuerLog({ storage: new FakeDoStorage() }, env);
  const keys = await log.fetch(withIp(issueBody(), "203.0.113.7"));
  assert.equal(keys.status, 200);
  assert.equal((await keys.json()).bundle.attestation.hours, 24);
  const again = await log.fetch(keysRequest());
  assert.equal((await again.json()).ein, "99-0000001");
  assert.equal(reads(), 1, "ISSUER_CONFIG is parsed once");
});

test("state lives in the Durable Object storage: a new IssuerLog repeats the same bundle", async () => {
  const { env } = await envFor();
  const storage = new FakeDoStorage();
  const first = await (await new IssuerLog({ storage }, env).fetch(withIp(issueBody(), "203.0.113.7"))).json();
  const second = await (await new IssuerLog({ storage }, env).fetch(withIp(issueBody(), "203.0.113.7"))).json();
  assert.equal(second.bundle.sig, first.bundle.sig);
  assert.equal(second.bundle.log.size, 1);
  assert.equal([...storage.map.keys()].filter((k) => k.startsWith("leaf:")).length, 1);
});

test("the codes come from the ISSUER_CODES secret only, never from the config", async () => {
  const { env, config } = await envFor();
  const withCodesInConfig = { ...env, ISSUER_CONFIG: JSON.stringify({ ...config, codes: { "NG-0001": "0000" } }), ISSUER_CODES: JSON.stringify({ "NG-0001": "5555" }) };
  const log = new IssuerLog({ storage: new FakeDoStorage() }, withCodesInConfig);
  assert.equal((await log.fetch(withIp(issueBody({ code: "0000" }), "203.0.113.7"))).status, 403);
  assert.equal((await log.fetch(withIp(issueBody({ code: "5555" }), "203.0.113.8"))).status, 200);
});

test("every missing or malformed variable is a clear 500 with CORS headers and a fixed log line", async () => {
  const { env, config } = await envFor();
  const secretText = "SUPER-SECRET-VALUE-do-not-log";
  const cases = [
    ["ISSUER_CONFIG missing", { ...env, ISSUER_CONFIG: undefined }, "issuer: ISSUER_CONFIG missing or not a JSON object"],
    ["ISSUER_CONFIG not JSON", { ...env, ISSUER_CONFIG: `{${secretText}` }, "issuer: ISSUER_CONFIG missing or not a JSON object"],
    ["ISSUER_CONFIG placeholder", { ...env, ISSUER_CONFIG: "REPLACE_AT_DEPLOY_TIME_NOT_JSON" }, "issuer: ISSUER_CONFIG missing or not a JSON object"],
    ["ISSUER_CONFIG array", { ...env, ISSUER_CONFIG: "[]" }, "issuer: ISSUER_CONFIG missing or not a JSON object"],
    ["ISSUER_PRIVATE_JWK missing", { ...env, ISSUER_PRIVATE_JWK: undefined }, "issuer: ISSUER_PRIVATE_JWK missing or not JSON"],
    ["ISSUER_PRIVATE_JWK not JSON", { ...env, ISSUER_PRIVATE_JWK: `nope ${secretText}` }, "issuer: ISSUER_PRIVATE_JWK missing or not JSON"],
    ["ISSUER_CODES missing", { ...env, ISSUER_CODES: undefined }, "issuer: ISSUER_CODES missing or not JSON"],
    ["ISSUER_CODES not JSON", { ...env, ISSUER_CODES: `4821 ${secretText}` }, "issuer: ISSUER_CODES missing or not JSON"],
    ["config fails validation", { ...env, ISSUER_CONFIG: JSON.stringify({ ...config, roster: { "NG-1": { activity_type: secretText, display_name: secretText } } }) }, "issuer: ISSUER_CONFIG failed validation"],
  ];
  for (const [label, brokenEnv, line] of cases) {
    const log = new IssuerLog({ storage: new FakeDoStorage() }, brokenEnv);
    let res;
    const logged = await captureErrors(async () => {
      res = await log.fetch(new Request("https://issuer.example/.well-known/attest-keys.json", { headers: { origin: WALLET_ORIGIN } }));
    });
    assert.equal(res.status, 500, label);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { error: "internal" }, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", label);
    assert.equal(res.headers.get("access-control-allow-origin"), "*", `${label}: a public route answers *, so the browser can read the 500`);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS", label);
    assert.ok(logged.includes(line), `${label}: logged ${JSON.stringify(logged)}`);
    assert.equal(logged.some((l) => l.includes(secretText)), false, `${label}: no value is logged`);
    assert.equal(text.includes(secretText), false, label);
  }
});

test("a configuration failure on /issue echoes an allowed Origin; a disallowed one gets no ACAO", async () => {
  const { env } = await envFor();
  const broken = { ...env, ISSUER_PRIVATE_JWK: undefined };
  const log = new IssuerLog({ storage: new FakeDoStorage() }, broken);
  await captureErrors(async () => {
    const ok = await log.fetch(issueRequest(issueBody()));
    assert.equal(ok.status, 500);
    assert.equal(ok.headers.get("access-control-allow-origin"), WALLET_ORIGIN);
    assert.equal(ok.headers.get("vary"), "Origin");
    const evil = await log.fetch(issueRequest(issueBody(), { origin: "https://evil.example" }));
    assert.equal(evil.status, 500);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
  });
});

test("a private key that does not match the published key is a 500, not a signer", async () => {
  const w = await world();
  const { env } = await envFor();
  const forged = { ...JSON.parse(env.ISSUER_PRIVATE_JWK), d: w.issuers.riverside.privateJwk.d };
  const log = new IssuerLog({ storage: new FakeDoStorage() }, { ...env, ISSUER_PRIVATE_JWK: JSON.stringify(forged) });
  let res;
  const logged = await captureErrors(async () => {
    res = await log.fetch(issueRequest(issueBody()));
  });
  assert.equal(res.status, 500);
  assert.ok(logged.includes("issuer: ISSUER_PRIVATE_JWK does not match the published key"), JSON.stringify(logged));
});

test("lockouts are per client: CF-Connecting-IP is the client, IPv6 groups by /64, X-Forwarded-For is ignored", async () => {
  const { env } = await envFor();
  const log = new IssuerLog({ storage: new FakeDoStorage() }, env);
  for (let i = 0; i < 5; i++) {
    const req = withIp(issueBody({ code: `000${i}` }), `2001:db8:0:1:${i}:aaaa:bbbb:cccc`);
    req.headers.set("x-forwarded-for", `198.51.100.${i}`);
    assert.equal((await log.fetch(req)).status, 403);
  }
  const sameNet = withIp(issueBody(), "2001:db8:0:1:ffff:1:2:3");
  assert.equal((await log.fetch(sameNet)).status, 429, "another address in the same /64 is the same client");
  const spoof = withIp(issueBody(), "198.51.100.77");
  spoof.headers.set("x-forwarded-for", "2001:db8:0:1::1");
  assert.equal((await log.fetch(spoof)).status, 200, "X-Forwarded-For does not matter; the other client is served");
});

test("a missing CF-Connecting-IP is logged with a fixed line and the client is 'unknown'", async () => {
  const { env } = await envFor();
  const storage = new FakeDoStorage();
  const log = new IssuerLog({ storage }, env);
  let res;
  const logged = await captureErrors(async () => {
    res = await log.fetch(withIp(issueBody({ code: "0000" }), null));
  });
  assert.equal(res.status, 403);
  assert.deepEqual(logged, ["issuer: CF-Connecting-IP missing"]);
  assert.ok(storage.map.has("attempts:NG-0001|unknown"));
});

test("normalizeClientIp: IPv4, IPv6 /64 grouping (compressed and expanded) and IPv4-mapped", () => {
  assert.equal(normalizeClientIp("203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeClientIp(" 203.0.113.7 "), "203.0.113.7");
  assert.equal(normalizeClientIp("2001:db8:0:1:2:3:4:5"), "2001:db8:0:1::");
  assert.equal(normalizeClientIp("2001:0DB8:0000:0001:ffff:ffff:ffff:ffff"), "2001:db8:0:1::");
  assert.equal(normalizeClientIp("2001:db8:0:1::5"), "2001:db8:0:1::");
  assert.equal(normalizeClientIp("2001:db8::1"), "2001:db8:0:0::");
  assert.equal(normalizeClientIp("2001:db8:0:0:0:0:0:1"), normalizeClientIp("2001:db8::1"));
  assert.equal(normalizeClientIp("::1"), "0:0:0:0::");
  assert.equal(normalizeClientIp("::"), "0:0:0:0::");
  assert.equal(normalizeClientIp("fe80::1%eth0"), "fe80:0:0:0::");
  assert.equal(normalizeClientIp("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeClientIp("0:0:0:0:0:ffff:cb00:7107"), "203.0.113.7");
  assert.equal(normalizeClientIp("::ffff:cb00:7107"), "203.0.113.7");
  assert.equal(normalizeClientIp("64:ff9b::203.0.113.7"), "64:ff9b:0:0::");
  for (const bad of [null, undefined, "", "unknown", "1.2.3", "256.1.1.1", "1.2.3.4.5", "2001:db8::1::2", "2001:db8:0:1:2:3:4:5:6", "12345::1", "g::1", "1:2:3:4:5:6:7:", "evil|x", "1.2.3.4/32"]) {
    assert.equal(normalizeClientIp(bad), "unknown", String(bad));
  }
});

test("the Worker forwards every request to the one Durable Object", async () => {
  const { env } = await envFor();
  const log = new IssuerLog({ storage: new FakeDoStorage() }, env);
  const names = [];
  const namespace = {
    idFromName: (name) => {
      names.push(name);
      return { name };
    },
    get: () => ({ fetch: (request) => log.fetch(request) }),
  };
  const res = await worker.fetch(withIp(issueBody(), "203.0.113.7"), { ISSUER_LOG: namespace });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), WALLET_ORIGIN);
  await worker.fetch(keysRequest(), { ISSUER_LOG: namespace });
  assert.deepEqual(names, ["log", "log"]);
});

test("a Worker without its Durable Object binding is a 500 with the standard headers", async () => {
  let res;
  const logged = await captureErrors(async () => {
    res = await worker.fetch(keysRequest(), {});
  });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "internal" });
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(logged, ["issuer: ISSUER_LOG binding missing"]);
});

/** Issue once, then read the debug route, through one IssuerLog with these settings. */
async function debugStatus({ configOrigin, debug, flag }) {
  const { env } = await envFor({ origin: configOrigin, debug });
  if (flag !== undefined) {
    Object.defineProperty(env, "ISSUER_LOCAL_DEBUG", { value: flag, enumerable: true });
  }
  const log = new IssuerLog({ storage: new FakeDoStorage() }, env);
  assert.equal((await log.fetch(withIp(issueBody(), "203.0.113.7"))).status, 200);
  const res = await log.fetch(new Request("https://issuer.example/debug/last-request", { headers: { origin: WALLET_ORIGIN } }));
  return res.status;
}

test("debug: the Worker never serves /debug/last-request from the config alone (one global last request would show a visitor another's)", async () => {
  assert.equal(await debugStatus({ configOrigin: "https://issuer.example", debug: true }), 404);
  assert.equal(await debugStatus({ configOrigin: "http://127.0.0.1:8082", debug: true }), 404);
});

test("debug: the local-only flag works only with a loopback origin and a config that asks for it", async () => {
  assert.equal(await debugStatus({ configOrigin: "http://127.0.0.1:8082", debug: true, flag: "local-only" }), 200);
  assert.equal(await debugStatus({ configOrigin: "http://localhost:8082", debug: true, flag: "local-only" }), 200);
  assert.equal(await debugStatus({ configOrigin: "https://issuer.example", debug: true, flag: "local-only" }), 404, "a hosted origin never serves it");
  assert.equal(await debugStatus({ configOrigin: "http://127.0.0.1:8082", debug: false, flag: "local-only" }), 404);
  assert.equal(await debugStatus({ configOrigin: "http://127.0.0.1:8082", debug: true, flag: "1" }), 404, "only the exact flag");
});

test("ISSUER_LOG_NAME chooses which log is served, so a demo can start again with an empty one; default \"log\"", async () => {
  /** @type {string[]} */
  const names = [];
  const namespace = { idFromName: (/** @type {string} */ name) => names.push(name), get: () => ({ fetch: async () => new Response("{}") }) };
  await worker.fetch(keysRequest(), { ISSUER_LOG: namespace });
  await worker.fetch(keysRequest(), { ISSUER_LOG: namespace, ISSUER_LOG_NAME: "log-2" });
  assert.deepEqual(names, ["log", "log-2"]);
});
