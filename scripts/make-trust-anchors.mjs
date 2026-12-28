// Build Juniper's pinned trust anchors from real public keys.
//
// Reads the issuer instance configs (`workers/issuer/instances/`), the Primary Care Association's
// published vouchers and pin (`sites/pca-vouchers/`, made by `sign-vouchers.mjs`) and two more
// development signing keys in the git-ignored `.dev-keys/`, and writes:
//
//   sites/juniper-coverage/                       Juniper's own signer (the provider registry)
//     .well-known/attest-keys.json                its public key
//     trust/signer-pin.json                       the one key it may be signed with (--rotate to change)
//     trust/vouchers/<profile>/<network>.json     one signed binding voucher per issuer
//     trust/vouchers/index.json                   the list of them
//     trust/anchors.<profile>.json                the pinned anchors the wallet and the caseworker page read
//   sites/tri-river-food/                         the Tri-River umbrella's signer
//     .well-known/attest-keys.json, signer-pin.json
//     vouchers/<profile>/<network>.json           capacity vouchers: one per pantry, plus the umbrella's own aggregate
//     vouchers/index.json
//
// The anchors (`trust-anchors.v1`, see `packages/ledger/src/anchors.js`) name three pinned voucher
// signers (the state registry, the Primary Care Association and the Tri-River umbrella), the fictional
// exempt-organization snapshot, every recognized issuer by (origin, network) with its base path and its
// vouchers, and the umbrella networks (who belongs to which, and the umbrella's own signed capacity).
// There are two profiles of the same data, because a voucher binds one exact origin: "local" names
// the origins the demo world serves, "hosted" the `*.pages.dev` placeholders in the issuer configs.
//
// Reproducible: issue and expiry dates are fixed constants (never the clock) and Ed25519 signatures are
// deterministic, so one set of keys and configs always gives the same bytes. `--check` writes nothing
// and creates no key; it fails when a committed file is stale or a signer is not the pinned one.
//
// Usage:
//   node scripts/make-trust-anchors.mjs [--check | --rotate] [--instances-dir <d>] [--pca-dir <d>]
//        [--juniper-dir <d>] [--tri-river-dir <d>] [--keys-dir <d>]
//
// Private keys live only in `.dev-keys/`, are used in memory and are never printed or written. A
// production deploy runs this with its own keys; this repository's vouchers are demo data.

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ANCHORS_VERSION, validateAnchors } from "@ohl/ledger/anchors";
import { validateVoucherShape } from "@ohl/ledger/binding";
import { canonicalize } from "@ohl/ledger/canonical";
import { sha256Hex, signDetached, verifyDetached } from "@ohl/ledger/crypto";

import { DEV_KEYS_DIR, getDevKeys } from "./dev-keys.mjs";
import { EXPIRES_AT, ISSUED_AT, SIGNER_ID as PCA_SIGNER_ID, UNVOUCHED_INSTANCES, WORLD_SITE_OF_INSTANCE } from "./sign-vouchers.mjs";
import { WORLD } from "./world-config.mjs";

/** @typedef {import("@ohl/ledger/crypto").Ed25519Jwk} Ed25519Jwk */
/** @typedef {import("@ohl/ledger/binding").Voucher} Voucher */
/** @typedef {import("@ohl/ledger/binding").SignedVoucher} SignedVoucher */
/** @typedef {"juniper" | "triRiver"} SiteKey */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Juniper's provider-registry signer: the state office that binds each issuer's domain to its EIN. */
export const STATE_SIGNER_ID = "state-coverage-office";
export const STATE_KEYS_NAME = "juniper-state-registry";
export const STATE_SIGNER_NAME = "Juniper Coverage Office provider registry (fictional)";
/** The Tri-River umbrella's signer. It is a different key from the two pantries' issuer keys. */
export const UMBRELLA_SIGNER_ID = "tri-river-food";
export const UMBRELLA_KEYS_NAME = "tri-river-umbrella";
export const UMBRELLA_SIGNER_NAME = "Tri-River Food Network (fictional)";

/**
 * The umbrella network. Its aggregate is deliberately smaller than the pantries' capacities added up
 * (400 + 300), because members share volunteers and a kitchen: that gap is what the network check
 * stops an insider from filling by spreading hours over siblings. A fictional policy number.
 */
export const UMBRELLA = Object.freeze({
  instance: "tri-river-food",
  network: "tri_river_food",
  ein: "99-1000004",
  capacity_by_period: /** @type {Readonly<Record<string, number>>} */ (Object.freeze({ "2026-10": 500, "2026-11": 500 })),
});

/** The dates Juniper's program covers for the demo (the verifier's `programPeriod`). Fictional. */
export const PROGRAM_PERIOD = Object.freeze({ start: "2026-10-01", end: "2027-03-31" });
/** The most hours one member may be credited for one period (the verifier's plausibility cap). Fictional policy. */
export const MAX_HOURS_PER_PERIOD = 240;

/** Juniper's own origin when hosted (a placeholder; the local one comes from the world config). */
export const JUNIPER_HOSTED_ORIGIN = "https://juniper-coverage.pages.dev";

/** The fictional exempt-organization snapshot. Not IRS data; the 99-xxxxxxx range is not a real EIN range. */
export const BMF = /** @type {Readonly<Record<string, Readonly<{ name: string, status: string }>>>} */ (Object.freeze({
  "99-1000001": Object.freeze({ name: "Northgate Community Pantry (fictional)", status: "active" }),
  "99-1000002": Object.freeze({ name: "Riverside Community Kitchen (fictional)", status: "active" }),
  "99-1000003": Object.freeze({ name: "Riverbend Care Clinic (fictional)", status: "active" }),
  "99-1000004": Object.freeze({ name: "Tri-River Food Network (fictional)", status: "active" }),
  "99-1000090": Object.freeze({ name: "Lapsed Helpers Society (fictional)", status: "revoked" }),
}));

const NOTE = "FICTIONAL DEMO DATA. The State of Juniper, every organization and EIN, and every key here are invented; the keys are throwaway development keys. Not IRS data.";
const PROFILES = ["hosted", "local"];

/** The module that holds the hash of each anchors file, in a site's copy of the ledger library. */
const PIN_FILE = "ledger/anchors-pin.js";
/** The same module where the repository's own anchors are also pinned: the library and the other sites' copies. */
const OTHER_PIN_FILES = ["packages/ledger/src/anchors-pin.js", "sites/hours-wallet/ledger/anchors-pin.js", "sites/helping-hands-hub/ledger/anchors-pin.js"].map((file) => path.join(REPO_ROOT, file));

/**
 * @param {Map<string, string>} anchors - Anchors file text by `trust/anchors.<profile>.json`.
 * @returns {Promise<string>} The pin module for them.
 */
async function pinModule(anchors) {
  const lines = [];
  for (const [file, text] of anchors) {
    const profile = file.split(".")[1];
    lines.push(`  ${profile}: "${await sha256Hex(new TextEncoder().encode(canonicalize(JSON.parse(text))))}",`);
  }
  return `// Written by scripts/make-trust-anchors.mjs: do not edit. The SHA-256 of each published anchors file (of its
// canonical JSON), which anchorsMatchPin in anchors.js requires before the file is used.
export const ANCHOR_PINS = Object.freeze({
${lines.sort().join("\n")}
});
`;
}

const DEFAULT_DIRS = {
  instancesDir: path.join(REPO_ROOT, "workers", "issuer", "instances"),
  pcaDir: path.join(REPO_ROOT, "sites", "pca-vouchers"),
  juniperDir: path.join(REPO_ROOT, "sites", "juniper-coverage"),
  triRiverDir: path.join(REPO_ROOT, "sites", "tri-river-food"),
  keysDir: DEV_KEYS_DIR,
};

/** @type {Record<SiteKey, { label: string, voucherDir: string, keysFile: string, pinFile: string, owned: string }>} */
const LAYOUT = {
  juniper: { label: "juniper-coverage", voucherDir: "trust/vouchers", keysFile: ".well-known/attest-keys.json", pinFile: "trust/signer-pin.json", owned: "trust" },
  triRiver: { label: "tri-river-food", voucherDir: "vouchers", keysFile: ".well-known/attest-keys.json", pinFile: "signer-pin.json", owned: "vouchers" },
};

/** @type {Record<SiteKey, { id: string, keysName: string, name: string, dir: keyof typeof DEFAULT_DIRS, kind: "binding" | "capacity" }>} */
const SIGNERS = {
  juniper: { id: STATE_SIGNER_ID, keysName: STATE_KEYS_NAME, name: STATE_SIGNER_NAME, dir: "juniperDir", kind: "binding" },
  triRiver: { id: UMBRELLA_SIGNER_ID, keysName: UMBRELLA_KEYS_NAME, name: UMBRELLA_SIGNER_NAME, dir: "triRiverDir", kind: "capacity" },
};
const SITE_KEYS = /** @type {SiteKey[]} */ (["juniper", "triRiver"]);

/**
 * @typedef {typeof DEFAULT_DIRS} Dirs
 * @typedef {Partial<Dirs> & { rotate?: boolean, hostedOrigins?: Record<string, string> }} Options
 */

/**
 * @param {unknown} value - The value to write.
 * @returns {string} Pretty JSON with a final newline.
 */
function toJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * @param {string} file - A path.
 * @returns {Promise<string | null>} The text, or null when the file does not exist.
 */
async function readIfThere(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * @param {string} dir - A folder.
 * @returns {Promise<string[]>} Every file under it as a sorted relative path with "/" separators; empty when the folder is missing.
 */
async function listFiles(dir) {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/**
 * @typedef {object} Issuer
 * @property {string} instance - The instance folder name.
 * @property {string} origin - The hosted origin in the config.
 * @property {string} network - The issuer's network.
 * @property {string} ein - Its EIN.
 * @property {string} basePath - Where its endpoints live under the origin.
 * @property {Record<string, number>} capacity - Its declared monthly capacity.
 * @property {"hours" | "exemption"} kind - What it attests.
 */

/**
 * Read the issuer instance configs, in a fixed order.
 *
 * @param {string} instancesDir - The folder of `<site>/<issuer>.config.json` files.
 * @returns {Promise<Issuer[]>} The issuers, sorted by network. Throws Error for a config that lacks a field or an instance with no world site.
 */
async function readIssuers(instancesDir) {
  /** @type {Issuer[]} */
  const out = [];
  for (const instance of (await readdir(instancesDir)).sort()) {
    if (UNVOUCHED_INSTANCES.includes(instance)) {
      continue;
    }
    let files;
    try {
      files = (await readdir(path.join(instancesDir, instance))).filter((name) => name.endsWith(".config.json")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const config = JSON.parse(await readFile(path.join(instancesDir, instance, file), "utf8"));
      for (const field of ["origin", "network", "ein", "basePath"]) {
        if (typeof config[field] !== "string" || config[field] === "") {
          throw new Error(`make-trust-anchors: ${instance}/${file} has no "${field}"`);
        }
      }
      if (!Object.hasOwn(WORLD_SITE_OF_INSTANCE, instance)) {
        throw new Error(`make-trust-anchors: no world site is known for the instance folder "${instance}"; add it to WORLD_SITE_OF_INSTANCE in sign-vouchers.mjs`);
      }
      const roster = Object.values(config.roster ?? {});
      const exemptionOnly = roster.length > 0 && roster.every((m) => /** @type {any} */ (m)?.activity_type === "exemption");
      out.push({
        instance,
        origin: config.origin,
        network: config.network,
        ein: config.ein,
        basePath: config.basePath,
        capacity: config.capacityByPeriod ?? {},
        kind: exemptionOnly ? "exemption" : "hours",
      });
    }
  }
  out.sort((a, b) => (a.network < b.network ? -1 : a.network > b.network ? 1 : 0));
  return out;
}

/**
 * @typedef {object} PlannedVoucher
 * @property {SiteKey} site - Which site publishes it.
 * @property {string} file - Its path inside that site.
 * @property {string} profile - "local" or "hosted".
 * @property {string} network - The issuer network (or the umbrella's) it names.
 * @property {Voucher} voucher - The unsigned statement.
 */

/**
 * @typedef {object} Plan
 * @property {Issuer[]} issuers - The configured issuers.
 * @property {PlannedVoucher[]} vouchers - Every voucher to sign, in a fixed order.
 * @property {(profile: string, issuer: Issuer) => string} originOf - An issuer's origin under a profile.
 * @property {(profile: string) => string} umbrellaOrigin - The umbrella's origin under a profile.
 * @property {string} juniperHostedOrigin - Juniper's own origin when hosted.
 */

/**
 * The unsigned vouchers, from the configs alone (no key, no clock).
 *
 * @param {string} instancesDir - The issuer instance folder.
 * @param {Record<string, string>} [hostedOrigins] - Origins for the hosted profile, by instance folder and "juniper-coverage", in place of the committed placeholders.
 * @returns {Promise<Plan>} The plan. Throws Error when an issuer's EIN is not in the BMF snapshot.
 */
export async function planTrust(instancesDir, hostedOrigins = {}) {
  const issuers = await readIssuers(instancesDir);
  const seen = new Set();
  for (const { network, ein } of issuers) {
    if (seen.has(network)) {
      throw new Error(`make-trust-anchors: two issuer configs name the network "${network}"`);
    }
    seen.add(network);
    if (!Object.hasOwn(BMF, ein) || BMF[ein].status !== "active") {
      throw new Error(`make-trust-anchors: the EIN ${ein} of ${network} is not an active entry in the BMF snapshot (scripts/make-trust-anchors.mjs): add the organization there or fix the config`);
    }
  }
  const members = issuers.filter((i) => i.instance === UMBRELLA.instance);
  if (members.length === 0) {
    throw new Error(`make-trust-anchors: no issuer config under the umbrella's instance folder "${UMBRELLA.instance}"`);
  }
  const memberOrigins = new Set(members.map((m) => m.origin));
  if (memberOrigins.size !== 1) {
    throw new Error("make-trust-anchors: the umbrella's members must share one origin");
  }
  /** @type {Plan["originOf"]} */
  const originOf = (profile, issuer) => (profile === "hosted" ? (hostedOrigins[issuer.instance] ?? issuer.origin) : WORLD[WORLD_SITE_OF_INSTANCE[issuer.instance]].origin);
  /** @type {Plan["umbrellaOrigin"]} */
  const umbrellaOrigin = (profile) => originOf(profile, members[0]);

  /** @type {PlannedVoucher[]} */
  const vouchers = [];
  /**
   * @param {SiteKey} site - Publisher.
   * @param {string} profile - Profile.
   * @param {string} network - The network the voucher names.
   * @param {Voucher} voucher - The statement.
   */
  const add = (site, profile, network, voucher) => {
    const shape = validateVoucherShape(voucher);
    if (!shape.ok) {
      throw new Error(`make-trust-anchors: ${network} (${profile}) is not a valid voucher: ${shape.errors.join(", ")}`);
    }
    vouchers.push({ site, file: `${LAYOUT[site].voucherDir}/${profile}/${network}.json`, profile, network, voucher });
  };
  for (const profile of PROFILES) {
    for (const issuer of issuers) {
      add("juniper", profile, issuer.network, {
        v: "voucher.v1",
        kind: "binding",
        signer: STATE_SIGNER_ID,
        issuer_origin: originOf(profile, issuer),
        issuer_network: issuer.network,
        ein: issuer.ein,
        issued_at: ISSUED_AT,
        expires_at: EXPIRES_AT,
      });
    }
    for (const issuer of members) {
      add("triRiver", profile, issuer.network, {
        v: "voucher.v1",
        kind: "capacity",
        signer: UMBRELLA_SIGNER_ID,
        issuer_origin: originOf(profile, issuer),
        issuer_network: issuer.network,
        ein: issuer.ein,
        capacity_by_period: { ...issuer.capacity },
        umbrella_origin: umbrellaOrigin(profile),
        issued_at: ISSUED_AT,
        expires_at: EXPIRES_AT,
      });
    }
    add("triRiver", profile, UMBRELLA.network, {
      v: "voucher.v1",
      kind: "capacity",
      signer: UMBRELLA_SIGNER_ID,
      issuer_origin: umbrellaOrigin(profile),
      issuer_network: UMBRELLA.network,
      ein: UMBRELLA.ein,
      capacity_by_period: { ...UMBRELLA.capacity_by_period },
      umbrella_origin: umbrellaOrigin(profile),
      issued_at: ISSUED_AT,
      expires_at: EXPIRES_AT,
    });
  }
  return { issuers, vouchers, originOf, umbrellaOrigin, juniperHostedOrigin: hostedOrigins["juniper-coverage"] ?? JUNIPER_HOSTED_ORIGIN };
}

/**
 * @param {Plan} plan - The plan.
 * @param {SiteKey} site - A site.
 * @returns {PlannedVoucher[]} The site's vouchers.
 */
function vouchersOf(plan, site) {
  return plan.vouchers.filter((v) => v.site === site);
}

/**
 * The index a site publishes beside its vouchers.
 *
 * @param {Plan} plan - The plan.
 * @param {SiteKey} site - A site.
 * @returns {Record<string, any>} The index document.
 */
function indexOf(plan, site) {
  const signer = SIGNERS[site];
  /** @type {Record<string, any[]>} */
  const profiles = { hosted: [], local: [] };
  for (const { profile, file, voucher, network } of vouchersOf(plan, site)) {
    profiles[profile].push({ path: file, kind: voucher.kind, issuer_origin: voucher.issuer_origin, issuer_network: network, ein: voucher.ein });
  }
  return {
    v: site === "juniper" ? "state-vouchers.v1" : "umbrella-vouchers.v1",
    signer: signer.id,
    keys: LAYOUT[site].keysFile,
    issued_at: ISSUED_AT,
    expires_at: EXPIRES_AT,
    profiles,
  };
}

/**
 * @param {SiteKey} site - A site.
 * @param {Ed25519Jwk} publicJwk - The signer's public key.
 * @returns {Record<string, unknown>} The content of the site's `attest-keys.json`.
 */
function keysDocument(site, publicJwk) {
  return { v: "attest-keys.v1", signer: SIGNERS[site].id, name: SIGNERS[site].name, publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x } };
}

/**
 * @param {SiteKey} site - A site.
 * @param {string} x - The pinned public key.
 * @returns {Record<string, string>} The content of the site's `signer-pin.json`.
 */
function pinDocument(site, x) {
  return { v: "signer-pin.v1", signer: SIGNERS[site].id, x };
}

/**
 * @param {string} dir - The site folder.
 * @param {SiteKey} site - Which signer.
 * @returns {Promise<{ x: string } | { problem: string }>} The pinned key, or why the pin cannot be used.
 */
async function readPin(dir, site) {
  const file = LAYOUT[site].pinFile;
  const text = await readIfThere(path.join(dir, file));
  if (text === null) {
    return { problem: `${LAYOUT[site].label}/${file} is missing: the signer's key is not pinned. Run node scripts/make-trust-anchors.mjs to create it` };
  }
  try {
    const pin = JSON.parse(text);
    if (pin?.v === "signer-pin.v1" && pin.signer === SIGNERS[site].id && typeof pin.x === "string" && pin.x !== "") {
      return { x: pin.x };
    }
  } catch {
    // Falls through to the shape problem.
  }
  return { problem: `${LAYOUT[site].label}/${file} is not a signer-pin.v1 for ${SIGNERS[site].id}` };
}

/**
 * @param {string} x - A public key.
 * @returns {Ed25519Jwk} The public JWK.
 */
const jwkOf = (x) => ({ kty: "OKP", crv: "Ed25519", x });

/**
 * Read a voucher file `{voucher, sig}`.
 *
 * @param {string} file - The path.
 * @returns {Promise<{ text: string, signed: any } | null>} The text and parsed value, or null when missing or not JSON.
 */
async function readSigned(file) {
  const text = await readIfThere(file);
  if (text === null) {
    return null;
  }
  try {
    return { text, signed: JSON.parse(text) };
  } catch {
    return { text, signed: undefined };
  }
}

/**
 * Read the Primary Care Association's vouchers for every issuer and profile, checking each against its pin.
 *
 * @param {string} pcaDir - The PCA site folder.
 * @param {Plan} plan - The plan.
 * @returns {Promise<{ problems: string[], x: string | null, name: string, vouchers: Map<string, SignedVoucher> }>} The vouchers by `profile|network` and every problem found.
 */
async function readPca(pcaDir, plan) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, SignedVoucher>} */
  const vouchers = new Map();
  const fail = (/** @type {string} */ text) => problems.push(`pca-vouchers: ${text}. Run node scripts/sign-vouchers.mjs`);
  const pinText = await readIfThere(path.join(pcaDir, "signer-pin.json"));
  let pinX = null;
  try {
    const pin = pinText === null ? null : JSON.parse(pinText);
    pinX = pin?.v === "signer-pin.v1" && pin.signer === PCA_SIGNER_ID && typeof pin.x === "string" ? pin.x : null;
  } catch {
    pinX = null;
  }
  if (pinX === null) {
    fail("signer-pin.json is missing or not the PCA's pin");
    return { problems, x: null, name: "", vouchers };
  }
  const keysText = await readIfThere(path.join(pcaDir, ".well-known", "attest-keys.json"));
  /** @type {any} */
  let keys = null;
  try {
    keys = keysText === null ? null : JSON.parse(keysText);
  } catch {
    keys = null;
  }
  if (keys?.publicJwk?.x !== pinX || keys?.signer !== PCA_SIGNER_ID) {
    fail(".well-known/attest-keys.json does not hold the key pinned in signer-pin.json");
  }
  const indexText = await readIfThere(path.join(pcaDir, "vouchers", "index.json"));
  /** @type {any} */
  let index = null;
  try {
    index = indexText === null ? null : JSON.parse(indexText);
  } catch {
    index = null;
  }
  if (index === null) {
    fail("vouchers/index.json is missing");
    return { problems, x: pinX, name: typeof keys?.name === "string" ? keys.name : "", vouchers };
  }
  for (const profile of PROFILES) {
    for (const issuer of plan.issuers) {
      const origin = plan.originOf(profile, issuer);
      const entry = (index.profiles?.[profile] ?? []).find((/** @type {any} */ e) => e.issuer_network === issuer.network && e.issuer_origin === origin);
      const read = entry === undefined ? null : await readSigned(path.join(pcaDir, entry.path));
      if (read === null || read.signed === undefined) {
        fail(`no voucher for ${issuer.network} (${profile})`);
        continue;
      }
      const { voucher, sig } = read.signed;
      const matches = voucher?.signer === PCA_SIGNER_ID && voucher.kind === "binding" && voucher.issuer_origin === origin && voucher.issuer_network === issuer.network && voucher.ein === issuer.ein && validateVoucherShape(voucher).ok;
      const verified = matches && typeof sig === "string" && (await verifyDetached(jwkOf(pinX), new TextEncoder().encode(canonicalize(voucher)), sig).catch(() => false));
      if (!verified) {
        fail(`the voucher for ${issuer.network} (${profile}) is not a valid, current voucher signed with the pinned key`);
        continue;
      }
      vouchers.set(`${profile}|${issuer.network}`, { voucher, sig });
    }
  }
  return { problems, x: pinX, name: typeof keys?.name === "string" ? keys.name : "", vouchers };
}

/**
 * Build one profile's anchors document.
 *
 * @param {object} args - The inputs.
 * @param {string} args.profile - "local" or "hosted".
 * @param {Plan} args.plan - The plan.
 * @param {Map<string, SignedVoucher>} args.signed - Signed vouchers of the two signers, by `site|file`.
 * @param {Map<string, SignedVoucher>} args.pca - The PCA's vouchers by `profile|network`.
 * @param {Record<string, { name: string, x: string }>} args.pinned - The pinned signers by id.
 * @returns {Record<string, any>} The anchors document.
 */
function buildAnchors({ profile, plan, signed, pca, pinned }) {
  const { issuers, originOf, umbrellaOrigin } = plan;
  const pinnedOut = Object.fromEntries(
    Object.keys(pinned)
      .sort()
      .map((id) => [id, { name: pinned[id].name, publicJwk: jwkOf(pinned[id].x) }]),
  );
  const order = [STATE_SIGNER_ID, PCA_SIGNER_ID, UMBRELLA_SIGNER_ID];
  const issuerEntries = issuers.map((issuer) => {
    const own = [
      /** @type {SignedVoucher} */ (signed.get(`juniper|vouchers:${profile}|${issuer.network}`)),
      /** @type {SignedVoucher} */ (pca.get(`${profile}|${issuer.network}`)),
      signed.get(`triRiver|vouchers:${profile}|${issuer.network}`),
    ].filter(Boolean);
    own.sort((a, b) => order.indexOf(/** @type {SignedVoucher} */ (a).voucher.signer) - order.indexOf(/** @type {SignedVoucher} */ (b).voucher.signer));
    return {
      origin: originOf(profile, issuer),
      network: issuer.network,
      base_path: issuer.basePath,
      ein: issuer.ein,
      name: BMF[issuer.ein].name,
      kind: issuer.kind,
      vouchers: own,
    };
  });
  const members = issuers.filter((i) => i.instance === UMBRELLA.instance);
  return {
    v: ANCHORS_VERSION,
    _note: NOTE,
    profile,
    juniper_origin: profile === "local" ? WORLD.juniper.origin : plan.juniperHostedOrigin,
    program_period: { ...PROGRAM_PERIOD },
    max_hours_per_period: MAX_HOURS_PER_PERIOD,
    pinned: pinnedOut,
    bmf: Object.fromEntries(Object.entries(BMF).map(([ein, org]) => [ein, { name: org.name, status: org.status }])),
    issuers: issuerEntries,
    umbrellas: [
      {
        origin: umbrellaOrigin(profile),
        network: UMBRELLA.network,
        ein: UMBRELLA.ein,
        name: BMF[UMBRELLA.ein].name,
        signer: UMBRELLA_SIGNER_ID,
        members: members.map((m) => ({ origin: originOf(profile, m), network: m.network })),
        capacity_voucher: signed.get(`triRiver|vouchers:${profile}|${UMBRELLA.network}`),
      },
    ],
  };
}

/**
 * The anchors for both profiles, checked for consistency before anything is written.
 *
 * @param {Parameters<typeof buildAnchors>[0] extends infer A ? Omit<A & {}, "profile"> : never} args - As `buildAnchors`, without the profile.
 * @returns {Map<string, string>} Anchors file text by `trust/anchors.<profile>.json`. Throws Error when the pinned keys repeat, or an anchors document fails `validateAnchors`.
 */
function renderAnchors(args) {
  const xs = Object.values(args.pinned).map((p) => p.x);
  if (new Set(xs).size !== xs.length) {
    throw new Error("make-trust-anchors: one key would be pinned under two signer ids; every signer needs its own key");
  }
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const profile of PROFILES) {
    const anchors = buildAnchors({ ...args, profile });
    const shape = validateAnchors(anchors);
    if (!shape.ok) {
      throw new Error(`make-trust-anchors: the ${profile} anchors are invalid: ${shape.errors.slice(0, 5).join(", ")}`);
    }
    out.set(`trust/anchors.${profile}.json`, toJson(anchors));
  }
  return out;
}

/**
 * @param {Options} options - Folders (defaults: the repository's).
 * @returns {Dirs & { rotate: boolean, hostedOrigins?: Record<string, string> }} The folders and the rotate flag, filled in.
 */
function withDefaults(options) {
  return { ...DEFAULT_DIRS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)), rotate: options.rotate === true };
}

/**
 * @param {Plan} plan - The plan.
 * @param {SiteKey} site - A site.
 * @returns {string[]} The generated paths the site owns (relative to the site folder), for stale-file checks.
 */
function expectedFiles(plan, site) {
  const layout = LAYOUT[site];
  /** @type {string[]} */
  const files = [layout.pinFile, `${layout.voucherDir}/index.json`, ...vouchersOf(plan, site).map((v) => v.file)];
  if (site === "juniper") {
    files.push(...PROFILES.map((p) => `trust/anchors.${p}.json`));
  }
  return files;
}

/**
 * Sign every planned voucher of a site.
 *
 * @param {Plan} plan - The plan.
 * @param {SiteKey} site - A site.
 * @param {Ed25519Jwk} privateJwk - The signer's private key.
 * @returns {Promise<Map<string, SignedVoucher>>} Signed vouchers by planned file path.
 */
async function signSite(plan, site, privateJwk) {
  /** @type {Map<string, SignedVoucher>} */
  const out = new Map();
  for (const { file, voucher } of vouchersOf(plan, site)) {
    out.set(file, { voucher, sig: await signDetached(privateJwk, new TextEncoder().encode(canonicalize(voucher))) });
  }
  return out;
}

/**
 * Key the signed vouchers of the sites for `buildAnchors`.
 *
 * @param {Plan} plan - The plan.
 * @param {Record<SiteKey, Map<string, SignedVoucher>>} bySite - Signed vouchers by site and path.
 * @returns {Map<string, SignedVoucher>} They by `site|vouchers:<profile>|<network>`.
 */
function keyedSigned(plan, bySite) {
  /** @type {Map<string, SignedVoucher>} */
  const out = new Map();
  for (const v of plan.vouchers) {
    const found = bySite[v.site].get(v.file);
    if (found) {
      out.set(`${v.site}|vouchers:${v.profile}|${v.network}`, found);
    }
  }
  return out;
}

/**
 * Write everything: both signers' keys files, pins and vouchers, and the anchors. Creates a signer's
 * development key on first use. A signer is pinned on the first run; later runs refuse, writing
 * nothing, when a signing key is not its pinned one, unless `rotate` is set.
 *
 * @param {Options} [options] - Folders (defaults: the repository's) and whether to re-pin to this machine's keys.
 * @returns {Promise<{ files: string[] }>} The files written, as `<site>/<path>`, sorted. Throws Error for a key that is not the pin, a missing or invalid PCA site, or inconsistent data.
 */
export async function writeTrustAnchors(options = {}) {
  const dirs = withDefaults(options);
  const plan = await planTrust(dirs.instancesDir, dirs.hostedOrigins);
  const pca = await readPca(dirs.pcaDir, plan);
  if (pca.problems.length > 0 || pca.x === null) {
    throw new Error(`make-trust-anchors: the PCA's vouchers are not usable (run node scripts/sign-vouchers.mjs first): ${pca.problems.join("; ")}`);
  }
  /** @type {Record<SiteKey, { publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk }>} */
  const keys = /** @type {any} */ ({});
  for (const site of SITE_KEYS) {
    keys[site] = await getDevKeys(SIGNERS[site].keysName, { dir: dirs.keysDir });
    const pin = await readPin(dirs[SIGNERS[site].dir], site);
    if ("x" in pin && pin.x !== keys[site].publicJwk.x && !dirs.rotate) {
      throw new Error(
        `this machine's ${SIGNERS[site].keysName} key (${path.join(dirs.keysDir, `${SIGNERS[site].keysName}.json`)}) is not the key pinned in ${LAYOUT[site].label}/${LAYOUT[site].pinFile}. Nothing was written. ` +
          "To replace the pinned key with this machine's key, run again with --rotate and commit the result. To keep the committed key, do not sign here: `--check` verifies without a local key.",
      );
    }
  }
  const bySite = /** @type {Record<SiteKey, Map<string, SignedVoucher>>} */ ({
    juniper: await signSite(plan, "juniper", keys.juniper.privateJwk),
    triRiver: await signSite(plan, "triRiver", keys.triRiver.privateJwk),
  });
  const pinned = {
    [STATE_SIGNER_ID]: { name: STATE_SIGNER_NAME, x: keys.juniper.publicJwk.x },
    [PCA_SIGNER_ID]: { name: pca.name, x: pca.x },
    [UMBRELLA_SIGNER_ID]: { name: UMBRELLA_SIGNER_NAME, x: keys.triRiver.publicJwk.x },
  };
  const anchors = renderAnchors({ plan, signed: keyedSigned(plan, bySite), pca: pca.vouchers, pinned });

  /** @type {Map<string, Map<string, string>>} */
  const written = new Map(SITE_KEYS.map((site) => [site, new Map()]));
  for (const site of SITE_KEYS) {
    const files = /** @type {Map<string, string>} */ (written.get(site));
    files.set(LAYOUT[site].keysFile, toJson(keysDocument(site, keys[site].publicJwk)));
    files.set(LAYOUT[site].pinFile, toJson(pinDocument(site, keys[site].publicJwk.x)));
    files.set(`${LAYOUT[site].voucherDir}/index.json`, toJson(indexOf(plan, site)));
    for (const [file, signed] of bySite[site]) {
      files.set(file, toJson(signed));
    }
  }
  for (const [file, text] of anchors) {
    /** @type {Map<string, string>} */ (written.get("juniper")).set(file, text);
  }
  const pin = await pinModule(anchors);
  /** @type {Map<string, string>} */ (written.get("juniper")).set(PIN_FILE, pin);
  const result = [];
  for (const site of SITE_KEYS) {
    const dir = dirs[SIGNERS[site].dir];
    await rm(path.join(dir, LAYOUT[site].voucherDir), { recursive: true, force: true });
    for (const [file, text] of /** @type {Map<string, string>} */ (written.get(site))) {
      const target = path.join(dir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
      result.push(`${LAYOUT[site].label}/${file}`);
    }
  }
  if (dirs.juniperDir === DEFAULT_DIRS.juniperDir) {
    for (const target of OTHER_PIN_FILES) {
      await writeFile(target, pin);
    }
  }
  return { files: result.sort() };
}

/**
 * Read a local key's public half without creating one.
 *
 * @param {string} keysDir - The keys folder.
 * @param {string} name - The key's name.
 * @returns {Promise<{ publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk } | null>} The pair, or null when no key file exists.
 */
async function existingKeys(keysDir, name) {
  return (await readIfThere(path.join(keysDir, `${name}.json`))) === null ? null : getDevKeys(name, { dir: keysDir });
}

/**
 * Compare the committed files with what the configs, the PCA's vouchers and the keys would produce.
 * Writes nothing and creates no key.
 *
 * Per signer: with a local key that is the pinned key, its vouchers are re-signed and compared byte for
 * byte; with no local key (a fresh clone, CI) each committed voucher's body must equal what the configs
 * demand and its signature must verify against the pinned key; a local key that is not the pin is itself
 * a failure. The anchors are rebuilt from the committed vouchers and compared byte for byte.
 *
 * @param {Options} [options] - Folders (defaults: the repository's).
 * @returns {Promise<{ ok: boolean, mode: "byte-for-byte" | "committed-key", problems: string[] }>} `problems` has one line per stale or missing file.
 */
export async function checkTrustAnchors(options = {}) {
  const dirs = withDefaults(options);
  /** @type {string[]} */
  const problems = [];
  const plan = await planTrust(dirs.instancesDir);
  const pca = await readPca(dirs.pcaDir, plan);
  problems.push(...pca.problems);

  let allLocal = true;
  /** @type {Record<SiteKey, Map<string, SignedVoucher>>} */
  const committed = { juniper: new Map(), triRiver: new Map() };
  /** @type {Partial<Record<SiteKey, string>>} */
  const pinnedX = {};
  let signedOk = true;
  for (const site of SITE_KEYS) {
    const dir = dirs[SIGNERS[site].dir];
    const label = LAYOUT[site].label;
    const local = await existingKeys(dirs.keysDir, SIGNERS[site].keysName);
    const pin = await readPin(dir, site);
    if ("problem" in pin) {
      problems.push(pin.problem);
      signedOk = false;
    } else {
      pinnedX[site] = pin.x;
    }
    const keysText = await readIfThere(path.join(dir, LAYOUT[site].keysFile));
    /** @type {any} */
    let keysDoc = null;
    try {
      keysDoc = keysText === null ? null : JSON.parse(keysText);
    } catch {
      problems.push(`${label}/${LAYOUT[site].keysFile} is not valid JSON`);
    }
    if (keysText === null) {
      problems.push(`${label}/${LAYOUT[site].keysFile} is missing`);
      signedOk = false;
    }
    if ("x" in pin && keysDoc?.publicJwk?.x !== pin.x) {
      problems.push(`${label}/${LAYOUT[site].keysFile} does not hold the key pinned in ${LAYOUT[site].pinFile}`);
      signedOk = false;
    }
    const matches = local !== null && "x" in pin && pin.x === local.publicJwk.x;
    if (local !== null && "x" in pin && !matches) {
      problems.push(
        `this machine's ${SIGNERS[site].keysName} key is not the key pinned in ${label}/${LAYOUT[site].pinFile} (a fresh machine's key never is): ` +
          "to verify only, remove or ignore the local key file (or use --keys-dir with an empty folder); to re-pin to this machine's key, run node scripts/make-trust-anchors.mjs --rotate",
      );
      signedOk = false;
    }
    allLocal = allLocal && matches;
    const fresh = matches && local !== null ? await signSite(plan, site, local.privateJwk) : null;
    for (const { file, voucher } of vouchersOf(plan, site)) {
      const read = await readSigned(path.join(dir, file));
      if (read === null) {
        problems.push(`${label}/${file} is missing`);
        signedOk = false;
        continue;
      }
      const signed = read.signed;
      if (signed === undefined) {
        problems.push(`${label}/${file} is not valid JSON`);
        signedOk = false;
        continue;
      }
      const same = canonicalize(signed?.voucher ?? null) === canonicalize(voucher);
      const x = "x" in pin ? pin.x : null;
      const verified = same && x !== null && typeof signed?.sig === "string" && (await verifyDetached(jwkOf(x), new TextEncoder().encode(canonicalize(voucher)), signed.sig).catch(() => false));
      if (!same) {
        problems.push(`${label}/${file} is stale (its voucher no longer matches the issuer configs)`);
        signedOk = false;
      } else if (!verified) {
        problems.push(`${label}/${file} is stale (its signature does not verify against the pinned key)`);
        signedOk = false;
      } else if (fresh !== null && read.text !== toJson(fresh.get(file))) {
        problems.push(`${label}/${file} is stale (re-signing gives different bytes)`);
        signedOk = false;
      } else if (read.text !== toJson({ voucher, sig: signed.sig })) {
        problems.push(`${label}/${file} is not in canonical layout`);
        signedOk = false;
      } else {
        committed[site].set(file, { voucher, sig: signed.sig });
      }
    }
    const index = await readIfThere(path.join(dir, `${LAYOUT[site].voucherDir}/index.json`));
    if (index === null) {
      problems.push(`${label}/${LAYOUT[site].voucherDir}/index.json is missing`);
    } else if (index !== toJson(indexOf(plan, site))) {
      problems.push(`${label}/${LAYOUT[site].voucherDir}/index.json is stale`);
    }
    const expected = new Set(expectedFiles(plan, site));
    for (const file of await listFiles(path.join(dir, LAYOUT[site].owned))) {
      const rel = `${LAYOUT[site].owned}/${file}`;
      if (!expected.has(rel)) {
        problems.push(`${label}/${rel} should not exist (nothing produces it)`);
      }
    }
  }

  const stateX = pinnedX.juniper;
  const umbrellaX = pinnedX.triRiver;
  if (signedOk && pca.problems.length === 0 && pca.x !== null && stateX !== undefined && umbrellaX !== undefined) {
    let anchors;
    try {
      anchors = renderAnchors({
        plan,
        signed: keyedSigned(plan, committed),
        pca: pca.vouchers,
        pinned: {
          [STATE_SIGNER_ID]: { name: STATE_SIGNER_NAME, x: stateX },
          [PCA_SIGNER_ID]: { name: pca.name, x: pca.x },
          [UMBRELLA_SIGNER_ID]: { name: UMBRELLA_SIGNER_NAME, x: umbrellaX },
        },
      });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
    const pin = anchors === undefined ? undefined : await pinModule(anchors);
    if (pin !== undefined) {
      const copies = dirs.juniperDir === DEFAULT_DIRS.juniperDir ? OTHER_PIN_FILES : [];
      for (const [label, target] of [[`${LAYOUT.juniper.label}/${PIN_FILE}`, path.join(dirs.juniperDir, PIN_FILE)], ...copies.map((target) => [path.relative(REPO_ROOT, target), target])]) {
        if ((await readIfThere(target)) !== pin) {
          problems.push(`${label} is stale (rebuild it with node scripts/make-trust-anchors.mjs)`);
        }
      }
    }
    for (const [file, text] of anchors ?? []) {
      const found = await readIfThere(path.join(dirs.juniperDir, file));
      if (found === null) {
        problems.push(`${LAYOUT.juniper.label}/${file} is missing`);
      } else if (found !== text) {
        problems.push(`${LAYOUT.juniper.label}/${file} is stale (rebuild it with node scripts/make-trust-anchors.mjs)`);
      }
    }
  } else if (problems.length === 0) {
    problems.push("trust anchors could not be checked");
  }
  return { ok: problems.length === 0, mode: allLocal ? "byte-for-byte" : "committed-key", problems };
}

/**
 * The command line.
 *
 * @param {string[]} argv - The arguments after the script name.
 * @returns {Promise<number>} The exit code: 0 ok, 1 stale or failed, 2 bad usage.
 */
export async function main(argv) {
  /** @type {Record<string, string>} */
  const options = {};
  let check = false;
  let rotate = false;
  const flags = { "--instances-dir": "instancesDir", "--pca-dir": "pcaDir", "--juniper-dir": "juniperDir", "--tri-river-dir": "triRiverDir", "--keys-dir": "keysDir" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--rotate") {
      rotate = true;
    } else if (Object.hasOwn(flags, arg)) {
      const value = argv[++i];
      if (!value) {
        console.error(`${arg} needs a folder`);
        return 2;
      }
      options[/** @type {Record<string, string>} */ (flags)[arg]] = path.resolve(value);
    } else {
      console.error("Usage: node scripts/make-trust-anchors.mjs [--check | --rotate] [--instances-dir <d>] [--pca-dir <d>] [--juniper-dir <d>] [--tri-river-dir <d>] [--keys-dir <d>]");
      return 2;
    }
  }
  if (check && rotate) {
    console.error("--rotate re-pins the signing keys and cannot be combined with --check");
    return 2;
  }
  try {
    if (check) {
      const result = await checkTrustAnchors(options);
      if (!result.ok) {
        for (const problem of result.problems) {
          console.error(`STALE ${problem}`);
        }
        console.error("trust anchors: out of date. Run: node scripts/make-trust-anchors.mjs");
        return 1;
      }
      console.log(`trust anchors: current (${result.mode === "byte-for-byte" ? "re-signed and compared byte for byte" : "signatures verified against the pinned keys; no matching local keys to re-sign with"})`);
      return 0;
    }
    const { files } = await writeTrustAnchors({ ...options, rotate });
    console.log(`trust anchors: wrote ${files.length} files`);
    return 0;
  } catch (error) {
    console.error(`trust anchors: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
