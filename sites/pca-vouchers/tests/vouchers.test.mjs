import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { validateVoucherShape, verifyBinding } from "@ohl/ledger/binding";
import { canonicalize } from "@ohl/ledger/canonical";
import { verifyDetached } from "@ohl/ledger/crypto";
import { UNVOUCHED_INSTANCES } from "../../../scripts/sign-vouchers.mjs";

const SITE = path.resolve(import.meta.dirname, "..");
const INSTANCES = path.resolve(SITE, "..", "..", "workers", "issuer", "instances");
const LEDGER_FIXTURES = path.resolve(SITE, "..", "..", "packages", "ledger", "test", "fixtures");
const SIGNER = "primary-care-association";

/**
 * @param {string} file - A path relative to the site folder.
 * @returns {Promise<any>} The parsed JSON.
 */
async function readJson(file) {
  return JSON.parse(await readFile(path.join(SITE, file), "utf8"));
}

/**
 * Every vouched issuer instance config: `{ origin, network, ein }`. The labelled counterfeit
 * (`UNVOUCHED_INSTANCES`) is skipped on purpose: nobody vouches for it.
 *
 * @returns {Promise<Array<{ origin: string, network: string, ein: string }>>} The configs.
 */
async function issuerConfigs() {
  const out = [];
  for (const dir of (await readdir(INSTANCES)).sort()) {
    if (UNVOUCHED_INSTANCES.includes(dir)) continue;
    for (const file of (await readdir(path.join(INSTANCES, dir))).filter((f) => f.endsWith(".config.json")).sort()) {
      const c = JSON.parse(await readFile(path.join(INSTANCES, dir, file), "utf8"));
      out.push({ origin: c.origin, network: c.network, ein: c.ein });
    }
  }
  return out;
}

/**
 * Load the served key, the index and every voucher it lists.
 *
 * @returns {Promise<{ keys: any, index: any, vouchers: Array<{ profile: string, entry: any, signed: any }> }>} The site's published data.
 */
async function load() {
  const keys = await readJson(".well-known/attest-keys.json");
  const index = await readJson("vouchers/index.json");
  const vouchers = [];
  for (const [profile, list] of Object.entries(index.profiles)) {
    for (const entry of /** @type {any[]} */ (list)) {
      vouchers.push({ profile, entry, signed: await readJson(entry.path) });
    }
  }
  return { keys, index, vouchers };
}

test("the served key is the one signer's public Ed25519 key, with no private half", async () => {
  const { keys } = await load();
  assert.equal(keys.v, "attest-keys.v1");
  assert.equal(keys.signer, SIGNER);
  assert.deepEqual(Object.keys(keys.publicJwk).sort(), ["crv", "kty", "x"]);
  assert.equal(keys.publicJwk.kty, "OKP");
  assert.equal(keys.publicJwk.crv, "Ed25519");
  assert.equal(JSON.stringify(keys).includes('"d"'), false);
});

test("the served key is the key pinned in signer-pin.json", async () => {
  const { keys } = await load();
  const pin = await readJson("signer-pin.json");
  assert.deepEqual(Object.keys(pin).sort(), ["signer", "v", "x"]);
  assert.equal(pin.v, "signer-pin.v1");
  assert.equal(pin.signer, SIGNER);
  assert.equal(pin.x, keys.publicJwk.x);
});

test("every voucher validates its shape and verifies against the served key", async () => {
  const { keys, vouchers } = await load();
  assert.ok(vouchers.length >= 6, "three issuers in two profiles");
  for (const { entry, signed } of vouchers) {
    assert.deepEqual(Object.keys(signed).sort(), ["sig", "voucher"], entry.path);
    assert.deepEqual(validateVoucherShape(signed.voucher), { ok: true, errors: [] }, entry.path);
    assert.equal(signed.voucher.signer, SIGNER);
    assert.equal(signed.voucher.kind, "binding");
    const bytes = new TextEncoder().encode(canonicalize(signed.voucher));
    assert.equal(await verifyDetached(keys.publicJwk, bytes, signed.sig), true, entry.path);
    // And a changed body does not verify.
    const forged = new TextEncoder().encode(canonicalize({ ...signed.voucher, ein: "99-1000099" }));
    assert.equal(await verifyDetached(keys.publicJwk, forged, signed.sig), false, entry.path);
  }
});

test("every voucher names issuer_network (Tri-River hosts two issuers on one origin)", async () => {
  const { vouchers } = await load();
  for (const { entry, signed } of vouchers) {
    assert.equal(typeof signed.voucher.issuer_network, "string", entry.path);
    assert.ok(signed.voucher.issuer_network.length > 0, entry.path);
  }
  const onTriRiver = vouchers.filter((v) => v.profile === "hosted" && v.signed.voucher.issuer_origin === "https://tri-river-food.pages.dev");
  assert.deepEqual(onTriRiver.map((v) => v.signed.voucher.issuer_network).sort(), ["northgate_pantry", "riverside_kitchen"]);
});

test("each issuer config is vouched for exactly once per profile, with its own EIN", async () => {
  const { vouchers } = await load();
  for (const config of await issuerConfigs()) {
    const hosted = vouchers.filter((v) => v.profile === "hosted" && v.signed.voucher.issuer_network === config.network);
    assert.equal(hosted.length, 1, config.network);
    assert.equal(hosted[0].signed.voucher.issuer_origin, config.origin);
    assert.equal(hosted[0].signed.voucher.ein, config.ein);
    const local = vouchers.filter((v) => v.profile === "local" && v.signed.voucher.issuer_network === config.network);
    assert.equal(local.length, 1, config.network);
    assert.match(local[0].signed.voucher.issuer_origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(local[0].signed.voucher.ein, config.ein);
  }
});

test("the index lists exactly the voucher files that exist, and mirrors each voucher", async () => {
  const { index, vouchers } = await load();
  const listed = vouchers.map((v) => v.entry.path).sort();
  const onDisk = (await readdir(path.join(SITE, "vouchers"), { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && e.name !== "index.json")
    .map((e) => path.relative(SITE, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
  assert.deepEqual(listed, onDisk);
  assert.equal(index.signer, SIGNER);
  assert.equal(index.keys, ".well-known/attest-keys.json");
  for (const { entry, signed } of vouchers) {
    assert.deepEqual(
      { kind: entry.kind, issuer_origin: entry.issuer_origin, issuer_network: entry.issuer_network, ein: entry.ein },
      { kind: signed.voucher.kind, issuer_origin: signed.voucher.issuer_origin, issuer_network: signed.voucher.issuer_network, ein: signed.voucher.ein },
      entry.path,
    );
  }
});

test("no key appears under two ids", async () => {
  const { keys } = await load();
  const fixture = JSON.parse(await readFile(path.join(LEDGER_FIXTURES, "pinned-vouchers.json"), "utf8"));
  const seen = new Map([[keys.publicJwk.x, `${SIGNER} (served)`]]);
  for (const [id, entry] of Object.entries(fixture.signers)) {
    const x = /** @type {any} */ (entry).publicJwk.x;
    if (seen.has(x)) {
      assert.fail(`key ${x} is both ${seen.get(x)} and ${id}`);
    }
    seen.set(x, id);
  }
  // The served file holds one signer and one key.
  assert.equal(Object.keys(keys).filter((k) => /jwk|keys/i.test(k)).length, 1);
});

test("the vouchers work with the verifier: they count for their own issuer and for no other", async () => {
  const { keys, vouchers } = await load();
  const pinned = { [SIGNER]: { publicJwk: keys.publicJwk } };
  const now = new Date("2027-01-15T12:00:00Z");
  const bmf = Object.fromEntries((await issuerConfigs()).map((c) => [c.ein, { name: "fictional", status: "active" }]));
  for (const { profile, signed } of vouchers) {
    const v = signed.voucher;
    const own = await verifyBinding({ issuerOrigin: v.issuer_origin, issuerNetwork: v.issuer_network, ein: v.ein, vouchers: [signed], bmf, pinned, now });
    assert.deepEqual(own.ignored, [], `${profile} ${v.issuer_network}`);
    assert.deepEqual(own.reasons, ["needs_2_vouchers"], "one voucher is one of the two the state requires; PCA alone never binds");
    const sibling = vouchers.find((o) => o.profile === profile && o.signed.voucher.issuer_origin === v.issuer_origin && o.signed.voucher.issuer_network !== v.issuer_network);
    if (sibling) {
      const other = await verifyBinding({ issuerOrigin: v.issuer_origin, issuerNetwork: sibling.signed.voucher.issuer_network, ein: sibling.signed.voucher.ein, vouchers: [signed], bmf, pinned, now });
      assert.deepEqual(other.ignored.map((i) => i.why), ["wrong_network"]);
    }
  }
});

test("vouchers are valid from the fixed issue date for a full year, with fictional EINs only", async () => {
  const { vouchers } = await load();
  for (const { entry, signed } of vouchers) {
    assert.equal(signed.voucher.issued_at, "2026-11-01T00:00:00Z", entry.path);
    assert.equal(signed.voucher.expires_at, "2027-11-01T00:00:00Z", entry.path);
    assert.match(signed.voucher.ein, /^99-1\d{6}$/);
  }
});

test("PCA issues binding vouchers only: capacity belongs to the umbrella, and the clinic has none", async () => {
  const { vouchers } = await load();
  assert.deepEqual([...new Set(vouchers.map((v) => v.signed.voucher.kind))], ["binding"]);
});

test("it is voucher-only: no agent manifest, no network, no script", async () => {
  for (const file of ["agent-manifest.json", "links.json", "agent-mcp.json"]) {
    await assert.rejects(access(path.join(SITE, file)), file);
  }
  const entries = await readdir(SITE);
  assert.equal(entries.some((e) => e.endsWith(".hocon") || e.endsWith(".network.json") || e === "runtime"), false);
  const page = await readFile(path.join(SITE, "index.html"), "utf8");
  assert.equal(/<script/i.test(page), false);
  assert.match(page, /fictional/i);
  assert.match(page, /no agent network/i);
  assert.match(page, /\.well-known\/attest-keys\.json/);
  assert.match(page, /vouchers\/index\.json/);
});

test("the committed files carry no secret or real-identity text", async () => {
  const files = [".well-known/attest-keys.json", "vouchers/index.json", "index.html", "README.md", "_headers"];
  for (const file of files) {
    const text = await readFile(path.join(SITE, file), "utf8");
    assert.equal(/"d"\s*:|privateJwk|BEGIN [A-Z ]*PRIVATE|\b\d{3}-\d{2}-\d{4}\b/.test(text), false, file);
  }
});

test("the labelled counterfeit is never vouched for, in any profile", async () => {
  const { vouchers } = await load();
  assert.ok(UNVOUCHED_INSTANCES.includes("helping-hands-hub"));
  assert.equal(vouchers.filter((v) => /helping[-_]hands/.test(JSON.stringify(v.signed.voucher))).length, 0);
});
