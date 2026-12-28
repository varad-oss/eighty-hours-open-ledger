// Copy the shared ledger library (packages/ledger/src/*.js) into a site.
//
// Usage:
//   node scripts/sync-ledger.mjs <site-dir>
//
// Sites are static, so each one carries its own copy of the browser-safe library.

import { cp, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root, resolved from this file's location. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The ledger source folder, relative to the repository root. */
export const LEDGER_SOURCE = path.join("packages", "ledger", "src");

/**
 * Replace `<siteDir>/ledger` with a copy of every `*.js` file in the ledger source folder.
 *
 * Any existing `<siteDir>/ledger` is deleted first. Only top-level `.js` files are copied:
 * no type declarations, notes or subfolders.
 *
 * @param {string} siteDir - The site folder that receives the `ledger` subfolder.
 * @param {{srcDir?: string}} [options] - Optional settings. srcDir is the folder to copy from,
 *   `packages/ledger/src` by default.
 * @returns {Promise<void>} Resolves when the copy is done.
 * @throws {Error} When the source folder does not exist.
 */
export async function syncLedger(siteDir, { srcDir } = /** @type {{srcDir?: string}} */ ({})) {
  const source = srcDir ?? path.join(REPO_ROOT, LEDGER_SOURCE);
  const entries = await readdir(source, { withFileTypes: true });
  const target = path.join(siteDir, "ledger");
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".js")) {
      await cp(path.join(source, entry.name), path.join(target, entry.name));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error("Usage: node scripts/sync-ledger.mjs <site-dir>");
    process.exitCode = 2;
  } else {
    await syncLedger(path.resolve(args[0]));
    console.log(`ledger synced into ${args[0]}/ledger`);
  }
}
