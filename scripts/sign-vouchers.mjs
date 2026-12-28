// Sign the Juniper Primary Care Association's issuer-binding vouchers.
//
// Reads every issuer instance config under `workers/issuer/instances/` and the PCA's
// development signing key, and writes the static voucher-only origin `sites/pca-vouchers/`:
//
//   .well-known/attest-keys.json         the signer's public key
//   vouchers/<profile>/<network>.json    one signed binding voucher per issuer, `{voucher, sig}`
//   vouchers/index.json                  what the trust-anchor builder reads (see the site README)
//
// There are two profiles of the same issuers. "hosted" names each issuer's origin as its committed
// config does (the `*.pages.dev` placeholders). "local" names the origin the local demo world serves
// it on (`scripts/world-config.mjs`), because a voucher binds one exact origin.
//
// The output is reproducible: issue and expiry dates are fixed constants, never the clock, and
// Ed25519 signatures are deterministic, so one key and one set of configs always give the same
// bytes. `--check` writes nothing and fails when the committed files are stale.
//
// The signer's public key is pinned in `sites/pca-vouchers/signer-pin.json`. `--check` fails in every
// mode when the served key is not the pinned one, so swapping the key file and re-signing is caught.
// Only a signing run with `--rotate` changes the pin.
//
// Usage:
//   node scripts/sign-vouchers.mjs [--check | --rotate] [--site-dir <dir>] [--instances-dir <dir>] [--keys-dir <dir>]
//
// The private key lives only in the git-ignored `.dev-keys/` folder, is used in memory and is never
// printed or written elsewhere. A production deploy runs this with its own key; this repository's
// vouchers are demo data signed by a throwaway key.

import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateVoucherShape } from "@ohl/ledger/binding";
import { canonicalize } from "@ohl/ledger/canonical";
import { signDetached, verifyDetached } from "@ohl/ledger/crypto";

import { DEV_KEYS_DIR, getDevKeys } from "./dev-keys.mjs";
import { WORLD } from "./world-config.mjs";

/** @typedef {import("@ohl/ledger/crypto").Ed25519Jwk} Ed25519Jwk */
/** @typedef {import("@ohl/ledger/binding").Voucher} Voucher */
/** @typedef {import("@ohl/ledger/binding").SignedVoucher} SignedVoucher */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The signer's id in every voucher and in the pinned table. */
export const SIGNER_ID = "primary-care-association";
/** The name of the development key pair in `.dev-keys/`. */
export const KEYS_NAME = "primary-care-association";
/** The fixed issue instant: every voucher counts from here. Never the wall clock. */
export const ISSUED_AT = "2026-11-01T00:00:00Z";
/** The fixed expiry: a full year, so the demo and any later review stay inside it. */
export const EXPIRES_AT = "2027-11-01T00:00:00Z";
/** The signer's display name. */
export const SIGNER_NAME = "Juniper Primary Care Association (fictional)";

const DEFAULT_SITE_DIR = path.join(REPO_ROOT, "sites", "pca-vouchers");
const DEFAULT_INSTANCES_DIR = path.join(REPO_ROOT, "workers", "issuer", "instances");
const KEYS_FILE = ".well-known/attest-keys.json";
const INDEX_FILE = "vouchers/index.json";
/** The committed pin: the one public key this origin's vouchers may be signed with. */
export const PIN_FILE = "signer-pin.json";

/** Which world site serves each instance folder, so the local profile can name the local origin. */
export const WORLD_SITE_OF_INSTANCE = /** @type {Record<string, keyof typeof WORLD>} */ ({
  "tri-river-food": "tri-river",
  "riverbend-health": "riverbend",
});

/**
 * Instance folders whose issuers are test counterfeits: no voucher, anchor or registry entry is ever made for
 * them, which is the point of the fixture (the verifier must reject what nobody vouches for).
 */
export const UNVOUCHED_INSTANCES = Object.freeze(["helping-hands-hub"]);

/**
 * @param {unknown} value - The value to write.
 * @returns {string} Pretty JSON with a final newline.
 */
function toJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Read the issuer instance configs, in a fixed order.
 *
 * @param {string} instancesDir - The folder of `<site>/<issuer>.config.json` files.
 * @returns {Promise<Array<{ instance: string, file: string, origin: string, network: string, ein: string }>>} The issuers. Throws Error for a folder with no world site, or a config without an origin, network or EIN.
 */
async function readIssuers(instancesDir) {
  const out = [];
  for (const instance of (await readdir(instancesDir)).sort()) {
    const dir = path.join(instancesDir, instance);
    if (UNVOUCHED_INSTANCES.includes(instance) || !(await stat(dir)).isDirectory()) {
      continue;
    }
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".config.json")).sort()) {
      const config = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      for (const field of ["origin", "network", "ein"]) {
        if (typeof config[field] !== "string" || config[field] === "") {
          throw new Error(`sign-vouchers: ${instance}/${file} has no "${field}"`);
        }
      }
      if (!Object.hasOwn(WORLD_SITE_OF_INSTANCE, instance)) {
        throw new Error(`sign-vouchers: no world site is known for the instance folder "${instance}"; add it to WORLD_SITE_OF_INSTANCE`);
      }
      out.push({ instance, file, origin: config.origin, network: config.network, ein: config.ein });
    }
  }
  const seen = new Set();
  for (const { network } of out) {
    if (seen.has(network)) {
      throw new Error(`sign-vouchers: two issuer configs name the network "${network}"`);
    }
    seen.add(network);
  }
  return out;
}

/**
 * The unsigned vouchers and the index, from the issuer configs alone (no key, no clock).
 *
 * @param {string} instancesDir - The issuer instance folder.
 * @param {Record<string, string>} [hostedOrigins] - Origins for the hosted profile by instance folder, in place of the ones the configs name.
 * @returns {Promise<{ entries: Array<{ file: string, profile: string, voucher: Voucher }>, index: Record<string, any> }>} Every voucher with its published path, and the index built from them.
 */
export async function planVouchers(instancesDir, hostedOrigins = {}) {
  const issuers = await readIssuers(instancesDir);
  /** @type {Array<{ file: string, profile: string, voucher: Voucher }>} */
  const entries = [];
  /** @type {Record<string, any[]>} */
  const profiles = { hosted: [], local: [] };
  for (const profile of Object.keys(profiles)) {
    for (const issuer of issuers) {
      const origin = profile === "hosted" ? (hostedOrigins[issuer.instance] ?? issuer.origin) : WORLD[WORLD_SITE_OF_INSTANCE[issuer.instance]].origin;
      /** @type {Voucher} */
      const voucher = {
        v: "voucher.v1",
        kind: "binding",
        signer: SIGNER_ID,
        issuer_origin: origin,
        issuer_network: issuer.network,
        ein: issuer.ein,
        issued_at: ISSUED_AT,
        expires_at: EXPIRES_AT,
      };
      const shape = validateVoucherShape(voucher);
      if (!shape.ok) {
        throw new Error(`sign-vouchers: ${issuer.network} (${profile}) is not a valid voucher: ${shape.errors.join(", ")}`);
      }
      const file = `vouchers/${profile}/${issuer.network}.json`;
      entries.push({ file, profile, voucher });
      profiles[profile].push({ path: file, kind: voucher.kind, issuer_origin: origin, issuer_network: issuer.network, ein: issuer.ein });
    }
  }
  const index = {
    v: "pca-vouchers.v1",
    signer: SIGNER_ID,
    keys: KEYS_FILE,
    issued_at: ISSUED_AT,
    expires_at: EXPIRES_AT,
    profiles,
  };
  return { entries, index };
}

/**
 * @param {Ed25519Jwk} publicJwk - The signer's public key.
 * @returns {Record<string, unknown>} The content of `.well-known/attest-keys.json`.
 */
function keysDocument(publicJwk) {
  return { v: "attest-keys.v1", signer: SIGNER_ID, name: SIGNER_NAME, publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x } };
}

/**
 * Every generated file with its exact text, signed with the given key.
 *
 * @param {string} instancesDir - The issuer instance folder.
 * @param {{ publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk }} keys - The signer's key pair.
 * @param {Record<string, string>} [hostedOrigins] - As for planVouchers.
 * @returns {Promise<Map<string, string>>} Published path to file text.
 */
async function renderSite(instancesDir, keys, hostedOrigins) {
  const { entries, index } = await planVouchers(instancesDir, hostedOrigins);
  /** @type {Map<string, string>} */
  const files = new Map([[KEYS_FILE, toJson(keysDocument(keys.publicJwk))], [INDEX_FILE, toJson(index)]]);
  for (const { file, voucher } of entries) {
    const sig = await signDetached(keys.privateJwk, new TextEncoder().encode(canonicalize(voucher)));
    files.set(file, toJson(/** @type {SignedVoucher} */ ({ voucher, sig })));
  }
  return files;
}

/**
 * Every file under the site's `vouchers/` folder, as published paths.
 *
 * @param {string} siteDir - The site folder.
 * @returns {Promise<string[]>} Sorted paths such as "vouchers/local/northgate_pantry.json". Empty when the folder is missing.
 */
async function listVoucherFiles(siteDir) {
  try {
    const entries = await readdir(path.join(siteDir, "vouchers"), { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(siteDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/**
 * @param {string} x - The signer's public key `x`.
 * @returns {Record<string, string>} The content of `signer-pin.json`.
 */
function pinDocument(x) {
  return { v: "signer-pin.v1", signer: SIGNER_ID, x };
}

/**
 * Read the committed pin.
 *
 * @param {string} siteDir - The site folder.
 * @returns {Promise<{ x: string } | { problem: string }>} The pinned `x`, or why the pin cannot be used.
 */
async function readPin(siteDir) {
  const text = await readIfThere(path.join(siteDir, PIN_FILE));
  if (text === null) {
    return { problem: `${PIN_FILE} is missing: the committed key is not pinned. Run node scripts/sign-vouchers.mjs to create it` };
  }
  try {
    const pin = JSON.parse(text);
    if (pin?.v === "signer-pin.v1" && pin.signer === SIGNER_ID && typeof pin.x === "string" && pin.x !== "") {
      return { x: pin.x };
    }
  } catch {
    // Falls through to the shape problem.
  }
  return { problem: `${PIN_FILE} is not a signer-pin.v1 for ${SIGNER_ID}` };
}

/**
 * Write the site: the key file, the index and every voucher. Vouchers left over from an earlier run
 * (an issuer that no longer exists) are removed. Creates the development key on first use.
 *
 * The key is pinned in `signer-pin.json`. The first run creates the pin. Later runs refuse, and write
 * nothing, when the signing key is not the pinned one, unless `rotate` is set: changing the pin is
 * always an explicit act.
 *
 * @param {{ siteDir?: string, instancesDir?: string, keysDir?: string, rotate?: boolean, hostedOrigins?: Record<string, string> }} [options] - Folders (defaults: the repository's), whether to re-pin to this machine's key, and the hosted origins.
 * @returns {Promise<{ files: string[] }>} The published paths written. Throws Error when the key is not the pinned one and `rotate` is not set.
 */
export async function writeSite({ siteDir = DEFAULT_SITE_DIR, instancesDir = DEFAULT_INSTANCES_DIR, keysDir = DEV_KEYS_DIR, rotate = false, hostedOrigins } = {}) {
  const keys = await getDevKeys(KEYS_NAME, { dir: keysDir });
  const pin = await readPin(siteDir);
  if ("x" in pin && pin.x !== keys.publicJwk.x && !rotate) {
    throw new Error(
      `this machine's ${KEYS_NAME} key (${path.join(keysDir, `${KEYS_NAME}.json`)}) is not the key pinned in ${PIN_FILE}. Nothing was written. ` +
        "To replace the pinned key with this machine's key, run again with --rotate and commit the result. To keep the committed key, do not sign here: `--check` verifies without a local key.",
    );
  }
  const files = await renderSite(instancesDir, keys, hostedOrigins);
  files.set(PIN_FILE, toJson(pinDocument(keys.publicJwk.x)));
  await rm(path.join(siteDir, "vouchers"), { recursive: true, force: true });
  for (const [file, text] of files) {
    const target = path.join(siteDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return { files: [...files.keys()].sort() };
}

/**
 * Read a committed file, or null when it does not exist.
 *
 * @param {string} file - The path.
 * @returns {Promise<string | null>} The text.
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
 * Read a local key's public half without creating one.
 *
 * @param {string} keysDir - The keys folder.
 * @returns {Promise<{ publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk } | null>} The pair, or null when no key file exists (this never creates one).
 */
async function existingKeys(keysDir) {
  if ((await readIfThere(path.join(keysDir, `${KEYS_NAME}.json`))) === null) {
    return null;
  }
  return getDevKeys(KEYS_NAME, { dir: keysDir });
}

/**
 * Compare the committed site with what the configs and the key would produce. Writes nothing and
 * creates no key.
 *
 * With a local key that matches the committed public key, every file is compared byte for byte.
 * With no local key (a fresh clone, CI) it cannot re-sign, so it checks that each committed voucher
 * body equals what the configs now demand and that each signature verifies against the committed
 * key. A local key that is not the committed key is itself a failure: the committed files were
 * signed by a different key and `node scripts/sign-vouchers.mjs` should be run.
 *
 * @param {{ siteDir?: string, instancesDir?: string, keysDir?: string }} [options] - Folders (defaults: the repository's).
 * @returns {Promise<{ ok: boolean, mode: "byte-for-byte" | "committed-key", problems: string[] }>} `problems` has one line per stale or missing file.
 */
export async function checkSite({ siteDir = DEFAULT_SITE_DIR, instancesDir = DEFAULT_INSTANCES_DIR, keysDir = DEV_KEYS_DIR } = {}) {
  /** @type {string[]} */
  const problems = [];
  const local = await existingKeys(keysDir);
  const committedKeysText = await readIfThere(path.join(siteDir, KEYS_FILE));
  /** @type {any} */
  let committedKeys = null;
  try {
    committedKeys = committedKeysText === null ? null : JSON.parse(committedKeysText);
  } catch {
    problems.push(`${KEYS_FILE} is not valid JSON`);
  }
  if (committedKeysText === null) {
    problems.push(`${KEYS_FILE} is missing`);
  }
  const pin = await readPin(siteDir);
  if ("problem" in pin) {
    problems.push(pin.problem);
  }
  // Trust comes from the pin alone. The served key file must equal it, and signatures are checked with it.
  const pinnedKey = "x" in pin ? { kty: "OKP", crv: "Ed25519", x: pin.x } : null;
  if (pinnedKey !== null && committedKeys?.publicJwk?.x !== pinnedKey.x) {
    problems.push(`${KEYS_FILE} does not hold the key pinned in ${PIN_FILE}`);
  }
  const matches = local !== null && pinnedKey !== null && pinnedKey.x === local.publicJwk.x;
  if (local !== null && pinnedKey !== null && !matches) {
    problems.push(
      `this machine's ${KEYS_NAME} key is not the key pinned in ${PIN_FILE} (a fresh machine's key never is): ` +
        "to verify only, remove or ignore the local key file (or use --keys-dir with an empty folder); to re-pin to this machine's key, run node scripts/sign-vouchers.mjs --rotate",
    );
  }
  const { entries, index } = await planVouchers(instancesDir);
  /** @type {Set<string>} */
  const expected = new Set([KEYS_FILE, INDEX_FILE, PIN_FILE, ...entries.map((entry) => entry.file)]);

  if (matches && local !== null) {
    const files = await renderSite(instancesDir, local);
    for (const [file, text] of files) {
      if (file === PIN_FILE) {
        continue;
      }
      const committed = await readIfThere(path.join(siteDir, file));
      if (committed === null) {
        problems.push(`${file} is missing`);
      } else if (committed !== text) {
        problems.push(`${file} is stale`);
      }
    }
  } else {
    const committedIndex = await readIfThere(path.join(siteDir, INDEX_FILE));
    if (committedIndex === null) {
      problems.push(`${INDEX_FILE} is missing`);
    } else if (committedIndex !== toJson(index)) {
      problems.push(`${INDEX_FILE} is stale`);
    }
    for (const { file, voucher } of entries) {
      const text = await readIfThere(path.join(siteDir, file));
      if (text === null) {
        problems.push(`${file} is missing`);
        continue;
      }
      /** @type {any} */
      let signed;
      try {
        signed = JSON.parse(text);
      } catch {
        problems.push(`${file} is not valid JSON`);
        continue;
      }
      const same = canonicalize(signed?.voucher ?? null) === canonicalize(voucher);
      const keyOk = pinnedKey !== null && typeof signed?.sig === "string";
      const verified = same && keyOk && (await verifyDetached(/** @type {Ed25519Jwk} */ (pinnedKey), new TextEncoder().encode(canonicalize(voucher)), signed.sig).catch(() => false));
      if (!same) {
        problems.push(`${file} is stale (its voucher no longer matches the issuer config)`);
      } else if (!verified) {
        problems.push(`${file} is stale (its signature does not verify against the pinned key)`);
      } else if (text !== toJson({ voucher, sig: signed.sig })) {
        problems.push(`${file} is not in canonical layout`);
      }
    }
  }
  for (const file of await listVoucherFiles(siteDir)) {
    if (!expected.has(file)) {
      problems.push(`${file} should not exist (no issuer config produces it)`);
    }
  }
  return { ok: problems.length === 0, mode: matches ? "byte-for-byte" : "committed-key", problems };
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
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--rotate") {
      rotate = true;
    } else if (arg === "--site-dir" || arg === "--instances-dir" || arg === "--keys-dir") {
      const value = argv[++i];
      if (!value) {
        console.error(`${arg} needs a folder`);
        return 2;
      }
      options[arg.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = path.resolve(value);
    } else {
      console.error("Usage: node scripts/sign-vouchers.mjs [--check | --rotate] [--site-dir <dir>] [--instances-dir <dir>] [--keys-dir <dir>]");
      return 2;
    }
  }
  if (check && rotate) {
    console.error("--rotate re-pins the signing key and cannot be combined with --check");
    return 2;
  }
  try {
    if (check) {
      const result = await checkSite(options);
      if (!result.ok) {
        for (const problem of result.problems) {
          console.error(`STALE ${problem}`);
        }
        console.error("pca-vouchers: out of date. Run: node scripts/sign-vouchers.mjs");
        return 1;
      }
      console.log(`pca-vouchers: current (${result.mode === "byte-for-byte" ? "re-signed and compared byte for byte" : "signatures verified against the pinned key; no matching local key to re-sign with"})`);
      return 0;
    }
    const { files } = await writeSite({ ...options, rotate });
    console.log(`pca-vouchers: wrote ${files.length} files under ${path.relative(REPO_ROOT, options.siteDir ?? DEFAULT_SITE_DIR) || "."}`);
    return 0;
  } catch (error) {
    console.error(`pca-vouchers: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
