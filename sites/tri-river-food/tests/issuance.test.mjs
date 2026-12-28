// The local world: the site and both pantry issuers behind one origin, checked with the real
// verifier (verifyBundle v2) the way the wallet and the caseworker page will use it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { issueAttestation, verifyAttestationSignature } from "@ohl/ledger/attest";
import { signVoucher } from "@ohl/ledger/binding";
import { generateKeyPair } from "@ohl/ledger/crypto";
import { verifyBundle } from "@ohl/ledger/verify";

import { McpClient } from "../runtime/mcp.js";
import { demoCommitment } from "../../../scripts/demo-identity.mjs";
import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { startRecipe, startSite } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { SITE_DIR, issuerConfigPath } from "./site_harness.mjs";

const COMMITMENT_A = "ab".repeat(32);
const COMMITMENT_B = "cd".repeat(32);
const OCTOBER = { start: "2026-10-01", end: "2026-10-31" };
const WALLET = WORLD.wallet.origin;
const DAY = 86_400_000;

/**
 * @param {string} origin - The site origin.
 * @param {string} base - The issuer's base path.
 * @param {Record<string, unknown>} body - Fields merged over a valid Maria request (with the commitment her month is registered for).
 * @param {string | null} [from] - The Origin header (the wallet by default).
 * @returns {Promise<Response>} The response.
 */
async function issue(origin, base, body, from = WALLET) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" };
  if (from !== null) {
    headers.origin = from;
  }
  return fetch(`${origin}${base}/issue`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      roster_id: "maria-alvarez-ng",
      code: DEMO_CODES["maria-alvarez-ng"],
      period: OCTOBER,
      subject_commitment: await demoCommitment({ origin, network: base === "/northgate" ? "northgate_pantry" : "riverside_kitchen", rosterId: base === "/northgate" ? "maria-alvarez-ng" : "maria-alvarez-rk", month: "2026-10" }),
      ...body,
    }),
  });
}

/**
 * Start the Tri-River site with both pantry issuers, vouched for by stand-in signers made now.
 *
 * @param {string} keysDir - Where the dev keys go.
 * @returns {Promise<{ site: any, pinned: any, bmf: any, issuers: Record<string, any>, codes: Record<string, Record<string, string>> }>} The running site, what a verifier pins, each issuer's full configuration and its codes.
 */
async function startVouchedWorld(keysDir) {
  const umbrella = await generateKeyPair();
  const state = await generateKeyPair();
  const now = Date.now();
  const window = { issued_at: new Date(now - DAY).toISOString(), expires_at: new Date(now + 300 * DAY).toISOString() };
  const specs = [
    { file: "northgate", capacity: 400 },
    { file: "riverside", capacity: 300 },
  ];
  /** @type {Record<string, any>} */
  const issuers = {};
  /** @type {Record<string, Record<string, string>>} */
  const codes = {};
  const sources = specs.map((spec) => async (/** @type {string} */ origin) => {
    const { issuer, codes: issuerCodes } = await devIssuer({
      file: issuerConfigPath(spec.file),
      keysName: spec.file,
      keysDir,
      origin,
      walletOrigin: WALLET,
      fixedCodes: DEMO_CODES,
    });
    // Both pantries share one origin, so every voucher names the issuer's network: that is what
    // stops one pantry's EIN, or its sibling's voucher, from standing in for the other's.
    const base = { v: "voucher.v1", issuer_origin: origin, issuer_network: issuer.network, ein: issuer.ein, ...window };
    issuers[spec.file] = issuer;
    codes[spec.file] = issuerCodes;
    issuer.vouchers = [
      await signVoucher(umbrella.privateJwk, { ...base, kind: "binding", signer: "tri-river-food" }),
      await signVoucher(state.privateJwk, { ...base, kind: "binding", signer: "state-coverage-office" }),
      await signVoucher(umbrella.privateJwk, { ...base, kind: "capacity", signer: "tri-river-food", umbrella_origin: origin, capacity_by_period: { "2026-10": spec.capacity } }),
    ];
    return issuer;
  });
  const site = await startSite({ dir: SITE_DIR, port: 0, issuers: sources });
  return {
    site,
    issuers,
    codes,
    pinned: { "tri-river-food": { publicJwk: umbrella.publicJwk }, "state-coverage-office": { publicJwk: state.publicJwk } },
    bmf: {
      "99-1000001": { name: "Northgate Community Pantry (fictional)", status: "active" },
      "99-1000002": { name: "Riverside Community Kitchen (fictional)", status: "active" },
    },
  };
}

/** The base path each pantry's network is served under. */
const BASE_OF_NETWORK = { northgate_pantry: "/northgate", riverside_kitchen: "/riverside" };

/**
 * A verifier context built from the dev world. One context serves both pantries: the key is chosen
 * by (origin, network), as the verifier asks for it.
 *
 * @param {{ site: any, pinned: any, bmf: any }} world - The running world.
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {any} The context.
 */
function verifierContext({ site, pinned, bmf }, over = {}) {
  const origin = site.origin;
  return {
    fetchKeys: async (/** @type {string} */ keyOrigin, /** @type {string} */ network) => {
      const base = origin === keyOrigin ? BASE_OF_NETWORK[/** @type {keyof typeof BASE_OF_NETWORK} */ (network)] : undefined;
      if (base === undefined) {
        throw new Error(`no keys for ${keyOrigin} (${network})`);
      }
      return { publicJwk: (await (await fetch(`${origin}${base}/.well-known/attest-keys.json`)).json()).publicJwk };
    },
    publishedLog: async (/** @type {string} */ _origin, /** @type {string} */ network) =>
      (await fetch(`${origin}${BASE_OF_NETWORK[/** @type {keyof typeof BASE_OF_NETWORK} */ (network)]}/.well-known/attest-entries.json`)).json(),
    now: new Date(),
    bmf,
    pinned,
    seenNonces: new Set(),
    umbrellaOf: () => ({ origin, signer: "tri-river-food" }),
    issuerKind: () => "hours",
    umbrellaTotals: async (/** @type {string} */ _umbrella, /** @type {string} */ month) => {
      let total = 0;
      for (const each of ["/northgate", "/riverside"]) {
        const head = (await (await fetch(`${origin}${each}/.well-known/attest-log.json`)).json()).head;
        total += head.totals_by_period[month] ?? 0;
      }
      return { total, vouchedCapacity: 400 + 300 };
    },
    maxHoursPerPeriod: 160,
    priorHours: 0,
    programPeriod: OCTOBER,
    ...over,
  };
}

test("Maria's attestation from each pantry passes every check of the real verifier v2", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    const northRes = await issue(world.site.origin, "/northgate", {});
    assert.equal(northRes.status, 200);
    const north = (await northRes.json()).bundle;
    const riverRes = await issue(world.site.origin, "/riverside", { roster_id: "maria-alvarez-rk", code: DEMO_CODES["maria-alvarez-rk"] });
    assert.equal(riverRes.status, 200);
    const river = (await riverRes.json()).bundle;

    assert.equal(north.attestation.hours, 52);
    assert.equal(north.attestation.ein, "99-1000001");
    assert.equal(north.attestation.issuer_network, "northgate_pantry");
    assert.equal(river.attestation.hours, 32);
    assert.equal(river.attestation.ein, "99-1000002");

    const verdictNorth = await verifyBundle(north, verifierContext(world));
    assert.deepEqual(verdictNorth.checks.filter((c) => !c.ok), [], JSON.stringify(verdictNorth.checks));
    assert.equal(verdictNorth.ok, true);
    assert.equal(verdictNorth.version, "2.1");
    const verdictRiver = await verifyBundle(river, verifierContext(world, { priorHours: 52 }));
    assert.equal(verdictRiver.ok, true, JSON.stringify(verdictRiver.checks));
    assert.deepEqual(verdictRiver.checks.map((c) => c.id), ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"]);
    assert.equal(north.attestation.hours + river.attestation.hours, 84, "the story's 84 hours");
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("asking again returns the same attestation and adds nothing to the log", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    // A volunteer whose code is private: hers or his to replace, a few times.
    const jordan = { roster_id: "jordan-lee-ng", code: world.codes.northgate["jordan-lee-ng"], subject_commitment: COMMITMENT_A };
    const first = (await (await issue(world.site.origin, "/northgate", jordan)).json()).bundle;
    const again = (await (await issue(world.site.origin, "/northgate", jordan)).json()).bundle;
    assert.deepEqual(again.attestation, first.attestation);
    assert.equal(again.sig, first.sig);
    assert.equal(again.log.size, 1);
    // Another wallet gets a replacement statement: only the newest passes, and the hours count once.
    const other = await issue(world.site.origin, "/northgate", { ...jordan, subject_commitment: COMMITMENT_B });
    assert.equal(other.status, 200);
    const replacement = (await other.json()).bundle;
    assert.equal(replacement.attestation.supersedes, 0);
    assert.deepEqual(replacement.log.sth.head.totals_by_period, first.log.sth.head.totals_by_period);
    const passed = await verifyBundle(replacement, verifierContext(world));
    assert.equal(passed.ok, true);
    assert.equal(passed.replaces, 1);
    const replaced = await verifyBundle(first, verifierContext(world));
    assert.equal(replaced.checks.find((c) => c.id === "log_inclusion")?.reason, "superseded");
    // Maria's code is public, so her month is signed for the demo's commitment only.
    const stranger = await issue(world.site.origin, "/northgate", { subject_commitment: COMMITMENT_B });
    assert.equal(stranger.status, 409);
    assert.deepEqual(await stranger.json(), { error: "commitment_not_registered" });
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("two pantries behind one origin do not cross keys, and a bundle checked against the wrong key fails", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    const keysOf = async (/** @type {string} */ base) => (await (await fetch(`${world.site.origin}${base}/.well-known/attest-keys.json`)).json()).publicJwk;
    const [northKey, riverKey] = [await keysOf("/northgate"), await keysOf("/riverside")];
    assert.notEqual(northKey.x, riverKey.x);
    const north = (await (await issue(world.site.origin, "/northgate", {})).json()).bundle;
    assert.equal(await verifyAttestationSignature(northKey, north), true);
    assert.equal(await verifyAttestationSignature(riverKey, north), false);
    const wrong = await verifyBundle(north, verifierContext(world, { fetchKeys: async () => ({ publicJwk: riverKey }) }));
    assert.equal((await verifyBundle(north, verifierContext(world))).ok, true, "the right key is found by (origin, network)");
    assert.equal(wrong.ok, false);
    assert.equal(wrong.checks.find((c) => c.id === "signature")?.ok, false);
    // A roster member of one pantry means nothing at the other.
    assert.equal((await issue(world.site.origin, "/riverside", {})).status, 404);
    assert.equal((await issue(world.site.origin, "/northgate", { roster_id: "ana-petrov-rk", code: "0000" })).status, 404);
    const head = async (/** @type {string} */ base) => (await (await fetch(`${world.site.origin}${base}/.well-known/attest-log.json`)).json()).head;
    assert.equal((await head("/northgate")).size, 1);
    assert.equal((await head("/riverside")).size, 0);
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("a replayed nonce and an inflated hours claim are caught by the verifier", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    const north = (await (await issue(world.site.origin, "/northgate", {})).json()).bundle;
    const seen = new Set([north.attestation.nonce]);
    const replay = await verifyBundle(north, verifierContext(world, { seenNonces: seen }));
    assert.equal(replay.checks.find((c) => c.id === "replay")?.ok, false);
    const tampered = structuredClone(north);
    tampered.attestation.hours = 120;
    const verdict = await verifyBundle(tampered, verifierContext(world));
    assert.equal(verdict.ok, false);
    assert.equal(verdict.checks.find((c) => c.id === "signature")?.ok, false);
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("a request from a disallowed Origin is refused, a wrong code is refused and nothing reaches the log", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    const evil = await issue(world.site.origin, "/northgate", {}, "http://evil.example");
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    assert.equal((await issue(world.site.origin, "/northgate", { code: "0000" })).status, 403);
    const head = (await (await fetch(`${world.site.origin}/northgate/.well-known/attest-log.json`)).json()).head;
    assert.equal(head.size, 0);
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("the recipe starts the site with the committed configs, the demo codes and hidden codes, and serves the pages", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const site = await startRecipe("tri-river", { keysDir, port: 0 });
  try {
    assert.equal(site.issuers.length, 2);
    const [north, river] = site.codes;
    assert.equal(north.codes["maria-alvarez-ng"], "4821");
    assert.equal(river.codes["maria-alvarez-rk"], "7305");
    assert.match(north.codes["jordan-lee-ng"], /^\d{4}$/);
    const res = await issue(site.origin, "/northgate", {});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).bundle.attestation.issuer_origin, site.origin);
    // Hours Wallet's origin is the only browser origin allowed, and debug is on only here.
    const debug = await fetch(`${site.origin}/northgate/debug/last-request`, { headers: { origin: WALLET } });
    assert.equal(debug.status, 200);
    assert.equal((await debug.json()).code, "[redacted]");
    for (const page of ["/", "/northgate/", "/riverside/", "/agent-manifest.json", "/northgate_pantry.network.json"]) {
      assert.equal((await fetch(`${site.origin}${page}`)).status, 200, page);
    }
  } finally {
    await site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("a Riverside-signed bundle that claims Northgate's EIN fails verification, however it is dressed", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const world = await startVouchedWorld(keysDir);
  try {
    const north = (await (await issue(world.site.origin, "/northgate", {})).json()).bundle;
    const river = (await (await issue(world.site.origin, "/riverside", { roster_id: "maria-alvarez-rk", code: DEMO_CODES["maria-alvarez-rk"] })).json()).bundle;
    // Control: the honest bundles pass the binding check.
    assert.equal((await verifyBundle(river, verifierContext(world))).checks.find((c) => c.id === "binding")?.ok, true);

    const { v, ...claim } = river.attestation;
    const bindingOf = (/** @type {any} */ verdict) => verdict.checks.find((/** @type {any} */ c) => c.id === "binding");

    // 1. Riverside signs a statement that names Northgate's EIN, with its own (Riverside) vouchers.
    const forged = await issueAttestation({ privateJwk: world.issuers.riverside.privateJwk, claim: { ...claim, ein: north.attestation.ein } });
    const withOwnVouchers = await verifyBundle({ ...river, attestation: forged.attestation, sig: forged.sig }, verifierContext(world));
    assert.equal(withOwnVouchers.ok, false);
    assert.equal(bindingOf(withOwnVouchers).ok, false, "Riverside's vouchers bind Riverside's EIN, not Northgate's");
    assert.match(bindingOf(withOwnVouchers).reason, /needs_2_vouchers/, "Riverside's vouchers name another EIN, so none counts");

    // 2. The same forgery with Northgate's real vouchers: they name issuer_network northgate_pantry,
    //    so they do not count for an attestation from riverside_kitchen on the same origin.
    const withNorthVouchers = await verifyBundle({ ...river, attestation: forged.attestation, sig: forged.sig, vouchers: north.vouchers }, verifierContext(world));
    assert.equal(withNorthVouchers.ok, false);
    assert.equal(bindingOf(withNorthVouchers).ok, false);
    assert.match(bindingOf(withNorthVouchers).reason, /needs_2_vouchers/, "Northgate's vouchers name another issuer_network, so none counts");

    // 3. Claiming Northgate's network as well: the key is then looked up for Northgate and the signature fails.
    const asNorth = await issueAttestation({ privateJwk: world.issuers.riverside.privateJwk, claim: { ...claim, ein: north.attestation.ein, issuer_network: "northgate_pantry" } });
    const dressed = await verifyBundle({ ...river, attestation: asNorth.attestation, sig: asNorth.sig, vouchers: north.vouchers }, verifierContext(world));
    assert.equal(dressed.ok, false);
    assert.equal(dressed.checks.find((c) => c.id === "signature")?.ok, false);
  } finally {
    await world.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("the runtime's MCP client reads each pantry's readiness in the local world, and each answers for itself", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-mcp-"));
  const site = await startRecipe("tri-river", { keysDir, port: 0 });
  try {
    const answers = [];
    for (const id of ["northgate", "riverside"]) {
      const client = new McpClient({ url: `${site.origin}/${id}/.well-known/mcp` });
      assert.deepEqual((await client.listTools()).map((t) => t.name), ["statement_readiness"]);
      answers.push(JSON.parse(await client.callTool("statement_readiness", { period: "2026-10" })));
    }
    assert.deepEqual(answers.map((a) => [a.roster_closed, a.statements_from, a.next_month.roster_closed, a.coordinator.name]), [[true, "2026-11-01", true, "Dana Whitcomb"], [true, "2026-11-01", false, "Luis Ferreira"]]);
  } finally {
    await site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});
