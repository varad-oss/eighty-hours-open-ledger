import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { verifyAttestationSignature } from "@ohl/ledger/attest";
import { generateKeyPair } from "@ohl/ledger/crypto";
import { clientIdOf, isServedPath, startSite } from "../dev-world.mjs";

const WALLET = "http://localhost:8080";
const COMMITMENT = "ab".repeat(32);
const PERIOD = { start: "2026-10-01", end: "2026-10-31" };

/**
 * Make a small static site folder with a manifest, a page and a pantry sub-page.
 *
 * @returns {Promise<string>} The folder.
 */
async function makeSiteDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-world-"));
  await mkdir(path.join(dir, "northgate"));
  await writeFile(
    path.join(dir, "agent-manifest.json"),
    JSON.stringify({ networks: [{ name: "x", hocon: "./x.network.json" }], linking: { protocol: "nsdeploy-link/v1" } }),
  );
  await writeFile(path.join(dir, "x.network.json"), "{}");
  await writeFile(path.join(dir, "index.html"), "<h1>home</h1>");
  // Files a site folder holds that hosting must not publish.
  await mkdir(path.join(dir, "issuer"));
  await mkdir(path.join(dir, "tests"));
  await mkdir(path.join(dir, "node_modules"));
  await mkdir(path.join(dir, ".well-known"));
  await writeFile(path.join(dir, "issuer", "northgate.config.json"), '{"roster":{"someone":1}}');
  await writeFile(path.join(dir, "tests", "a.test.mjs"), "export {};");
  await writeFile(path.join(dir, "node_modules", "m.js"), "export {};");
  await writeFile(path.join(dir, "package.json"), "{}");
  await writeFile(path.join(dir, "README.md"), "# notes");
  await writeFile(path.join(dir, ".env"), "SECRET=1");
  await writeFile(path.join(dir, "x.hocon"), "{}");
  await writeFile(path.join(dir, ".well-known", "nsdeploy.json"), "{}");
  await writeFile(path.join(dir, "northgate", "index.html"), "<h1>northgate page</h1>");
  return dir;
}

/**
 * A full issuer config (with secrets) for tests, over a fresh key pair.
 *
 * @param {string} basePath - Where the issuer is mounted.
 * @param {string} rosterId - The one roster member.
 * @param {string} code - That member's code.
 * @returns {Promise<any>} The config.
 */
async function issuerConfig(basePath, rosterId, code) {
  const keys = await generateKeyPair();
  return {
    origin: "http://127.0.0.1:1",
    network: `net${basePath.replace("/", "-")}`,
    ein: basePath === "/northgate" ? "99-1000001" : "99-1000002",
    ...keys,
    logId: `ohl${basePath.replace("/", "-")}`,
    roster: { [rosterId]: { activity_type: "community_service", hours_by_period: { "2026-10": 12 } } },
    capacityByPeriod: { "2026-10": 100 },
    pointOfContact: { name: "Pat Example", phone: "555-0100" },
    vouchers: [],
    allowedOrigins: [WALLET],
    basePath,
    codes: { [rosterId]: code },
  };
}

/**
 * POST /issue to a mounted issuer.
 *
 * @param {string} origin - The site origin.
 * @param {string} basePath - The issuer's base path.
 * @param {Record<string, unknown>} body - Fields merged over a valid body.
 * @param {string | null} [from] - The Origin header (the wallet by default; null for none).
 * @returns {Promise<Response>} The response.
 */
function postIssue(origin, basePath, body, from = WALLET) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" };
  if (from !== null) {
    headers.origin = from;
  }
  return fetch(`${origin}${basePath}/issue`, {
    method: "POST",
    headers,
    body: JSON.stringify({ roster_id: "r1", code: "1111", period: PERIOD, subject_commitment: COMMITMENT, ...body }),
  });
}

test("startSite serves the folder with the skill's CORS rules", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0 });
  try {
    const home = await fetch(`${site.origin}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /home/);
    assert.equal(home.headers.get("access-control-allow-origin"), null, "a page is not a public data file");
    for (const file of ["/agent-manifest.json", "/x.network.json"]) {
      const res = await fetch(`${site.origin}${file}`);
      assert.equal(res.status, 200, file);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", file);
    }
    assert.equal((await fetch(`${site.origin}/missing.txt`)).status, 404);
    assert.equal((await fetch(`${site.origin}/../etc/passwd`)).status === 200, false);
    assert.equal((await fetch(`${site.origin}/index.html`)).headers.get("cache-control"), "no-store");
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("onRequest sees what reaches the site: method, path, headers and the body an issuer or a static path received", async () => {
  const dir = await makeSiteDir();
  /** @type {Array<{ method: string, path: string, headers: Record<string, unknown>, body: string }>} */
  const seen = [];
  const site = await startSite({ dir, port: 0, onRequest: (request) => seen.push(request) });
  try {
    await (await fetch(`${site.origin}/agent-manifest.json?x=1`, { headers: { authorization: "Bearer test-not-a-token" } })).text();
    await (await fetch(`${site.origin}/nowhere`, { method: "POST", body: "a body nobody asked for" })).text();
    assert.deepEqual(seen.map((r) => [r.method, r.path]), [["GET", "/agent-manifest.json?x=1"], ["POST", "/nowhere"]]);
    assert.equal(seen[0].headers.authorization, "Bearer test-not-a-token");
    assert.equal(seen[0].body, "");
    assert.equal(seen[1].body, "a body nobody asked for");
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("files that hosting must not publish get 404, while the site's own files still get 200", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0 });
  try {
    for (const hidden of [
      "/issuer/northgate.config.json",
      "/Issuer/northgate.config.json",
      "/%69ssuer/northgate.config.json",
      "/issuer/",
      "/tests/a.test.mjs",
      "/node_modules/m.js",
      "/package.json",
      "/README.md",
      "/readme.md",
      "/.env",
      "/x.hocon",
      "/northgate/../issuer/northgate.config.json",
      "/%2e%2e/etc/passwd",
    ]) {
      const res = await fetch(`${site.origin}${hidden}`, { redirect: "manual" });
      assert.equal(res.status, 404, `${hidden} was served (${res.status})`);
      assert.doesNotMatch(await res.text(), /someone|SECRET|notes/);
    }
    for (const shown of ["/index.html", "/", "/northgate/", "/northgate/index.html", "/.well-known/nsdeploy.json", "/agent-manifest.json", "/x.network.json"]) {
      assert.equal((await fetch(`${site.origin}${shown}`)).status, 200, shown);
    }
    const raw = await fetch(`${site.origin}/.well-known/nsdeploy.json`);
    assert.equal(raw.headers.get("access-control-allow-origin"), "*", "the skill's CORS rule still applies");
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("isServedPath allows only the site's own file types and refuses dotfiles, test folders and package files", () => {
  for (const ok of ["/", "/index.html", "/styles.css", "/site.js", "/runtime/index.js", "/runtime/LICENSE.txt", "/northgate/", "/.well-known/nsdeploy.json", "/bridge/action-bridge.html", "/a%20b.png"]) {
    assert.equal(isServedPath(ok), true, ok);
  }
  for (const no of ["/tests/x.mjs", "/test/x.js", "/issuer/a.json", "/ISSUER/a.json", "/node_modules/a.js", "/package.json", "/package-lock.json", "/pnpm-lock.yaml", "/README.md", "/README", "/a.hocon", "/b.config.json", "/.git/config", "/.dev-keys/x.json", "/.env", "/a/../b", "/%2e%2e/a", "/a%00.html", "/a%5cb.html", "/x.sh", "/x.pem", "/%zz"]) {
    assert.equal(isServedPath(no), false, no);
  }
});

test("a mounted issuer answers under its base path and the folder's own pages still show", async () => {
  const dir = await makeSiteDir();
  const config = await issuerConfig("/northgate", "r1", "1111");
  const site = await startSite({ dir, port: 0, issuers: [config] });
  try {
    const page = await fetch(`${site.origin}/northgate/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /northgate page/);

    const res = await postIssue(site.origin, "/northgate", {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), WALLET);
    const { bundle } = await res.json();
    assert.equal(bundle.attestation.hours, 12);
    assert.equal(bundle.attestation.ein, "99-1000001");
    /** @type {Array<{ body: string }>} */
    const observed = [];
    const watched = await startSite({ dir, port: 0, issuers: [config], onRequest: (request) => observed.push(request) });
    await (await postIssue(watched.origin, "/northgate", {})).json();
    await watched.close();
    assert.equal(JSON.parse(observed[0].body).roster_id, "r1", "the issuer's request body is seen too");

    const keys = await (await fetch(`${site.origin}/northgate/.well-known/attest-keys.json`)).json();
    assert.deepEqual(keys.publicJwk, config.publicJwk);
    assert.equal((await fetch(`${site.origin}/northgate/.well-known/attest-keys.json`)).headers.get("access-control-allow-origin"), "*");
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a request from a disallowed Origin is refused and gets no CORS grant", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0, issuers: [await issuerConfig("/northgate", "r1", "1111")] });
  try {
    const res = await postIssue(site.origin, "/northgate", {}, "http://evil.example");
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "origin_not_allowed" });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const preflight = await fetch(`${site.origin}/northgate/issue`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example", "access-control-request-method": "POST" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("two issuers behind one origin keep their own keys, rosters and logs", async () => {
  const dir = await makeSiteDir();
  const north = await issuerConfig("/northgate", "r1", "1111");
  const river = await issuerConfig("/riverside", "r2", "2222");
  const site = await startSite({ dir, port: 0, issuers: [north, river] });
  try {
    const keysOf = async (/** @type {string} */ base) => (await (await fetch(`${site.origin}${base}/.well-known/attest-keys.json`)).json()).publicJwk;
    const northKey = await keysOf("/northgate");
    const riverKey = await keysOf("/riverside");
    assert.notEqual(northKey.x, riverKey.x);

    const { bundle } = await (await postIssue(site.origin, "/northgate", {})).json();
    const signed = { attestation: bundle.attestation, sig: bundle.sig };
    assert.equal(await verifyAttestationSignature(northKey, signed), true);
    assert.equal(await verifyAttestationSignature(riverKey, signed), false, "Northgate's attestation must not verify under Riverside's key");

    // Northgate's member and code mean nothing at Riverside, and the other way round.
    assert.equal((await postIssue(site.origin, "/riverside", { roster_id: "r1", code: "1111" })).status, 404);
    assert.equal((await postIssue(site.origin, "/northgate", { roster_id: "r2", code: "2222" })).status, 404);

    // Issuing at Northgate leaves Riverside's log empty.
    const head = async (/** @type {string} */ base) => (await (await fetch(`${site.origin}${base}/.well-known/attest-log.json`)).json()).head;
    assert.equal((await head("/northgate")).size, 1);
    assert.equal((await head("/riverside")).size, 0);
    assert.notEqual((await head("/northgate")).log_id, (await head("/riverside")).log_id);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed codes are counted per client, so a lockout works through the socket address", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0, issuers: [await issuerConfig("/northgate", "r1", "1111")] });
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await postIssue(site.origin, "/northgate", { code: "0000" })).status);
    }
    assert.deepEqual(statuses, [403, 403, 403, 403, 403, 429]);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an issuer can be given as a function of the site's origin, which is known once the port is chosen", async () => {
  const dir = await makeSiteDir();
  /** @type {string[]} */
  const seen = [];
  const site = await startSite({
    dir,
    port: 0,
    issuers: [
      async (origin) => {
        seen.push(origin);
        return { ...(await issuerConfig("/northgate", "r1", "1111")), origin };
      },
    ],
  });
  try {
    assert.deepEqual(seen, [site.origin]);
    const { bundle } = await (await postIssue(site.origin, "/northgate", {})).json();
    assert.equal(bundle.attestation.issuer_origin, site.origin);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("clientIdOf turns the socket address into the issuer's client id", () => {
  assert.equal(clientIdOf({ socket: { remoteAddress: "127.0.0.1" } }), "127.0.0.1");
  assert.equal(clientIdOf({ socket: { remoteAddress: "::ffff:127.0.0.1" } }), "127.0.0.1");
  assert.equal(clientIdOf({ socket: { remoteAddress: "2001:db8:0:1:2:3:4:5" } }), "2001:db8:0:1::");
  assert.equal(clientIdOf({ socket: {} }), "unknown");
});

test("an issuer needs a base path, and a bad config fails at start", async () => {
  const dir = await makeSiteDir();
  try {
    const noBase = await issuerConfig("/northgate", "r1", "1111");
    delete noBase.basePath;
    await assert.rejects(() => startSite({ dir, port: 0, issuers: [noBase] }), /basePath/);
    const same = await issuerConfig("/northgate", "r1", "1111");
    await assert.rejects(() => startSite({ dir, port: 0, issuers: [same, { ...same }] }), /same basePath/i);
    const bad = await issuerConfig("/northgate", "r1", "1111");
    delete bad.codes;
    await assert.rejects(() => startSite({ dir, port: 0, issuers: [bad] }), /codes/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("close stops the server and the static child it started", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0 });
  const pid = site.staticPid;
  assert.ok(Number.isInteger(pid));
  await site.close();
  await assert.rejects(() => fetch(`${site.origin}/`));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await rm(dir, { recursive: true, force: true });
});

test("an issuer whose vouchers do not name its issuer_network is refused, because siblings share the origin", async () => {
  const dir = await makeSiteDir();
  try {
    const config = await issuerConfig("/northgate", "r1", "1111");
    const voucher = { voucher: { v: "voucher.v1", kind: "binding", signer: "s", issuer_origin: "http://127.0.0.1:1", ein: config.ein }, sig: "x" };
    await assert.rejects(() => startSite({ dir, port: 0, issuers: [{ ...config, vouchers: [voucher] }] }), /must name issuer_network/);
    await assert.rejects(() => startSite({ dir, port: 0, issuers: [{ ...config, vouchers: [{ ...voucher, voucher: { ...voucher.voucher, issuer_network: "other_net" } }] }] }), /must name issuer_network/);
    const site = await startSite({ dir, port: 0, issuers: [{ ...config, vouchers: [{ ...voucher, voucher: { ...voucher.voucher, issuer_network: config.network } }] }] });
    await site.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an oversized request body is refused, and a static server that stops answering gets a 504", async () => {
  const dir = await makeSiteDir();
  const site = await startSite({ dir, port: 0, staticTimeoutMs: 300 });
  try {
    const big = await fetch(`${site.origin}/index.html`, { method: "POST", body: "x".repeat(100_000) });
    assert.equal(big.status, 413);
    process.kill(site.staticPid, "SIGSTOP");
    try {
      const slow = await fetch(`${site.origin}/index.html`);
      assert.equal(slow.status, 504);
    } finally {
      process.kill(site.staticPid, "SIGCONT");
    }
    assert.equal((await fetch(`${site.origin}/index.html`)).status, 200, "the server recovers");
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing folder is an error", async () => {
  await assert.rejects(() => startSite({ dir: path.join(tmpdir(), "ohl-no-such-folder-xyz"), port: 0 }));
});
