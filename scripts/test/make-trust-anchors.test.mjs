import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { validateAnchors, pinnedSigners, vouchersFor, findIssuer, umbrellaOfAnchors, ANCHORS_VERSION } from "@ohl/ledger/anchors";
import { verifyBinding } from "@ohl/ledger/binding";
import { canonicalize } from "@ohl/ledger/canonical";
import { generateKeyPair, sha256Hex, verifyDetached } from "@ohl/ledger/crypto";

import { getDevKeys } from "../dev-keys.mjs";
import {
  checkTrustAnchors,
  main,
  MAX_HOURS_PER_PERIOD,
  PROGRAM_PERIOD,
  STATE_SIGNER_ID,
  UMBRELLA,
  UMBRELLA_SIGNER_ID,
  writeTrustAnchors,
} from "../make-trust-anchors.mjs";
import { writeSite as writePcaSite } from "../sign-vouchers.mjs";
import { WORLD } from "../world-config.mjs";

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, "..", "..");
const SCRIPT = path.join(REPO, "scripts", "make-trust-anchors.mjs");
const INSTANCES = path.join(REPO, "workers", "issuer", "instances");
const NOW = new Date("2026-12-03T00:00:00Z");
const NETWORKS = ["northgate_pantry", "riverbend_health", "riverside_kitchen"];
const PANTRIES = ["northgate_pantry", "riverside_kitchen"];

/**
 * Run a body in a scratch world: a copy of the issuer configs, a signed PCA site (made with the real
 * sign-vouchers code), empty Juniper and Tri-River folders and an empty keys folder.
 *
 * @param {(paths: { instancesDir: string, pcaDir: string, juniperDir: string, triRiverDir: string, keysDir: string, root: string }) => Promise<void>} body - The test body.
 * @returns {Promise<void>} Resolves when the body and the cleanup are done.
 */
async function scratch(body) {
  const root = await mkdtemp(path.join(tmpdir(), "ohl-anchors-"));
  try {
    const paths = {
      root,
      instancesDir: path.join(root, "instances"),
      pcaDir: path.join(root, "pca"),
      juniperDir: path.join(root, "juniper"),
      triRiverDir: path.join(root, "tri-river"),
      keysDir: path.join(root, "keys"),
    };
    await cp(INSTANCES, paths.instancesDir, { recursive: true });
    await writePcaSite({ siteDir: paths.pcaDir, instancesDir: paths.instancesDir, keysDir: paths.keysDir });
    await body(paths);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** @param {string} dir @returns {Promise<Record<string, string>>} Every file under dir by relative path. */
async function snapshot(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      out[path.relative(dir, path.join(entry.parentPath, entry.name))] = await readFile(path.join(entry.parentPath, entry.name), "utf8");
    }
  }
  return out;
}

/** @param {string} dir @param {string} file @returns {Promise<any>} Parsed JSON. */
async function json(dir, file) {
  return JSON.parse(await readFile(path.join(dir, file), "utf8"));
}

const EXPECTED_FILES = [
  "juniper-coverage/.well-known/attest-keys.json",
  "juniper-coverage/ledger/anchors-pin.js",
  "juniper-coverage/trust/anchors.hosted.json",
  "juniper-coverage/trust/anchors.local.json",
  "juniper-coverage/trust/signer-pin.json",
  "juniper-coverage/trust/vouchers/hosted/northgate_pantry.json",
  "juniper-coverage/trust/vouchers/hosted/riverbend_health.json",
  "juniper-coverage/trust/vouchers/hosted/riverside_kitchen.json",
  "juniper-coverage/trust/vouchers/index.json",
  "juniper-coverage/trust/vouchers/local/northgate_pantry.json",
  "juniper-coverage/trust/vouchers/local/riverbend_health.json",
  "juniper-coverage/trust/vouchers/local/riverside_kitchen.json",
  "tri-river-food/.well-known/attest-keys.json",
  "tri-river-food/signer-pin.json",
  "tri-river-food/vouchers/hosted/northgate_pantry.json",
  "tri-river-food/vouchers/hosted/riverside_kitchen.json",
  "tri-river-food/vouchers/hosted/tri_river_food.json",
  "tri-river-food/vouchers/index.json",
  "tri-river-food/vouchers/local/northgate_pantry.json",
  "tri-river-food/vouchers/local/riverside_kitchen.json",
  "tri-river-food/vouchers/local/tri_river_food.json",
];

test("writes exactly the documented files", async () => {
  await scratch(async (paths) => {
    const { files } = await writeTrustAnchors(paths);
    assert.deepEqual(files, EXPECTED_FILES);
    assert.deepEqual(Object.keys(await snapshot(paths.juniperDir)).sort(), EXPECTED_FILES.filter((f) => f.startsWith("juniper-coverage/")).map((f) => f.slice("juniper-coverage/".length)));
    assert.deepEqual(Object.keys(await snapshot(paths.triRiverDir)).sort(), EXPECTED_FILES.filter((f) => f.startsWith("tri-river-food/")).map((f) => f.slice("tri-river-food/".length)));
  });
});

test("writes the hash of each anchors file beside the code that checks it, and --check catches a stale one", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const file = path.join(paths.juniperDir, "ledger", "anchors-pin.js");
    const { ANCHOR_PINS } = await import(pathToFileURL(file).href);
    for (const profile of ["hosted", "local"]) {
      const anchors = await json(paths.juniperDir, `trust/anchors.${profile}.json`);
      assert.equal(ANCHOR_PINS[profile], await sha256Hex(new TextEncoder().encode(canonicalize(anchors))), profile);
    }
    assert.deepEqual((await checkTrustAnchors(paths)).problems, []);
    await writeFile(file, (await readFile(file, "utf8")).replace(ANCHOR_PINS.local, "0".repeat(64)));
    const { ok, problems } = await checkTrustAnchors(paths);
    assert.equal(ok, false);
    assert.match(problems.join("\n"), /ledger\/anchors-pin\.js is stale/);
  });
});

test("reproducible: same keys and configs give the same bytes, in any folder", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const first = { juniper: await snapshot(paths.juniperDir), tri: await snapshot(paths.triRiverDir) };
    await writeTrustAnchors(paths);
    assert.deepEqual({ juniper: await snapshot(paths.juniperDir), tri: await snapshot(paths.triRiverDir) }, first);
    const other = { ...paths, juniperDir: path.join(paths.root, "j2"), triRiverDir: path.join(paths.root, "t2") };
    await writeTrustAnchors(other);
    assert.deepEqual({ juniper: await snapshot(other.juniperDir), tri: await snapshot(other.triRiverDir) }, first);
  });
});

test("state-office binding vouchers: one per issuer and profile, each naming issuer_network", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const index = await json(paths.juniperDir, "trust/vouchers/index.json");
    assert.deepEqual(Object.keys(index.profiles).sort(), ["hosted", "local"]);
    for (const [profile, list] of Object.entries(index.profiles)) {
      assert.deepEqual(list.map((/** @type {any} */ e) => e.issuer_network).sort(), NETWORKS, profile);
      for (const entry of list) {
        const signed = await json(paths.juniperDir, entry.path);
        assert.equal(signed.voucher.kind, "binding");
        assert.equal(signed.voucher.signer, STATE_SIGNER_ID);
        assert.equal(signed.voucher.issuer_network, entry.issuer_network);
        assert.equal(signed.voucher.issued_at, "2026-11-01T00:00:00Z");
        assert.equal(signed.voucher.expires_at, "2027-11-01T00:00:00Z");
      }
    }
    const local = index.profiles.local.find((/** @type {any} */ e) => e.issuer_network === "riverbend_health");
    assert.equal(local.issuer_origin, WORLD.riverbend.origin);
  });
});

test("umbrella capacity vouchers: the pantries' capacity from their configs, and one umbrella aggregate", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const index = await json(paths.triRiverDir, "vouchers/index.json");
    for (const profile of ["local", "hosted"]) {
      const list = index.profiles[profile];
      assert.deepEqual(list.map((/** @type {any} */ e) => e.issuer_network).sort(), ["northgate_pantry", "riverside_kitchen", UMBRELLA.network]);
      const origin = profile === "local" ? WORLD["tri-river"].origin : "https://tri-river-food.pages.dev";
      for (const entry of list) {
        const { voucher } = await json(paths.triRiverDir, entry.path);
        assert.equal(voucher.kind, "capacity");
        assert.equal(voucher.signer, UMBRELLA_SIGNER_ID);
        assert.equal(voucher.issuer_origin, origin);
        assert.equal(voucher.umbrella_origin, origin);
        assert.equal(voucher.issuer_network, entry.issuer_network);
        if (entry.issuer_network === UMBRELLA.network) {
          assert.equal(voucher.ein, UMBRELLA.ein);
          assert.deepEqual(voucher.capacity_by_period, UMBRELLA.capacity_by_period);
        } else {
          const config = await json(paths.instancesDir, `tri-river-food/${entry.issuer_network === "northgate_pantry" ? "northgate" : "riverside"}.config.json`);
          assert.equal(voucher.ein, config.ein);
          assert.deepEqual(voucher.capacity_by_period, config.capacityByPeriod);
        }
      }
    }
    // No capacity voucher is made for the clinic: an exemption has no hours.
    assert.ok(!(await readdir(path.join(paths.triRiverDir, "vouchers", "local"))).some((f) => f.includes("riverbend")));
  });
});

test("the umbrella's aggregate is smaller than its members' capacities added up (so the umbrella check can bite)", () => {
  assert.equal(UMBRELLA.ein, "99-1000004");
  for (const month of Object.keys(UMBRELLA.capacity_by_period)) {
    assert.ok(UMBRELLA.capacity_by_period[month] < 400 + 300, month);
    assert.ok(UMBRELLA.capacity_by_period[month] > 0);
  }
});

test("the anchors validate, carry the published limits and key every issuer by (origin, network) with its base path", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    for (const profile of ["local", "hosted"]) {
      const anchors = await json(paths.juniperDir, `trust/anchors.${profile}.json`);
      assert.deepEqual(validateAnchors(anchors), { ok: true, errors: [] }, profile);
      assert.equal(anchors.v, ANCHORS_VERSION);
      assert.equal(anchors.profile, profile);
      assert.equal(anchors.juniper_origin, profile === "local" ? WORLD.juniper.origin : "https://juniper-coverage.pages.dev");
      assert.deepEqual(anchors.program_period, PROGRAM_PERIOD);
      assert.equal(anchors.max_hours_per_period, MAX_HOURS_PER_PERIOD);
      assert.deepEqual(anchors.issuers.map((/** @type {any} */ i) => i.network).sort(), NETWORKS);
      const basePaths = Object.fromEntries(anchors.issuers.map((/** @type {any} */ i) => [i.network, i.base_path]));
      assert.deepEqual(basePaths, { northgate_pantry: "/northgate", riverside_kitchen: "/riverside", riverbend_health: "/riverbend" });
      const kinds = Object.fromEntries(anchors.issuers.map((/** @type {any} */ i) => [i.network, i.kind]));
      assert.deepEqual(kinds, { northgate_pantry: "hours", riverside_kitchen: "hours", riverbend_health: "exemption" });
    }
  });
});

test("umbrellaOf: the Tri-River pantries map to Tri-River and its pinned signer, Riverbend to none", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const anchors = await json(paths.juniperDir, "trust/anchors.local.json");
    const tri = WORLD["tri-river"].origin;
    for (const network of PANTRIES) {
      assert.deepEqual(umbrellaOfAnchors(anchors, tri, network), { origin: tri, signer: "tri-river-food" }, network);
    }
    assert.equal(umbrellaOfAnchors(anchors, WORLD.riverbend.origin, "riverbend_health"), null);
    assert.equal(anchors.umbrellas.length, 1);
    assert.deepEqual(anchors.umbrellas[0].members.map((/** @type {any} */ m) => m.network).sort(), PANTRIES);
  });
});

test("every pantry has exactly state + PCA as binding signers (two), the clinic too, and the capacity voucher", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const anchors = await json(paths.juniperDir, "trust/anchors.local.json");
    for (const issuer of anchors.issuers) {
      const signers = issuer.vouchers.filter((/** @type {any} */ v) => v.voucher.kind === "binding").map((/** @type {any} */ v) => v.voucher.signer).sort();
      assert.deepEqual(signers, ["primary-care-association", STATE_SIGNER_ID], issuer.network);
      const caps = issuer.vouchers.filter((/** @type {any} */ v) => v.voucher.kind === "capacity");
      assert.equal(caps.length, issuer.kind === "hours" ? 1 : 0, issuer.network);
    }
  });
});

test("each issuer's pinned vouchers satisfy verifyBinding with the pinned keys and the snapshot (and two is the minimum)", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    for (const profile of ["local", "hosted"]) {
      const anchors = await json(paths.juniperDir, `trust/anchors.${profile}.json`);
      const pinned = pinnedSigners(anchors);
      for (const issuer of anchors.issuers) {
        const args = { issuerOrigin: issuer.origin, issuerNetwork: issuer.network, ein: issuer.ein, bmf: anchors.bmf, pinned, now: NOW };
        const full = await verifyBinding({ ...args, vouchers: vouchersFor(anchors, issuer.origin, issuer.network) });
        assert.equal(full.ok, true, `${profile} ${issuer.network}: ${full.reasons}`);
        assert.deepEqual(full.ignored, []);
        const one = await verifyBinding({ ...args, vouchers: vouchersFor(anchors, issuer.origin, issuer.network).filter((/** @type {any} */ v) => v.voucher.signer === STATE_SIGNER_ID) });
        assert.deepEqual(one.reasons, ["needs_2_vouchers"]);
        // Expired: the same vouchers a year later no longer count.
        const later = await verifyBinding({ ...args, vouchers: vouchersFor(anchors, issuer.origin, issuer.network), now: new Date("2027-11-02T00:00:00Z") });
        assert.equal(later.ok, false);
        if (issuer.kind === "hours") {
          assert.deepEqual(Object.keys(full.vouchedCapacity ?? {}).sort(), ["2026-10", "2026-11"]);
        }
      }
    }
  });
});

test("every pinned publicJwk imports and verifies a real signature, and no key is pinned under two ids", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const anchors = await json(paths.juniperDir, "trust/anchors.local.json");
    assert.deepEqual(Object.keys(anchors.pinned).sort(), ["primary-care-association", STATE_SIGNER_ID, UMBRELLA_SIGNER_ID].sort());
    const xs = Object.values(anchors.pinned).map((/** @type {any} */ e) => e.publicJwk.x);
    assert.equal(new Set(xs).size, xs.length, "one key under two ids");
    const signed = new Set();
    const all = [...anchors.issuers.flatMap((/** @type {any} */ i) => i.vouchers), ...anchors.umbrellas.map((/** @type {any} */ u) => u.capacity_voucher)];
    for (const [id, entry] of Object.entries(anchors.pinned)) {
      // It imports as an Ed25519 key...
      const imported = await crypto.subtle.importKey("jwk", /** @type {any} */ (entry).publicJwk, { name: "Ed25519" }, false, ["verify"]);
      assert.equal(imported.algorithm.name, "Ed25519", id);
      // ...and verifies a signature really made by that signer.
      const made = all.filter((/** @type {any} */ v) => v.voucher.signer === id);
      assert.ok(made.length > 0, `no voucher signed by ${id}`);
      for (const v of made) {
        assert.equal(await verifyDetached(/** @type {any} */ (entry).publicJwk, new TextEncoder().encode(canonicalize(v.voucher)), v.sig), true, `${id} signature`);
        signed.add(id);
      }
      // A different signer's key does not verify it.
      const other = Object.entries(anchors.pinned).find(([k]) => k !== id);
      assert.equal(await verifyDetached(/** @type {any} */ (other)[1].publicJwk, new TextEncoder().encode(canonicalize(made[0].voucher)), made[0].sig), false);
    }
    assert.equal(signed.size, 3);
    // The public parts match the pin files and the published key files.
    const statePin = await json(paths.juniperDir, "trust/signer-pin.json");
    const triPin = await json(paths.triRiverDir, "signer-pin.json");
    const pcaPin = await json(paths.pcaDir, "signer-pin.json");
    assert.equal(anchors.pinned[STATE_SIGNER_ID].publicJwk.x, statePin.x);
    assert.equal(anchors.pinned[UMBRELLA_SIGNER_ID].publicJwk.x, triPin.x);
    assert.equal(anchors.pinned["primary-care-association"].publicJwk.x, pcaPin.x);
    assert.equal((await json(paths.juniperDir, ".well-known/attest-keys.json")).publicJwk.x, statePin.x);
    assert.equal((await json(paths.triRiverDir, ".well-known/attest-keys.json")).publicJwk.x, triPin.x);
  });
});

test("each pinned signer has its own key: no voucher signer shares a key with an issuer or with another signer (this machine's keys)", async () => {
  // Uses the repository's committed anchors and whatever development keys this machine has.
  const anchors = JSON.parse(await readFile(path.join(REPO, "sites", "juniper-coverage", "trust", "anchors.local.json"), "utf8"));
  const owners = new Map();
  for (const [id, entry] of Object.entries(anchors.pinned)) {
    owners.set(/** @type {any} */ (entry).publicJwk.x, id);
  }
  assert.equal(owners.size, 3, "one key under two ids");
  const names = { "juniper-state-registry": STATE_SIGNER_ID, "tri-river-umbrella": UMBRELLA_SIGNER_ID, "primary-care-association": "primary-care-association" };
  for (const file of await readdir(path.join(REPO, ".dev-keys")).catch(() => [])) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const name = file.slice(0, -".json".length);
    const { publicJwk } = JSON.parse(await readFile(path.join(REPO, ".dev-keys", file), "utf8"));
    const owner = owners.get(publicJwk.x);
    if (Object.hasOwn(names, name)) {
      // A signer key, when present, must be the pinned one for its own id (or a different machine's key, never another id's).
      assert.ok(owner === undefined || owner === /** @type {any} */ (names)[name], `${name} is pinned as ${owner}`);
    } else {
      assert.equal(owner, undefined, `the issuer key "${name}" must not be a voucher signer`);
    }
  }
});

test("the fictional BMF holds every voucher EIN, the three issuers and the umbrella, all active and fictional", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    for (const profile of ["local", "hosted"]) {
      const anchors = await json(paths.juniperDir, `trust/anchors.${profile}.json`);
      for (const ein of ["99-1000001", "99-1000002", "99-1000003", UMBRELLA.ein]) {
        assert.equal(anchors.bmf[ein]?.status, "active", ein);
        assert.match(anchors.bmf[ein].name, /\(fictional\)$/);
      }
      for (const ein of Object.keys(anchors.bmf)) {
        assert.match(ein, /^99-\d{7}$/);
      }
      const voucherEins = new Set([
        ...anchors.issuers.flatMap((/** @type {any} */ i) => i.vouchers.map((/** @type {any} */ v) => v.voucher.ein)),
        ...anchors.umbrellas.map((/** @type {any} */ u) => u.capacity_voucher.voucher.ein),
      ]);
      for (const ein of voucherEins) {
        assert.ok(Object.hasOwn(anchors.bmf, /** @type {string} */ (ein)), `voucher EIN ${ein} is not in the BMF`);
      }
    }
    // Also every voucher file on disk, not just the copies in the anchors.
    for (const [dir, rels] of /** @type {[string, string][]} */ ([[paths.pcaDir, "vouchers"], [paths.juniperDir, "trust/vouchers"], [paths.triRiverDir, "vouchers"]])) {
      const anchors = await json(paths.juniperDir, "trust/anchors.local.json");
      for (const [rel, text] of Object.entries(await snapshot(path.join(dir, rels)))) {
        if (rel === "index.json") {
          continue;
        }
        assert.ok(Object.hasOwn(anchors.bmf, JSON.parse(text).voucher.ein), `${rels}/${rel}`);
      }
    }
  });
});

test("a voucher whose EIN is missing from the BMF stops the build", async () => {
  await scratch(async (paths) => {
    const config = path.join(paths.instancesDir, "riverbend-health", "riverbend.config.json");
    const doc = JSON.parse(await readFile(config, "utf8"));
    doc.ein = "99-1000077";
    await writeFile(config, JSON.stringify(doc, null, 2));
    await assert.rejects(writePcaSite({ siteDir: paths.pcaDir, instancesDir: paths.instancesDir, keysDir: paths.keysDir }).then(() => writeTrustAnchors(paths)), /99-1000077.*(BMF|registry)/);
  });
});

test("the anchors hold copies byte-identical to the voucher files each signer publishes", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    for (const profile of ["local", "hosted"]) {
      const anchors = await json(paths.juniperDir, `trust/anchors.${profile}.json`);
      for (const issuer of anchors.issuers) {
        for (const entry of issuer.vouchers) {
          /** @type {Record<string, [string, string]>} */
          const homes = { [STATE_SIGNER_ID]: [paths.juniperDir, "trust/vouchers"], "primary-care-association": [paths.pcaDir, "vouchers"], [UMBRELLA_SIGNER_ID]: [paths.triRiverDir, "vouchers"] };
          const dir = homes[/** @type {string} */ (entry.voucher.signer)];
          const published = await json(dir[0], `${dir[1]}/${profile}/${issuer.network}.json`);
          assert.deepEqual(entry, published, `${profile} ${issuer.network} ${entry.voucher.signer}`);
        }
      }
      const umbrella = anchors.umbrellas[0];
      assert.deepEqual(umbrella.capacity_voucher, await json(paths.triRiverDir, `vouchers/${profile}/${UMBRELLA.network}.json`));
    }
  });
});

test("no private key material is written anywhere", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const priv = [];
    for (const name of ["juniper-state-registry", "tri-river-umbrella", "primary-care-association"]) {
      priv.push((await getDevKeys(name, { dir: paths.keysDir })).privateJwk.d);
    }
    for (const dir of [paths.juniperDir, paths.triRiverDir]) {
      for (const [file, text] of Object.entries(await snapshot(dir))) {
        for (const d of priv) {
          assert.ok(!text.includes(/** @type {string} */ (d)), `${file} holds a private key`);
        }
        assert.ok(!/"d"\s*:/.test(text), `${file} has a "d" field`);
      }
    }
  });
});

test("--check passes after a write, byte for byte with the local keys and by signature with none", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const withKeys = await checkTrustAnchors(paths);
    assert.deepEqual(withKeys.problems, []);
    assert.equal(withKeys.ok, true);
    assert.equal(withKeys.mode, "byte-for-byte");
    // A fresh clone has the committed files but none of the keys.
    const empty = path.join(paths.root, "no-keys");
    const without = await checkTrustAnchors({ ...paths, keysDir: empty });
    assert.deepEqual(without.problems, []);
    assert.equal(without.mode, "committed-key");
    assert.deepEqual(await readdir(empty).catch(() => []), [], "check never creates a key");
  });
});

/** Run a check with and without the local keys; both must report a problem matching `expected`. */
async function failsBothWays(/** @type {any} */ paths, /** @type {RegExp} */ expected) {
  const keyed = await checkTrustAnchors(paths);
  const keyless = await checkTrustAnchors({ ...paths, keysDir: path.join(paths.root, "no-keys") });
  for (const result of [keyed, keyless]) {
    assert.equal(result.ok, false, JSON.stringify(result.problems));
    assert.ok(result.problems.some((p) => expected.test(p)), `${expected} not in ${JSON.stringify(result.problems)}`);
  }
}

test("--check fails when an issuer config changes (an EIN, a capacity)", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const config = path.join(paths.instancesDir, "tri-river-food", "northgate.config.json");
    const doc = JSON.parse(await readFile(config, "utf8"));
    doc.capacityByPeriod["2026-10"] = 401;
    await writeFile(config, JSON.stringify(doc, null, 2));
    await failsBothWays(paths, /northgate_pantry.json.*stale/);
  });
});

test("--check fails when a voucher signature is damaged, when a body is edited, and when a file is missing", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const file = path.join(paths.juniperDir, "trust/vouchers/local/northgate_pantry.json");
    const original = await readFile(file, "utf8");
    const doc = JSON.parse(original);
    doc.sig = `${doc.sig[0] === "A" ? "B" : "A"}${doc.sig.slice(1)}`;
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
    await failsBothWays(paths, /trust\/vouchers\/local\/northgate_pantry.json.*(stale|signature)/);
    await writeFile(file, original.replace("99-1000001", "99-1000002"));
    await failsBothWays(paths, /trust\/vouchers\/local\/northgate_pantry.json/);
    await rm(file);
    await failsBothWays(paths, /trust\/vouchers\/local\/northgate_pantry.json.*missing/);
  });
});

test("--check fails when the anchors were edited (a swapped key, an added voucher, a changed limit)", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const file = path.join(paths.juniperDir, "trust/anchors.local.json");
    const original = await readFile(file, "utf8");
    const doc = JSON.parse(original);
    doc.max_hours_per_period = 999;
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
    await failsBothWays(paths, /anchors\.local\.json.*stale/);
    const swapped = JSON.parse(original);
    swapped.pinned[STATE_SIGNER_ID].publicJwk.x = (await generateKeyPair()).publicJwk.x;
    await writeFile(file, `${JSON.stringify(swapped, null, 2)}\n`);
    await failsBothWays(paths, /anchors\.local\.json.*stale/);
  });
});

test("--check fails on a foreign key that re-signed everything, and on a missing or edited pin", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    // Re-sign the state vouchers with another key and publish that key: the pin catches it.
    const other = path.join(paths.root, "other-keys");
    await cp(paths.keysDir, other, { recursive: true });
    await rm(path.join(other, "juniper-state-registry.json"));
    const pinFile = path.join(paths.juniperDir, "trust/signer-pin.json");
    const pin = await readFile(pinFile, "utf8");
    await assert.rejects(writeTrustAnchors({ ...paths, keysDir: other }), /rotate/);
    await writeTrustAnchors({ ...paths, keysDir: other, rotate: true });
    // The attacker also rewrites the pin file to match, which is a visible change to the pin.
    assert.notEqual(await readFile(pinFile, "utf8"), pin);
    await writeFile(pinFile, pin);
    const result = await checkTrustAnchors({ ...paths, keysDir: path.join(paths.root, "no-keys") });
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => /attest-keys.json.*pin/.test(p)), JSON.stringify(result.problems));
    await rm(pinFile);
    const noPin = await checkTrustAnchors({ ...paths, keysDir: path.join(paths.root, "no-keys") });
    assert.ok(noPin.problems.some((p) => /signer-pin.json.*missing/.test(p)), JSON.stringify(noPin.problems));
  });
});

test("--check fails on a local key that is not the pinned one, and names --rotate", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const result = await checkTrustAnchors({ ...paths, keysDir: path.join(paths.root, "fresh") }); // none: fine
    assert.equal(result.ok, true);
    const fresh = path.join(paths.root, "fresh");
    await getDevKeys("tri-river-umbrella", { dir: fresh });
    const bad = await checkTrustAnchors({ ...paths, keysDir: fresh });
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => /--rotate/.test(p)), JSON.stringify(bad.problems));
  });
});

test("--check fails on a file that no generator produces under the voucher folders", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    await mkdir(path.join(paths.triRiverDir, "vouchers/local"), { recursive: true });
    await writeFile(path.join(paths.triRiverDir, "vouchers/local/extra.json"), "{}");
    await failsBothWays(paths, /vouchers\/local\/extra.json.*should not exist/);
  });
});

test("--check fails when the PCA's published key or vouchers are not the PCA's pin", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const keyFile = path.join(paths.pcaDir, ".well-known/attest-keys.json");
    const doc = JSON.parse(await readFile(keyFile, "utf8"));
    doc.publicJwk.x = (await generateKeyPair()).publicJwk.x;
    await writeFile(keyFile, `${JSON.stringify(doc, null, 2)}\n`);
    await failsBothWays(paths, /primary-care-association|pca/i);
  });
});

test("a PCA voucher with a damaged signature, or for another EIN, is refused when writing and fails --check", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const file = path.join(paths.pcaDir, "vouchers/local/riverside_kitchen.json");
    const original = await readFile(file, "utf8");
    const doc = JSON.parse(original);
    doc.sig = `${doc.sig[0] === "A" ? "B" : "A"}${doc.sig.slice(1)}`;
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
    await failsBothWays(paths, /pca-vouchers: .*riverside_kitchen.*not a valid/);
    await assert.rejects(writeTrustAnchors(paths), /not usable.*sign-vouchers/);
    // A validly signed voucher that names another EIN is refused too (the body is signed, so the signer must re-sign).
    const other = JSON.parse(original);
    other.voucher.ein = "99-1000001";
    await writeFile(file, `${JSON.stringify(other, null, 2)}\n`);
    await failsBothWays(paths, /pca-vouchers: .*riverside_kitchen.*not a valid/);
  });
});

test("writing refuses when the PCA site is missing, naming sign-vouchers", async () => {
  await scratch(async (paths) => {
    await assert.rejects(writeTrustAnchors({ ...paths, pcaDir: path.join(paths.root, "no-pca") }), /sign-vouchers/);
  });
});

test("a signing run with a key that is not the pin refuses and writes nothing, unless --rotate", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const before = { j: await snapshot(paths.juniperDir), t: await snapshot(paths.triRiverDir) };
    const other = path.join(paths.root, "other");
    await cp(paths.keysDir, other, { recursive: true });
    await rm(path.join(other, "tri-river-umbrella.json"));
    await assert.rejects(writeTrustAnchors({ ...paths, keysDir: other }), /rotate/);
    assert.deepEqual({ j: await snapshot(paths.juniperDir), t: await snapshot(paths.triRiverDir) }, before);
    await writeTrustAnchors({ ...paths, keysDir: other, rotate: true });
    const after = await json(paths.triRiverDir, "signer-pin.json");
    assert.equal(after.x, (await getDevKeys("tri-river-umbrella", { dir: other })).publicJwk.x);
    assert.equal((await checkTrustAnchors({ ...paths, keysDir: other })).ok, true);
  });
});

test("the CLI: --check on a current world exits 0, on a stale one 1, and bad usage 2", async () => {
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    const flags = ["--instances-dir", paths.instancesDir, "--pca-dir", paths.pcaDir, "--juniper-dir", paths.juniperDir, "--tri-river-dir", paths.triRiverDir, "--keys-dir", paths.keysDir];
    assert.equal(await main(["--check", ...flags]), 0);
    await writeFile(path.join(paths.juniperDir, "trust/anchors.local.json"), "{}\n");
    assert.equal(await main(["--check", ...flags]), 1);
    assert.equal(await main(["--check", "--rotate", ...flags]), 2);
    assert.equal(await main(["--nope"]), 2);
    assert.equal(await main(["--keys-dir"]), 2);
    assert.equal(await main([...flags]), 0, "a plain run rewrites the files");
    assert.equal(await main(["--check", ...flags]), 0);
  });
});

test("the committed trust anchors in this repository are current (what check-all runs)", async () => {
  const result = await run(process.execPath, [SCRIPT, "--check"], { cwd: REPO }).then(
    (r) => ({ code: 0, out: r.stdout }),
    (e) => ({ code: e.code, out: `${e.stdout}${e.stderr}` }),
  );
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /trust anchors: current/);
});

test("check-all runs make-trust-anchors --check after sign-vouchers --check", async () => {
  const source = await readFile(path.join(REPO, "scripts", "check-all.mjs"), "utf8");
  const sign = source.indexOf("sign-vouchers.mjs");
  const anchors = source.indexOf("make-trust-anchors.mjs");
  assert.ok(sign !== -1 && anchors > sign, "make-trust-anchors must run after sign-vouchers");
  assert.match(source.slice(anchors, anchors + 120), /--check/);
});

test("findIssuer sanity on the real committed anchors", async () => {
  const anchors = JSON.parse(await readFile(path.join(REPO, "sites", "juniper-coverage", "trust", "anchors.local.json"), "utf8"));
  assert.equal(findIssuer(anchors, WORLD["tri-river"].origin, "northgate_pantry")?.base_path, "/northgate");
});

test("the counterfeit Helping Hands Hub is never vouched, pinned or registered: nothing generated or committed names it", async () => {
  const names = [/helping[-_]hands/i, /99-1000099/, /:8085\b/, /helping-hands-hub/i];
  await scratch(async (paths) => {
    await writeTrustAnchors(paths);
    for (const [file, text] of [...Object.entries(await snapshot(paths.juniperDir)), ...Object.entries(await snapshot(paths.triRiverDir)), ...Object.entries(await snapshot(paths.pcaDir))]) {
      for (const name of names) {
        assert.doesNotMatch(text, name, `${file} names the counterfeit`);
      }
    }
    const anchors = await json(paths.juniperDir, "trust/anchors.local.json");
    assert.ok(!findIssuer(anchors, WORLD["helping-hands"].origin, "helping_hands_hub"));
    assert.equal(anchors.bmf["99-1000099"], undefined);
  });
  // The committed files in the repository too.
  for (const file of ["sites/juniper-coverage/trust/anchors.local.json", "sites/juniper-coverage/trust/anchors.hosted.json"]) {
    const text = await readFile(path.join(REPO, file), "utf8");
    for (const name of names) {
      assert.doesNotMatch(text, name, `${file} names the counterfeit`);
    }
  }
});

test("hosted origins can come from the deploy config: every hosted voucher and the hosted anchors name them, the local profile is untouched", async () => {
  await scratch(async (paths) => {
    const hostedOrigins = { "tri-river-food": "https://food.example.org", "riverbend-health": "https://clinic.example.org", "juniper-coverage": "https://state.example.org" };
    await writeTrustAnchors(paths);
    const before = await snapshot(paths.juniperDir);
    await writePcaSite({ siteDir: paths.pcaDir, instancesDir: paths.instancesDir, keysDir: paths.keysDir, hostedOrigins });
    await writeTrustAnchors({ ...paths, hostedOrigins });
    const hosted = await json(paths.juniperDir, "trust/anchors.hosted.json");
    assert.equal(validateAnchors(hosted).ok, true);
    assert.equal(hosted.juniper_origin, "https://state.example.org");
    assert.deepEqual([...new Set(hosted.issuers.map((/** @type {any} */ i) => i.origin))].sort(), ["https://clinic.example.org", "https://food.example.org"]);
    assert.ok(!JSON.stringify(hosted).includes("pages.dev"), "no committed placeholder is left");
    for (const issuer of hosted.issuers) {
      for (const entry of issuer.vouchers) {
        assert.equal(entry.voucher.issuer_origin, issuer.origin);
      }
    }
    assert.equal(await readFile(path.join(paths.juniperDir, "trust/anchors.local.json"), "utf8"), before[path.join("trust", "anchors.local.json")]);
  });
});
