// Run every test file under a folder with `node --test`, for a workspace package, but succeed when it has no tests yet.
//
// Usage (from a package folder):
//   node ../../scripts/run-node-tests.mjs test
//
// A missing or empty test folder prints a note and exits 0. Any real test failure exits non-zero.

import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Test whether a folder holds any test files, at any depth.
 *
 * @param {string} dir - The folder to search. It may not exist.
 * @returns {Promise<boolean>} True when a `*.test.js`, `*.test.mjs` or `*.test.cjs` file exists under it.
 */
export async function hasTests(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== "node_modules") {
      if (await hasTests(path.join(dir, entry.name))) {
        return true;
      }
    } else if (/\.test\.[cm]?js$/.test(entry.name)) {
      return true;
    }
  }
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? "test";
  if (!(await hasTests(dir))) {
    console.log(`no tests yet in ${dir}/`);
  } else {
    // A pattern, not a folder: Node 22 and 24 read a bare folder as a module to run.
    const child = spawn(process.execPath, ["--test", `${dir}/**/*.test.{js,mjs,cjs}`], { stdio: "inherit" });
    process.exitCode = await new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  }
}
