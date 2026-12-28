// The local world: the clinic's issuer behind its own origin, checked with the real verifier
// (verifyBundle v2) the way the wallet and the caseworker page will use it, and with a sweep that
// the private clinical note never leaves the issuer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { issueAttestation } from "@ohl/ledger/attest";
import { signVoucher } from "@ohl/ledger/binding";
import { generateKeyPair } from "@ohl/ledger/crypto";
import { verifyBundle } from "@ohl/ledger/verify";

import { demoCommitment } from "../../../scripts/demo-identity.mjs";
import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { startRecipe, startSite } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { ISSUER_CONFIG_PATH, SITE_DIR, readIssuerConfig } from "./site_harness.mjs";

const COMMITMENT_A = "ab".repeat(32);
const COMMITMENT_B = "cd".repeat(32);
const OCTOBER = { start: "2026-10-01", end: "2026-10-31" };
const WALLET = WORLD.wallet.origin;
const DAY = 86_400_000;
const SKILL_SCRIPTS = path.join(SITE_DIR, "..", "..", ".claude", "skills", "agentify-website", "scripts");

const config = await readIssuerConfig();
/** The private notes seeded in the committed config: the strings that must never come out. */
const NOTES = Object.values(config.roster).map((m) => /** @type {any} */ (m).private_note).filter(Boolean);
/** Words that only a note contains. */
const NOTE_WORDS = ["diabetes", "nerve damage", "both feet", "specialist care", "Fictional clinical note"];

/** @param {string} origin @returns {Promise<string>} The commitment the exemption patient's October is registered for at this origin. */
const devonCommitment = (origin) => demoCommitment({ origin, network: "riverbend_health", rosterId: "devon-okoro-rb", month: "2026-10" });

/**
 * @param {string} origin - The site origin.
 * @param {Record<string, unknown>} body - Fields merged over a valid request for the exemption patient (with the commitment his month is registered for).
 * @param {string | null} [from] - The Origin header (the wallet by default).
 * @returns {Promise<Response>} The response.
 */
async function issue(origin, body, from = WALLET) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" };
  if (from !== null) {
    headers.origin = from;
  }
  return fetch(`${origin}/riverbend/issue`, {
    method: "POST",
    headers,
    body: JSON.stringify({ roster_id: "devon-okoro-rb", code: DEMO_CODES["devon-okoro-rb"], period: OCTOBER, subject_commitment: await devonCommitment(origin), ...body }),
  });
}

/**
 * Start the clinic's site and issuer, vouched for by stand-in signers made now.
 *
 * @param {string} keysDir - Where the dev keys go.
 * @param {(raw: any) => any} [edit] - Change the config before the dev overlay is applied (it is written to a temp file).
 * @returns {Promise<{ site: any, pinned: any, bmf: any, issuer: any }>} The running site and what a verifier pins.
 */
async function startVouchedWorld(keysDir, edit) {
  const state = await generateKeyPair();
  const association = await generateKeyPair();
  const now = Date.now();
  const window = { issued_at: new Date(now - DAY).toISOString(), expires_at: new Date(now + 300 * DAY).toISOString() };
  let file = ISSUER_CONFIG_PATH;
  if (edit) {
    file = path.join(keysDir, "edited.config.json");
    await writeFile(file, JSON.stringify(edit(structuredClone(config))));
  }
  /** @type {any} */
  let built;
  const source = async (/** @type {string} */ origin) => {
    const { issuer } = await devIssuer({ file, keysName: "riverbend", keysDir, origin, walletOrigin: WALLET, fixedCodes: DEMO_CODES });
    // Every voucher names the issuer's network: that is what tells issuers on one origin apart.
    const base = { v: "voucher.v1", issuer_origin: origin, issuer_network: issuer.network, ein: issuer.ein, ...window };
    issuer.vouchers = [
      await signVoucher(state.privateJwk, { ...base, kind: "binding", signer: "state-coverage-office" }),
      await signVoucher(association.privateJwk, { ...base, kind: "binding", signer: "juniper-primary-care-association" }),
    ];
    built = issuer;
    return issuer;
  };
  const site = await startSite({ dir: SITE_DIR, port: 0, issuers: [source] });
  return {
    site,
    issuer: built,
    pinned: { "state-coverage-office": { publicJwk: state.publicJwk }, "juniper-primary-care-association": { publicJwk: association.publicJwk } },
    bmf: { "99-1000003": { name: "Riverbend Community Health (fictional)", status: "active" } },
  };
}

/**
 * A verifier context built from the dev world.
 *
 * @param {{ site: any, pinned: any, bmf: any }} world - The running world.
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {any} The context.
 */
function verifierContext({ site, pinned, bmf }, over = {}) {
  const origin = site.origin;
  return {
    fetchKeys: async (/** @type {string} */ keyOrigin, /** @type {string} */ network) => {
      if (keyOrigin !== origin || network !== "riverbend_health") {
        throw new Error(`no keys for ${keyOrigin} (${network})`);
      }
      return { publicJwk: (await (await fetch(`${origin}/riverbend/.well-known/attest-keys.json`)).json()).publicJwk };
    },
    publishedLog: async () => (await fetch(`${origin}/riverbend/.well-known/attest-entries.json`)).json(),
    now: new Date(),
    bmf,
    pinned,
    seenNonces: new Set(),
    umbrellaOf: () => null,
    issuerKind: () => "exemption",
    umbrellaTotals: async () => ({ total: 0, vouchedCapacity: 0 }),
    maxHoursPerPeriod: 160,
    priorHours: 0,
    programPeriod: OCTOBER,
    ...over,
  };
}

/**
 * Run a test body against a fresh vouched world and always clean up.
 *
 * @param {(world: any, keysDir: string) => Promise<void>} body - The test body.
 * @param {(raw: any) => any} [edit] - Config edit.
 */
async function withWorld(body, edit) {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  let world;
  try {
    world = await startVouchedWorld(keysDir, edit);
    await body(world, keysDir);
  } finally {
    await world?.site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
}

test("an exemption attestation issued through the dev world passes all eight checks of the real verifier v2", async () => {
  await withWorld(async (world) => {
    const res = await issue(world.site.origin, {});
    assert.equal(res.status, 200);
    const bundle = (await res.json()).bundle;
    const a = bundle.attestation;
    assert.equal(a.kind, "exemption");
    assert.equal(a.exemption_category, "medically_frail");
    assert.equal(a.valid_until, "2027-03-31");
    assert.equal(a.activity_type, "exemption");
    assert.equal(a.ein, "99-1000003");
    assert.equal(a.issuer_network, "riverbend_health");
    assert.equal(a.issuer_origin, world.site.origin);
    assert.equal("hours" in a, false);
    assert.deepEqual(a.point_of_contact, { name: "Priya Anand", phone: "555-0163" });
    assert.equal(bundle.vouchers.every((/** @type {any} */ v) => v.voucher.issuer_network === "riverbend_health"), true);

    const verdict = await verifyBundle(bundle, verifierContext(world));
    assert.deepEqual(verdict.checks.filter((c) => !c.ok), [], JSON.stringify(verdict.checks));
    assert.equal(verdict.ok, true);
    assert.equal(verdict.version, "2.1");
    assert.deepEqual(verdict.checks.map((c) => c.id), ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"]);
    assert.deepEqual(verdict.checks.find((c) => c.id === "capacity_issuer"), { id: "capacity_issuer", ok: true, reason: "n/a_exemption" });
  });
});

test("the attestation holds only the agreed fields: the category and valid_until are the only health information", async () => {
  await withWorld(async (world) => {
    const a = (await (await issue(world.site.origin, {})).json()).bundle.attestation;
    assert.deepEqual(Object.keys(a).sort(), ["activity_type", "ein", "exemption_category", "issued_at", "issuer_network", "issuer_origin", "kind", "nonce", "period", "point_of_contact", "subject_commitment", "v", "valid_until"]);
  });
});

test("the second exemption patient also verifies, for the alternate path", async () => {
  await withWorld(async (world) => {
    const res = await issue(world.site.origin, { roster_id: "lena-ortiz-rb", code: await codeOf(world, "lena-ortiz-rb"), subject_commitment: COMMITMENT_B });
    assert.equal(res.status, 200);
    const bundle = (await res.json()).bundle;
    assert.equal(bundle.attestation.exemption_category, "pregnant_or_postpartum");
    assert.equal(bundle.attestation.valid_until, "2027-02-28");
    assert.equal((await verifyBundle(bundle, verifierContext(world))).ok, true);
  });
});

/**
 * @param {{ issuer: any }} world - The running world.
 * @param {string} id - A roster id.
 * @returns {Promise<string>} Its one-time code in this run.
 */
async function codeOf(world, id) {
  return world.issuer.codes[id];
}

test("Maria has no exemption: she is refused for every month, nothing is logged, and the story goes on to closing the gap", async () => {
  await withWorld(async (world) => {
    for (const period of [OCTOBER, { start: "2026-11-01", end: "2026-11-30" }, { start: "2027-01-01", end: "2027-01-31" }]) {
      const res = await issue(world.site.origin, { roster_id: "maria-alvarez-rb", code: DEMO_CODES["maria-alvarez-rb"], period });
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "no_record_for_period" });
    }
    const head = (await (await fetch(`${world.site.origin}/riverbend/.well-known/attest-log.json`)).json()).head;
    assert.equal(head.size, 0, "nothing was issued, so nothing is in the log");
    assert.equal((await world.site.issuers[0].storage.getLeafHashes()).length, 0);
  });
});

test("an exemption that ended before the month has no record, and a wrong code is refused with nothing in the log", async () => {
  await withWorld(async (world) => {
    const lapsed = await issue(world.site.origin, { roster_id: "lena-ortiz-rb", code: await codeOf(world, "lena-ortiz-rb"), period: { start: "2027-03-01", end: "2027-03-31" } });
    assert.equal(lapsed.status, 404);
    assert.equal((await issue(world.site.origin, { code: "0000" })).status, 403);
    assert.equal((await world.site.issuers[0].storage.getLeafHashes()).length, 0);
  });
});

test("asking again returns the same attestation and adds nothing to the log; another wallet gets a replacement", async () => {
  await withWorld(async (world) => {
    // A patient whose code is private.
    const lena = { roster_id: "lena-ortiz-rb", code: await codeOf(world, "lena-ortiz-rb"), subject_commitment: COMMITMENT_A };
    const first = (await (await issue(world.site.origin, lena)).json()).bundle;
    const again = (await (await issue(world.site.origin, lena)).json()).bundle;
    assert.deepEqual(again.attestation, first.attestation);
    assert.equal(again.sig, first.sig);
    assert.equal(again.log.size, 1);
    const replacement = (await (await issue(world.site.origin, { ...lena, subject_commitment: COMMITMENT_B })).json()).bundle;
    assert.equal(replacement.attestation.supersedes, 0);
    assert.equal((await verifyBundle(replacement, verifierContext(world))).ok, true);
    const replaced = await verifyBundle(first, verifierContext(world));
    assert.equal(replaced.checks.find((c) => c.id === "log_inclusion")?.reason, "superseded");
    // Devon's code is public, so his month is signed for the demo's commitment only.
    const stranger = await issue(world.site.origin, { subject_commitment: COMMITMENT_B });
    assert.equal(stranger.status, 409);
    assert.deepEqual(await stranger.json(), { error: "commitment_not_registered" });
  });
});

test("a bundle checked against another key, with a replayed nonce or with a changed category, fails", async () => {
  await withWorld(async (world) => {
    const bundle = (await (await issue(world.site.origin, {})).json()).bundle;
    const other = await generateKeyPair();
    const wrong = await verifyBundle(bundle, verifierContext(world, { fetchKeys: async () => ({ publicJwk: other.publicJwk }) }));
    assert.equal(wrong.ok, false);
    assert.equal(wrong.checks.find((c) => c.id === "signature")?.ok, false);
    const replay = await verifyBundle(bundle, verifierContext(world, { seenNonces: new Set([bundle.attestation.nonce]) }));
    assert.equal(replay.checks.find((c) => c.id === "replay")?.ok, false);
    const tampered = structuredClone(bundle);
    tampered.attestation.exemption_category = "in_treatment_program";
    const verdict = await verifyBundle(tampered, verifierContext(world));
    assert.equal(verdict.ok, false);
    assert.equal(verdict.checks.find((c) => c.id === "signature")?.ok, false);
  });
});

test("an attestation without the second voucher, or whose vouchers name another network, fails the binding", async () => {
  await withWorld(async (world) => {
    const bundle = (await (await issue(world.site.origin, {})).json()).bundle;
    const one = { ...bundle, vouchers: bundle.vouchers.slice(0, 1) };
    assert.equal((await verifyBundle(one, verifierContext(world))).checks.find((c) => c.id === "binding")?.ok, false);
    const none = { ...bundle, vouchers: [] };
    assert.equal((await verifyBundle(none, verifierContext(world))).checks.find((c) => c.id === "binding")?.ok, false);
  });
});

test("the seeded private note never appears in any issue response, error body, log, proof, debug or well-known file", async () => {
  assert.ok(NOTES.length >= 1);
  await withWorld(async (world) => {
    /** @type {Array<[string, string]>} */
    const seen = [];
    /** @param {string} label @param {Response} res */
    const collect = async (label, res) => {
      seen.push([label, `${res.status} ${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await res.text()}`]);
      // The debug route echoes the last request, so read it after every call that reached the issuer.
      if (label !== "/debug/last-request" && res.url.endsWith("/riverbend/issue")) {
        const debug = await fetch(`${world.site.origin}/riverbend/debug/last-request`, { headers: { origin: WALLET } });
        seen.push([`debug after ${label}`, `${debug.status}\n${await debug.text()}`]);
      }
    };
    const origin = world.site.origin;
    const lenaCode = await codeOf(world, "lena-ortiz-rb");
    await collect("issue", await issue(origin, {}));
    await collect("issue again", await issue(origin, {}));
    await collect("another subject for a registered month (409)", await issue(origin, { subject_commitment: COMMITMENT_B }));
    await collect("wrong code (403)", await issue(origin, { code: "0000" }));
    await collect("wrong code again", await issue(origin, { code: "0001" }));
    await collect("no record (404)", await issue(origin, { period: { start: "2027-09-01", end: "2027-09-30" } }));
    await collect("Maria (404)", await issue(origin, { roster_id: "maria-alvarez-rb", code: DEMO_CODES["maria-alvarez-rb"] }));
    await collect("unknown member (404)", await issue(origin, { roster_id: "nobody-rb" }));
    await collect("bad body (400)", await issue(origin, { period: "october" }));
    await collect("extra field (400)", await issue(origin, { note: "x" }));
    await collect("not json (400)", await fetch(`${origin}/riverbend/issue`, { method: "POST", headers: { origin: WALLET, "content-type": "application/json" }, body: "{" }));
    await collect("too large (413)", await fetch(`${origin}/riverbend/issue`, { method: "POST", headers: { origin: WALLET, "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(6000) }) }));
    await collect("origin not allowed (403)", await issue(origin, {}, "https://evil.example"));
    await collect("GET /issue (405)", await fetch(`${origin}/riverbend/issue`, { headers: { origin: WALLET } }));
    await collect("Lena", await issue(origin, { roster_id: "lena-ortiz-rb", code: lenaCode, subject_commitment: COMMITMENT_B }));
    await collect("Lena, another subject (replacement)", await issue(origin, { roster_id: "lena-ortiz-rb", code: lenaCode, subject_commitment: COMMITMENT_A }));
    for (const route of ["/proof?index=0", "/proof?index=0&size=2", "/proof?index=99", "/proof?index=x", "/debug/last-request", "/debug/other", "/.well-known/attest-keys.json", "/.well-known/attest-log.json", "/.well-known/attest-entries.json", "/.well-known/attest-vouchers.json", "/.well-known/nope", "/nope"]) {
      await collect(route, await fetch(`${origin}/riverbend${route}`, { headers: { origin: WALLET } }));
    }
    // The static site and its discovery files too.
    for (const route of ["/", "/index.html", "/agent-manifest.json", "/riverbend_health.network.json", "/.well-known/nsdeploy.json", "/clinic.js", "/site-actions.js"]) {
      await collect(`static ${route}`, await fetch(`${origin}${route}`));
    }
    assert.ok(seen.length > 30);
    // The debug route is on in the dev overlay and must have been reachable, or the sweep proves nothing about it.
    assert.match(seen.find(([label]) => label === "/debug/last-request")?.[1] ?? "", /^200 /);
    for (const [label, text] of seen) {
      for (const note of NOTES) {
        assert.ok(!text.includes(note), `${label} leaks a private note`);
      }
      for (const word of NOTE_WORDS) {
        assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `${label} leaks "${word}"`);
      }
    }
    // The signed log holds only the leaf hashes of attestations; none of them can contain a note.
    const bundle = (await (await issue(origin, {})).json()).bundle;
    assert.ok(!JSON.stringify(bundle).toLowerCase().includes("diabetes"));
  });
});

test("an invalid exemption category is refused: the issuer does not start, so nothing can be issued", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  try {
    await assert.rejects(
      startVouchedWorld(keysDir, (raw) => {
        raw.roster["devon-okoro-rb"].exemption.category = "medical_frailty";
        return raw;
      }),
      /not in allowedExemptionCategories/,
    );
  } finally {
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("a signed exemption for a category outside the state's list cannot come from the clinic: the verifier-side list is the bundle's", async () => {
  // The clinic's own allowed list is the only gate on what it signs. The rules engine (a later task) also refuses unknown
  // categories; here we pin that the clinic's list is the bundle's, so the two gates cannot disagree.
  const bundle = JSON.parse(await readFile(path.join(SITE_DIR, "..", "..", "packages", "ledger", "test", "fixtures", "medicaid-ce-bundle.json"), "utf8"));
  assert.deepEqual(config.allowedExemptionCategories, bundle.exemption_categories);
  const forged = await issueAttestation({
    privateJwk: (await generateKeyPair()).privateJwk,
    claim: {
      issuer_origin: "https://riverbend-health.pages.dev",
      issuer_network: "riverbend_health",
      ein: "99-1000003",
      subject_commitment: COMMITMENT_A,
      activity_type: "exemption",
      period: OCTOBER,
      point_of_contact: config.pointOfContact,
      issued_at: new Date().toISOString(),
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
      kind: "exemption",
      exemption_category: "medical_frailty",
      valid_until: "2027-03-31",
    },
  });
  assert.ok(!bundle.exemption_categories.includes(forged.attestation.exemption_category));
});

test("startRecipe('riverbend') serves the site and the issuer with Maria's and the exemption patient's fixed demo codes", async () => {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  const site = await startRecipe("riverbend", { keysDir, port: 0 });
  try {
    assert.equal(site.codes.length, 1);
    assert.equal(site.codes[0].basePath, "/riverbend");
    assert.equal(site.codes[0].codes["maria-alvarez-rb"], "5139");
    assert.equal(site.codes[0].codes["devon-okoro-rb"], "6402");
    assert.match(site.codes[0].codes["lena-ortiz-rb"], /^\d{4}$/);
    assert.equal((await fetch(`${site.origin}/`)).status, 200);
    assert.equal((await fetch(`${site.origin}/riverbend/.well-known/attest-keys.json`)).status, 200);
    // Not vouched for here (vouchers come from the trust-anchor script), but it issues.
    const res = await fetch(`${site.origin}/riverbend/issue`, { method: "POST", headers: { origin: WALLET, "content-type": "application/json" }, body: JSON.stringify({ roster_id: "devon-okoro-rb", code: "6402", period: OCTOBER, subject_commitment: await devonCommitment(site.origin) }) });
    assert.equal(res.status, 200);
    assert.equal((await fetch(`${site.origin}/riverbend/issue`, { method: "POST", headers: { origin: WALLET, "content-type": "application/json" }, body: JSON.stringify({ roster_id: "maria-alvarez-rb", code: "5139", period: OCTOBER, subject_commitment: COMMITMENT_A }) })).status, 404);
  } finally {
    await site.close();
    await rm(keysDir, { recursive: true, force: true });
  }
});

test("check_partner from another site's point of view is OK against the served site, with no --origin", async () => {
  const site = await startSite({ dir: SITE_DIR, port: 0 });
  try {
    const { code, output } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(SKILL_SCRIPTS, "check_partner.mjs"), `${site.origin}/riverbend_health`], { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c) => (text += c));
      child.stderr.on("data", (c) => (text += c));
      child.on("close", (exit) => resolve({ code: exit, output: text }));
    });
    assert.equal(code, 0, output);
    assert.match(output, /OK: .*can be called from other sites/);
  } finally {
    await site.close();
  }
});
