import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, access, rm, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { syncRuntime, checkRuntime, RUNTIME_SOURCE } from "../sync-runtime.mjs";
import { syncLedger, LEDGER_SOURCE } from "../sync-ledger.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Make an empty temporary folder.
 *
 * @returns {Promise<string>} The folder path.
 */
async function tempSite() {
  return mkdtemp(path.join(tmpdir(), "ohl-sync-"));
}

/**
 * Test whether a file exists.
 *
 * @param {string} file - The path to test.
 * @returns {Promise<boolean>} True when the file can be accessed.
 */
async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

test("syncRuntime copies the skill runtime and removes stale files", async () => {
  const site = await tempSite();
  try {
    await mkdir(path.join(site, "runtime"), { recursive: true });
    await writeFile(path.join(site, "runtime", "old.js"), "// stale\n");

    await syncRuntime(site);

    const copied = await readFile(path.join(site, "runtime", "LICENSE.txt"));
    const original = await readFile(path.join(REPO, RUNTIME_SOURCE, "LICENSE.txt"));
    assert.ok(copied.equals(original), "LICENSE.txt must be identical to the source");
    assert.equal(await exists(path.join(site, "runtime", "old.js")), false, "stale file must be removed");
    assert.equal(await exists(path.join(site, "runtime", "kernel.js")), true);
  } finally {
    await rm(site, { recursive: true, force: true });
  }
});

test("syncRuntime applies *.patch files from patchDir, in sorted order", async () => {
  const site = await tempSite();
  const patches = await tempSite();
  try {
    await syncRuntime(site);
    const original = await readFile(path.join(site, "runtime", "README.md"), "utf8");
    const context = original.split("\n").slice(0, 3);
    const patch = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,3 +1,4 @@",
      ` ${context[0]}`,
      "+patched line",
      ` ${context[1]}`,
      ` ${context[2]}`,
      "",
    ].join("\n");
    await writeFile(path.join(patches, "0001-readme.patch"), patch);

    await syncRuntime(site, { patchDir: patches });

    const patched = await readFile(path.join(site, "runtime", "README.md"), "utf8");
    assert.equal(patched.split("\n")[1], "patched line");
    assert.equal(patched.split("\n")[0], context[0]);
    // The original skill runtime must never be touched.
    const source = await readFile(path.join(REPO, RUNTIME_SOURCE, "README.md"), "utf8");
    assert.equal(source, original);
  } finally {
    await rm(site, { recursive: true, force: true });
    await rm(patches, { recursive: true, force: true });
  }
});

test("syncRuntime patches apply to a site inside a git repository", async () => {
  const site = await mkdtemp(path.join(REPO, "scripts", "test", "tmp-site-"));
  const patches = await tempSite();
  try {
    await syncRuntime(site);
    const original = await readFile(path.join(site, "runtime", "README.md"), "utf8");
    const context = original.split("\n").slice(0, 3);
    await writeFile(
      path.join(patches, "0001.patch"),
      ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1,3 +1,4 @@",
        ` ${context[0]}`, "+patched line", ` ${context[1]}`, ` ${context[2]}`, ""].join("\n"),
    );
    await syncRuntime(site, { patchDir: patches });
    const patched = await readFile(path.join(site, "runtime", "README.md"), "utf8");
    assert.equal(patched.split("\n")[1], "patched line");
  } finally {
    await rm(site, { recursive: true, force: true });
    await rm(patches, { recursive: true, force: true });
  }
});

test("syncRuntime ignores a missing or empty patchDir", async () => {
  const site = await tempSite();
  const empty = await tempSite();
  try {
    await syncRuntime(site, { patchDir: path.join(site, "does-not-exist") });
    await syncRuntime(site, { patchDir: empty });
    assert.equal(await exists(path.join(site, "runtime", "index.js")), true);
  } finally {
    await rm(site, { recursive: true, force: true });
    await rm(empty, { recursive: true, force: true });
  }
});

test("syncLedger copies every src/*.js and nothing else", async () => {
  const site = await tempSite();
  const src = await tempSite();
  try {
    await writeFile(path.join(src, "a.js"), "export const a = 1;\n");
    await writeFile(path.join(src, "b.js"), "export const b = 2;\n");
    await writeFile(path.join(src, "notes.md"), "not code\n");
    await writeFile(path.join(src, "c.d.ts"), "export {};\n");
    await mkdir(path.join(site, "ledger"), { recursive: true });
    await writeFile(path.join(site, "ledger", "stale.js"), "// stale\n");

    await syncLedger(site, { srcDir: src });

    const files = (await readdir(path.join(site, "ledger"))).sort();
    assert.deepEqual(files, ["a.js", "b.js"]);
    assert.equal(await readFile(path.join(site, "ledger", "a.js"), "utf8"), "export const a = 1;\n");
  } finally {
    await rm(site, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true });
  }
});

test("syncLedger defaults to packages/ledger/src", () => {
  assert.equal(LEDGER_SOURCE, path.join("packages", "ledger", "src"));
});

test("checkRuntime is empty for a fresh copy and names a file that was edited, added or removed", async () => {
  const site = await tempSite();
  try {
    await syncRuntime(site);
    assert.deepEqual(await checkRuntime(site), []);
    await writeFile(path.join(site, "runtime", "kernel.js"), "// edited\n");
    await writeFile(path.join(site, "runtime", "extra.js"), "// added\n");
    await rm(path.join(site, "runtime", "LICENSE.txt"));
    assert.deepEqual(await checkRuntime(site), ["LICENSE.txt", "extra.js", "kernel.js"]);
  } finally {
    await rm(site, { recursive: true, force: true });
  }
});

test("checkRuntime names a symbolic link: an extra one, one in place of a file or a folder, and a linked runtime folder", async () => {
  const site = await tempSite();
  const outside = await tempSite();
  try {
    await syncRuntime(site);
    const runtime = path.join(site, "runtime");
    await writeFile(path.join(outside, "elsewhere.js"), "// elsewhere\n");
    await symlink(path.join(outside, "elsewhere.js"), path.join(runtime, "extra-link.js"));
    await symlink(outside, path.join(runtime, "extra-folder"));
    await symlink(path.join(outside, "missing.js"), path.join(runtime, "dangling.js"));
    assert.deepEqual(await checkRuntime(site), ["dangling.js", "extra-folder", "extra-link.js"]);

    // A link to identical bytes is still not the committed file.
    await syncRuntime(site);
    await rename(path.join(runtime, "kernel.js"), path.join(outside, "kernel.js"));
    await symlink(path.join(outside, "kernel.js"), path.join(runtime, "kernel.js"));
    assert.deepEqual(await checkRuntime(site), ["kernel.js"]);

    await syncRuntime(site);
    await rename(runtime, path.join(outside, "runtime"));
    await symlink(path.join(outside, "runtime"), runtime);
    assert.deepEqual(await checkRuntime(site), ["runtime (a symbolic link)"]);
  } finally {
    await rm(site, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("the wallet's committed runtime is the skill's runtime plus patches/wallet", async () => {
  assert.deepEqual(await checkRuntime(path.join(REPO, "sites", "hours-wallet"), { patchDir: path.join(REPO, "patches", "wallet") }), []);
});
