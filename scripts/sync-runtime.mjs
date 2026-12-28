// Copy the agentify-website browser runtime into a site, applying that site's local patches.
//
// Usage:
//   node scripts/sync-runtime.mjs <site-dir> [--patches <dir>]
//   node scripts/sync-runtime.mjs <site-dir> [--patches <dir>] --check
//
// Without --patches, the patches are the ones this file lists for the site's folder name (patchDirFor), so a rebuild
// or a check cannot leave them out by accident. Every site with an assistant carries patches/wallet.
//
// --check changes nothing: it builds the runtime in a temporary folder and fails (exit 1) when the site's committed
// runtime is not exactly the skill's runtime plus the patches.
//
// The skill's own runtime folder is never modified. Each site gets a fresh copy, and the
// copy is patched with `git apply --directory=runtime`.

import { cp, lstat, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

/** Repository root, resolved from this file's location. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The skill runtime to copy, relative to the repository root. */
export const RUNTIME_SOURCE = path.join(".claude", "skills", "agentify-website", "runtime");

/** The sites whose runtime copy is the skill's runtime plus patches, by folder name, and where their patches are. */
const SITE_PATCHES = Object.freeze({
  "hours-wallet": "wallet",
  "juniper-coverage": "wallet",
  "tri-river-food": "wallet",
  "riverbend-health": "wallet",
  "helping-hands-hub": "wallet",
});

/**
 * @param {string} name - A site's folder name.
 * @returns {string | undefined} The folder of the patches that site's runtime carries, or undefined for a plain copy.
 */
export function patchDirFor(name) {
  return Object.hasOwn(SITE_PATCHES, name) ? path.join(REPO_ROOT, "patches", SITE_PATCHES[/** @type {keyof typeof SITE_PATCHES} */ (name)]) : undefined;
}

/**
 * List the *.patch files in a directory, sorted by name.
 *
 * @param {string} patchDir - The directory to read. It may not exist.
 * @returns {Promise<string[]>} The absolute patch paths, or an empty list when the directory is missing or has none.
 */
async function listPatches(patchDir) {
  let names;
  try {
    names = await readdir(patchDir);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => path.resolve(patchDir, name));
}

/**
 * Replace `<siteDir>/runtime` with a fresh copy of the skill runtime, then apply patches.
 *
 * Any existing `<siteDir>/runtime` is deleted first, so stale files never survive a sync.
 * Patches are applied with `git apply --directory=runtime` run inside the site folder.
 * They apply only when patchDir exists and contains *.patch files, in sorted order.
 *
 * @param {string} siteDir - The site folder that receives the `runtime` subfolder.
 * @param {{patchDir?: string}} [options] - Optional settings. patchDir is a folder of *.patch
 *   files with paths relative to the runtime root.
 * @returns {Promise<void>} Resolves when the copy and the patches are done.
 * @throws {Error} When the source is missing or a patch does not apply.
 */
export async function syncRuntime(siteDir, { patchDir } = /** @type {{patchDir?: string}} */ ({})) {
  const source = path.join(REPO_ROOT, RUNTIME_SOURCE);
  await stat(source);
  const target = path.join(siteDir, "runtime");
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true });
  if (!patchDir) {
    return;
  }
  for (const patch of await listPatches(patchDir)) {
    try {
      // The ceiling stops git from finding the enclosing repository. Inside a repository,
      // `git apply` run from a subfolder skips patches that touch files above the repo root.
      await execFileAsync("git", ["apply", "--directory=runtime", patch], {
        cwd: siteDir,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(siteDir)) },
      });
    } catch (error) {
      const failure = /** @type {Error & {stderr?: string}} */ (error);
      throw new Error(`Patch ${patch} failed to apply to ${target}: ${failure.stderr || failure.message}`);
    }
  }
}

/**
 * List everything under a folder that is not a folder itself: files, and symbolic links (never followed).
 *
 * @param {string} dir - The folder.
 * @returns {Promise<Array<{ name: string, link: boolean }>>} Relative paths, sorted. Empty when the folder is missing.
 */
async function filesUnder(dir, prefix = "") {
  let entries;
  try {
    entries = await readdir(path.join(dir, prefix), { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await filesUnder(dir, name)));
    } else {
      found.push({ name, link: !entry.isFile() });
    }
  }
  return found.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Say whether `<siteDir>/runtime` is exactly the skill's runtime plus the patches. Nothing is changed.
 *
 * @param {string} siteDir - The site folder.
 * @param {{patchDir?: string}} [options] - The patches to apply, as for syncRuntime.
 * @returns {Promise<string[]>} The files that differ, exist on one side only, or are symbolic links. Empty when the runtime is as it should be.
 */
export async function checkRuntime(siteDir, { patchDir } = /** @type {{patchDir?: string}} */ ({})) {
  const scratch = await mkdtemp(path.join(tmpdir(), "ohl-runtime-check-"));
  try {
    await syncRuntime(scratch, { patchDir });
    const expected = path.join(scratch, "runtime");
    const actual = path.join(siteDir, "runtime");
    if ((await lstat(actual).catch(() => null))?.isSymbolicLink()) {
      return ["runtime (a symbolic link)"];
    }
    const [wanted, had] = await Promise.all([filesUnder(expected), filesUnder(actual)]);
    const want = wanted.map((f) => f.name);
    const have = had.map((f) => f.name);
    const links = new Set(had.filter((f) => f.link).map((f) => f.name));
    const differ = want.filter((f) => !have.includes(f)).concat(have.filter((f) => !want.includes(f)));
    for (const file of want.filter((f) => have.includes(f))) {
      // A link is never the committed file, whatever it points at.
      if (links.has(file)) {
        differ.push(file);
        continue;
      }
      const [a, b] = await Promise.all([readFile(path.join(expected, file)), readFile(path.join(actual, file))]);
      if (!a.equals(b)) {
        differ.push(file);
      }
    }
    return differ.sort();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const patchFlag = args.indexOf("--patches");
  const givenPatches = patchFlag === -1 ? undefined : args.splice(patchFlag, 2)[1];
  const checkFlag = args.indexOf("--check");
  const check = checkFlag !== -1;
  if (check) {
    args.splice(checkFlag, 1);
  }
  const patchDir = givenPatches ? path.resolve(givenPatches) : args.length === 1 ? patchDirFor(path.basename(path.resolve(args[0]))) : undefined;
  if (args.length !== 1) {
    console.error("Usage: node scripts/sync-runtime.mjs <site-dir> [--patches <dir>] [--check]");
    process.exitCode = 2;
  } else if (check) {
    const differ = await checkRuntime(path.resolve(args[0]), { patchDir });
    if (differ.length > 0) {
      console.error(`${args[0]}/runtime is not the skill's runtime plus the patches. Differs: ${differ.join(", ")}. Run without --check to rebuild it.`);
      process.exitCode = 1;
    } else {
      console.log(`${args[0]}/runtime is the skill's runtime${patchDir ? " plus the patches" : ""}`);
    }
  } else {
    await syncRuntime(path.resolve(args[0]), { patchDir });
    console.log(`runtime synced into ${args[0]}/runtime`);
  }
}
