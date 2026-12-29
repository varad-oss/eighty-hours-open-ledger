// The wallet's own copy of the state's public files, so that opening the wallet contacts no other site.
//
// Usage:
//   node scripts/sync-state-copy.mjs           # copy sites/juniper-coverage's files into sites/hours-wallet/state
//   node scripts/sync-state-copy.mjs --check   # fail (exit 1) when the committed copy differs
//
// The copy holds what the wallet reads from the state: its published rules, its report form, its list of trusted
// organizations, and the part of its manifest that names them and their fingerprints. The wallet starts from this copy
// and checks the same fingerprints. It asks the state itself for current files once the member reads a notice.
// scripts/deploy.mjs makes the hosted copy from the hosted state site with the same function.

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The folder in the wallet that holds the copy. */
export const STATE_COPY = "state";

/**
 * @param {string} juniperDir - The state's site.
 * @returns {Promise<Map<string, Buffer>>} The copy: each file's path in the folder, and its bytes.
 */
export async function stateCopy(juniperDir) {
  const { trust, rules, form } = JSON.parse(await readFile(path.join(juniperDir, "agent-manifest.json"), "utf8"));
  // Text, not a page: the wallet reads it as a template, and it is never opened at this address.
  const formPath = /\.txt$/.test(form.path) ? form.path : `${form.path}.txt`;
  const manifest = { copied_from: "The State of Juniper's coverage office (fictional): its agent-manifest.json", trust, rules, form: { ...form, path: formPath } };
  /** @type {Map<string, Buffer>} */
  const files = new Map([["manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)]]);
  files.set(path.normalize(formPath), await readFile(path.join(juniperDir, form.path)));
  for (const file of [...Object.values(trust.anchors), ...Object.values(rules).map((/** @type {any} */ entry) => entry.path)]) {
    files.set(path.normalize(file), await readFile(path.join(juniperDir, file)));
  }
  return files;
}

/**
 * @param {string} juniperDir - The state's site.
 * @param {string} walletDir - The wallet's site.
 * @returns {Promise<void>} Replaces the wallet's copy.
 */
export async function writeStateCopy(juniperDir, walletDir) {
  const files = await stateCopy(juniperDir);
  const target = path.join(walletDir, STATE_COPY);
  await rm(target, { recursive: true, force: true });
  for (const [name, bytes] of files) {
    await mkdir(path.dirname(path.join(target, name)), { recursive: true });
    await writeFile(path.join(target, name), bytes);
  }
}

/**
 * @param {string} juniperDir - The state's site.
 * @param {string} walletDir - The wallet's site.
 * @returns {Promise<string[]>} The files that are missing, extra or different. Empty when the copy is current.
 */
export async function checkStateCopy(juniperDir, walletDir) {
  const files = await stateCopy(juniperDir);
  const target = path.join(walletDir, STATE_COPY);
  const entries = await readdir(target, { recursive: true, withFileTypes: true }).catch(() => []);
  const present = entries.filter((e) => !e.isDirectory()).map((e) => path.relative(target, path.join(e.parentPath, e.name)));
  const wrong = present.filter((name) => !files.has(name));
  for (const [name, bytes] of files) {
    const found = await readFile(path.join(target, name)).catch(() => null);
    if (found === null || !found.equals(bytes)) {
      wrong.push(name);
    }
  }
  return wrong.sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const juniper = path.join(REPO_ROOT, "sites", "juniper-coverage");
  const wallet = path.join(REPO_ROOT, "sites", "hours-wallet");
  if (process.argv.includes("--check")) {
    const wrong = await checkStateCopy(juniper, wallet);
    if (wrong.length > 0) {
      console.error(`sites/hours-wallet/${STATE_COPY} differs from the state's files: ${wrong.join(", ")}. Run node scripts/sync-state-copy.mjs`);
      process.exitCode = 1;
    } else {
      console.log("the wallet's copy of the state's files is current");
    }
  } else {
    await writeStateCopy(juniper, wallet);
    console.log(`copied the state's files into sites/hours-wallet/${STATE_COPY}`);
  }
}
