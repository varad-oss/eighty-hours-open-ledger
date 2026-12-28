// Development signing keys for the local demo world.
//
// `getDevKeys(name)` returns an Ed25519 key pair for a named local signer, such as an issuer or
// a voucher signer. The first call generates the pair with the ledger's own crypto module and
// stores it in `.dev-keys/<name>.json` (git-ignored, file mode 0600); later calls reuse it, so
// the keys survive restarts and the published keys stay stable across a demo session.
//
// These are throwaway local keys. Production keys are created at deploy time and held as
// secrets; they are never in this repository. Private key material is never printed.

import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generateKeyPair } from "@ohl/ledger/crypto";

/** @typedef {import("@ohl/ledger/crypto").Ed25519Jwk} Ed25519Jwk */

/** Repository root, resolved from this file's location. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The default folder for stored keys. It is listed in `.gitignore`. */
export const DEV_KEYS_DIR = path.join(REPO_ROOT, ".dev-keys");

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check a stored pair: both halves are Ed25519 OKP keys, only the private half has `d`, and
 * the public parts agree.
 *
 * @param {unknown} data - The parsed file.
 * @returns {data is { publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk }} True when usable.
 */
function isKeyFile(data) {
  if (!isRecord(data) || !isRecord(data.publicJwk) || !isRecord(data.privateJwk)) {
    return false;
  }
  const { publicJwk, privateJwk } = data;
  return (
    publicJwk.kty === "OKP" &&
    publicJwk.crv === "Ed25519" &&
    typeof publicJwk.x === "string" &&
    publicJwk.d === undefined &&
    privateJwk.kty === "OKP" &&
    privateJwk.crv === "Ed25519" &&
    typeof privateJwk.x === "string" &&
    typeof privateJwk.d === "string"
  );
}

/**
 * Read and check one stored pair, tightening a loose file mode.
 *
 * @param {string} file - The key file.
 * @returns {Promise<{ publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk }>} The pair. Throws Error naming the file, never its contents, when it is unusable.
 */
async function readKeyFile(file) {
  const text = await readFile(file, "utf8");
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`dev keys: ${file} is not valid JSON. Delete it to generate new keys.`);
  }
  if (!isKeyFile(data)) {
    throw new Error(`dev keys: ${file} is not an Ed25519 key pair. Delete it to generate new keys.`);
  }
  if (data.publicJwk.x !== data.privateJwk.x) {
    throw new Error(`dev keys: the public and private keys in ${file} do not match. Delete it to generate new keys.`);
  }
  await chmod(file, 0o600);
  return { publicJwk: data.publicJwk, privateJwk: data.privateJwk };
}

/**
 * Get the development key pair for a named signer, creating and storing it on first use.
 *
 * @param {string} name - The signer's name: lowercase letters, digits and "-", at most 64, starting with a letter or digit.
 * @param {{ dir?: string }} [options] - `dir` is the folder that holds the key files (default `.dev-keys/` in the repository).
 * @returns {Promise<{ publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk }>} The key pair as JWKs. Throws Error for a bad name or an unusable stored file.
 */
export async function getDevKeys(name, { dir = DEV_KEYS_DIR } = {}) {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new Error(`dev keys: bad key name ${JSON.stringify(name)}; use lowercase letters, digits and "-"`);
  }
  const file = path.join(dir, `${name}.json`);
  try {
    return await readKeyFile(file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      throw error;
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pair = await generateKeyPair();
  // Write a private temporary file, then link it into place: the link fails with EEXIST when
  // another call got there first (that one wins and is read below), and a reader never sees a
  // half-written file.
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ publicJwk: pair.publicJwk, privateJwk: pair.privateJwk }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  try {
    await link(temporary, file);
    return pair;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST") {
      return readKeyFile(file);
    }
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
