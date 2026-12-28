import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { signDetached, verifyDetached } from "@ohl/ledger/crypto";
import { getDevKeys } from "../dev-keys.mjs";

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, "..", "..");

/**
 * Run a body with a fresh empty keys folder, and delete it afterwards.
 *
 * @param {(dir: string) => Promise<void>} body - The test body.
 * @returns {Promise<void>} Resolves when the body and the cleanup are done.
 */
async function withDir(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-keys-"));
  try {
    await body(path.join(dir, ".dev-keys"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the first call creates a usable Ed25519 pair in a 0600 file", async () => {
  await withDir(async (dir) => {
    const keys = await getDevKeys("northgate", { dir });
    const file = path.join(dir, "northgate.json");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    const payload = new TextEncoder().encode("probe");
    assert.equal(await verifyDetached(keys.publicJwk, payload, await signDetached(keys.privateJwk, payload)), true);
    assert.equal(keys.publicJwk.d, undefined, "the public key carries no private part");
    assert.equal(typeof keys.privateJwk.d, "string");
  });
});

test("a second call reuses the stored pair and does not rewrite the file", async () => {
  await withDir(async (dir) => {
    const first = await getDevKeys("riverside", { dir });
    const file = path.join(dir, "riverside.json");
    const before = await readFile(file, "utf8");
    const again = await getDevKeys("riverside", { dir });
    assert.deepEqual(again, first);
    assert.equal(await readFile(file, "utf8"), before);
  });
});

test("different names get different pairs", async () => {
  await withDir(async (dir) => {
    const a = await getDevKeys("a-site", { dir });
    const b = await getDevKeys("b-site", { dir });
    assert.notEqual(a.publicJwk.x, b.publicJwk.x);
  });
});

test("parallel first calls for one name agree on one pair", async () => {
  await withDir(async (dir) => {
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => getDevKeys("shared", { dir })));
    for (const keys of all) {
      assert.deepEqual(keys, all[0]);
    }
  });
});

test("a looser file mode is tightened to 0600 on reuse", async () => {
  await withDir(async (dir) => {
    await getDevKeys("loose", { dir });
    const file = path.join(dir, "loose.json");
    await chmod(file, 0o644);
    await getDevKeys("loose", { dir });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  });
});

test("names that could leave the folder are refused", async () => {
  await withDir(async (dir) => {
    for (const name of ["../escape", "a/b", "", ".hidden", "UPPER", "x".repeat(65), "a b"]) {
      await assert.rejects(() => getDevKeys(name, { dir }), /key name/i, JSON.stringify(name));
    }
  });
});

test("a corrupt file is an error and is not overwritten", async () => {
  await withDir(async (dir) => {
    await getDevKeys("broken", { dir });
    const file = path.join(dir, "broken.json");
    await writeFile(file, "{not json", { mode: 0o600 });
    await assert.rejects(() => getDevKeys("broken", { dir }), /broken\.json/);
    assert.equal(await readFile(file, "utf8"), "{not json");
  });
});

test("a file whose public and private halves differ is an error", async () => {
  await withDir(async (dir) => {
    const one = await getDevKeys("one", { dir });
    const two = await getDevKeys("two", { dir });
    await writeFile(path.join(dir, "one.json"), JSON.stringify({ publicJwk: two.publicJwk, privateJwk: one.privateJwk }), { mode: 0o600 });
    await assert.rejects(() => getDevKeys("one", { dir }), /do not match/i);
  });
});

test("private material is never written to the console", async () => {
  await withDir(async (dir) => {
    /** @type {string[]} */
    const seen = [];
    const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
    const capture = (/** @type {unknown[]} */ ...args) => {
      seen.push(args.map(String).join(" "));
    };
    Object.assign(console, { log: capture, info: capture, warn: capture, error: capture, debug: capture });
    let keys;
    try {
      keys = await getDevKeys("quiet", { dir });
      await getDevKeys("quiet", { dir });
    } finally {
      Object.assign(console, originals);
    }
    assert.ok(!seen.join("\n").includes(/** @type {string} */ (keys.privateJwk.d)));
  });
});

test(".dev-keys/ is ignored by git", async () => {
  await run("git", ["check-ignore", "-q", ".dev-keys/northgate.json"], { cwd: REPO });
});
