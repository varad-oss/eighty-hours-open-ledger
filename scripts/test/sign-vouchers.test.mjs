import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { validateVoucherShape } from "@ohl/ledger/binding";
import { getDevKeys } from "../dev-keys.mjs";
import { checkSite, EXPIRES_AT, ISSUED_AT, SIGNER_ID, writeSite } from "../sign-vouchers.mjs";
import { WORLD } from "../world-config.mjs";

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, "..", "..");
const SCRIPT = path.join(REPO, "scripts", "sign-vouchers.mjs");
const INSTANCES = path.join(REPO, "workers", "issuer", "instances");

/**
 * Run a body in a scratch folder holding an empty site folder, a copy of the issuer instance
 * configs and an empty keys folder, then delete it.
 *
 * @param {(paths: { siteDir: string, instancesDir: string, keysDir: string }) => Promise<void>} body - The test body.
 * @returns {Promise<void>} Resolves when the body and the cleanup are done.
 */
async function scratch(body) {
  const root = await mkdtemp(path.join(tmpdir(), "ohl-vouchers-"));
  try {
    const instancesDir = path.join(root, "instances");
    await cp(INSTANCES, instancesDir, { recursive: true });
    await body({ siteDir: path.join(root, "site"), instancesDir, keysDir: path.join(root, "keys") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Read every file under a folder as text, by relative path.
 *
 * @param {string} dir - The folder.
 * @returns {Promise<Record<string, string>>} The files.
 */
async function snapshot(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      out[path.relative(dir, file)] = await readFile(file, "utf8");
    }
  }
  return out;
}

test("one binding voucher per issuer config and profile, all valid and naming issuer_network", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const index = JSON.parse(await readFile(path.join(paths.siteDir, "vouchers", "index.json"), "utf8"));
    assert.deepEqual(Object.keys(index.profiles).sort(), ["hosted", "local"]);
    for (const [profile, list] of Object.entries(index.profiles)) {
      assert.deepEqual(
        list.map((/** @type {any} */ e) => e.issuer_network).sort(),
        ["northgate_pantry", "riverbend_health", "riverside_kitchen"],
        profile,
      );
      for (const entry of list) {
        const signed = JSON.parse(await readFile(path.join(paths.siteDir, entry.path), "utf8"));
        assert.equal(validateVoucherShape(signed.voucher).ok, true);
        assert.equal(signed.voucher.kind, "binding");
        assert.equal(signed.voucher.signer, SIGNER_ID);
        assert.equal(signed.voucher.issuer_network, entry.issuer_network);
        assert.equal(signed.voucher.issued_at, ISSUED_AT);
        assert.equal(signed.voucher.expires_at, EXPIRES_AT);
      }
    }
    const local = index.profiles.local.find((/** @type {any} */ e) => e.issuer_network === "northgate_pantry");
    assert.equal(local.issuer_origin, WORLD["tri-river"].origin);
    const hosted = index.profiles.hosted.find((/** @type {any} */ e) => e.issuer_network === "northgate_pantry");
    assert.equal(hosted.issuer_origin, "https://tri-river-food.pages.dev");
  });
});

test("same input gives byte-identical output, and the clock is never read", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const first = await snapshot(paths.siteDir);
    const realNow = Date.now;
    Date.now = () => {
      throw new Error("the voucher script must not read the clock");
    };
    try {
      await writeSite(paths);
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(await snapshot(paths.siteDir), first);
  });
});

test("--check passes on fresh output and writes nothing", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const before = await snapshot(paths.siteDir);
    const result = await checkSite(paths);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
    assert.deepEqual(await snapshot(paths.siteDir), before);
  });
});

test("--check catches stale JSON: a changed EIN, a tampered signature, a missing or extra file", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const file = path.join(paths.siteDir, "vouchers", "local", "northgate_pantry.json");
    const original = await readFile(file, "utf8");

    // The issuer config changed after the vouchers were signed.
    const config = path.join(paths.instancesDir, "tri-river-food", "northgate.config.json");
    const configText = await readFile(config, "utf8");
    await writeFile(config, configText.replace("99-1000001", "99-1000099"));
    let result = await checkSite(paths);
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /northgate_pantry/);
    await writeFile(config, configText);
    assert.equal((await checkSite(paths)).ok, true);

    // A signature that no longer verifies.
    const signed = JSON.parse(original);
    signed.sig = `${signed.sig.slice(0, -2)}${signed.sig.endsWith("AA") ? "BB" : "AA"}`;
    await writeFile(file, `${JSON.stringify(signed, null, 2)}\n`);
    result = await checkSite(paths);
    assert.equal(result.ok, false);
    await writeFile(file, original);

    // A voucher file removed, and one that should not be there.
    await rm(file);
    assert.equal((await checkSite(paths)).ok, false);
    await writeFile(file, original);
    await writeFile(path.join(paths.siteDir, "vouchers", "local", "stray.json"), "{}\n");
    result = await checkSite(paths);
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /stray\.json/);
  });
});

test("--check without a local key still verifies signatures against the committed key, and creates no key", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const otherKeys = `${paths.keysDir}-none`;
    const result = await checkSite({ ...paths, keysDir: otherKeys });
    assert.equal(result.ok, true);
    assert.equal(result.mode, "committed-key");
    await assert.rejects(stat(otherKeys), "check mode must not create a keys folder");

    // A body edited and re-signed by someone else's key is still stale: the committed key does not verify it.
    const file = path.join(paths.siteDir, "vouchers", "hosted", "riverbend_health.json");
    const signed = JSON.parse(await readFile(file, "utf8"));
    signed.voucher.ein = "99-1000099";
    await writeFile(file, JSON.stringify(signed, null, 2));
    assert.equal((await checkSite({ ...paths, keysDir: otherKeys })).ok, false);
  });
});

test("--check fails when the local key is not the committed key", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const other = await mkdtemp(path.join(tmpdir(), "ohl-vouchers-other-"));
    try {
      await getDevKeys(SIGNER_ID, { dir: other });
      const result = await checkSite({ ...paths, keysDir: other });
      assert.equal(result.ok, false);
      assert.match(result.problems.join("\n"), /key/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test("no private key material reaches the output or the console", async () => {
  await scratch(async (paths) => {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, "--site-dir", paths.siteDir, "--instances-dir", paths.instancesDir, "--keys-dir", paths.keysDir]);
    const keys = await getDevKeys(SIGNER_ID, { dir: paths.keysDir });
    const secret = /** @type {string} */ (keys.privateJwk.d);
    for (const text of [stdout, stderr, ...Object.values(await snapshot(paths.siteDir))]) {
      assert.equal(text.includes(secret), false);
      assert.equal(/"d"\s*:/.test(text), false);
    }
    const served = JSON.parse(await readFile(path.join(paths.siteDir, ".well-known", "attest-keys.json"), "utf8"));
    assert.equal(served.publicJwk.d, undefined);
    assert.equal(served.publicJwk.x, keys.publicJwk.x);
  });
});

test("the CLI: write, then --check exits 0; stale exits 1", async () => {
  await scratch(async (paths) => {
    const flags = ["--site-dir", paths.siteDir, "--instances-dir", paths.instancesDir, "--keys-dir", paths.keysDir];
    await run(process.execPath, [SCRIPT, ...flags]);
    await run(process.execPath, [SCRIPT, "--check", ...flags]);
    await rm(path.join(paths.siteDir, "vouchers", "index.json"));
    await assert.rejects(run(process.execPath, [SCRIPT, "--check", ...flags]), (/** @type {any} */ error) => error.code === 1 && /index\.json/.test(error.stderr));
    await assert.rejects(run(process.execPath, [SCRIPT, "--nonsense"]), (/** @type {any} */ error) => error.code === 2);
  });
});

test("the committed site is current (the real --check, as check-all runs it)", async () => {
  const result = await checkSite({ siteDir: path.join(REPO, "sites", "pca-vouchers"), instancesDir: INSTANCES, keysDir: path.join(REPO, ".dev-keys") });
  assert.deepEqual(result.problems, []);
});

test("check-all runs the voucher check", async () => {
  const { stdout } = await run(process.execPath, [path.join(REPO, "scripts", "check-all.mjs")]);
  assert.match(stdout, /pca-vouchers: sign-vouchers --check/);
  assert.match(stdout, /pca-vouchers: current/);
});

/** The base64url alphabet, for corrupting a signature at a fully significant character. */
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

test("no local key: a corrupted signature (first character, fully significant) is stale", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const none = `${paths.keysDir}-none`;
    const file = path.join(paths.siteDir, "vouchers", "local", "riverside_kitchen.json");
    const signed = JSON.parse(await readFile(file, "utf8"));
    signed.sig = `${B64[(B64.indexOf(signed.sig[0]) + 1) % 64]}${signed.sig.slice(1)}`;
    await writeFile(file, `${JSON.stringify(signed, null, 2)}\n`);
    const result = await checkSite({ ...paths, keysDir: none });
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /riverside_kitchen\.json.*signature/);
  });
});

test("no local key: a foreign key with every voucher re-signed and the key file swapped fails the pin", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const forgedSite = `${paths.siteDir}-forged`;
    const foreignKeys = `${paths.keysDir}-foreign`;
    await writeSite({ ...paths, siteDir: forgedSite, keysDir: foreignKeys });
    // The forger replaces the key file and every voucher, but cannot change the pin.
    await rm(path.join(paths.siteDir, "vouchers"), { recursive: true });
    await cp(path.join(forgedSite, "vouchers"), path.join(paths.siteDir, "vouchers"), { recursive: true });
    await cp(path.join(forgedSite, ".well-known", "attest-keys.json"), path.join(paths.siteDir, ".well-known", "attest-keys.json"));
    const result = await checkSite({ ...paths, keysDir: `${paths.keysDir}-none` });
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /signer-pin\.json/);
    // The same forgery fails on a machine that has the genuine key too.
    assert.equal((await checkSite(paths)).ok, false);
    await rm(forgedSite, { recursive: true, force: true });
    await rm(foreignKeys, { recursive: true, force: true });
  });
});

test("the pin is written on first signing, names the signer, and a different key needs --rotate", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const pinFile = path.join(paths.siteDir, "signer-pin.json");
    const pin = JSON.parse(await readFile(pinFile, "utf8"));
    assert.deepEqual(Object.keys(pin).sort(), ["signer", "v", "x"]);
    assert.equal(pin.signer, SIGNER_ID);
    const served = JSON.parse(await readFile(path.join(paths.siteDir, ".well-known", "attest-keys.json"), "utf8"));
    assert.equal(pin.x, served.publicJwk.x);

    const before = await snapshot(paths.siteDir);
    const other = `${paths.keysDir}-other`;
    await assert.rejects(writeSite({ ...paths, keysDir: other }), /--rotate/);
    assert.deepEqual(await snapshot(paths.siteDir), before, "a refused signing run changes nothing");

    await writeSite({ ...paths, keysDir: other, rotate: true });
    const rotated = JSON.parse(await readFile(pinFile, "utf8"));
    assert.notEqual(rotated.x, pin.x);
    assert.equal((await checkSite({ ...paths, keysDir: other })).ok, true);
    assert.equal((await checkSite({ ...paths, keysDir: `${paths.keysDir}-none` })).ok, true);
    await rm(other, { recursive: true, force: true });
  });
});

test("--check fails without a pin, and the mismatch message tells a fresh machine what to do", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    await rm(path.join(paths.siteDir, "signer-pin.json"));
    const none = { ...paths, keysDir: `${paths.keysDir}-none` };
    assert.match((await checkSite(none)).problems.join("\n"), /signer-pin\.json is missing/);
    await writeSite(paths);
    const other = await mkdtemp(path.join(tmpdir(), "ohl-vouchers-other-"));
    try {
      await getDevKeys(SIGNER_ID, { dir: other });
      const text = (await checkSite({ ...paths, keysDir: other })).problems.join("\n");
      assert.match(text, /--rotate/);
      assert.match(text, /\.dev-keys|local key/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test("the CLI accepts --rotate", async () => {
  await scratch(async (paths) => {
    const flags = ["--site-dir", paths.siteDir, "--instances-dir", paths.instancesDir];
    await run(process.execPath, [SCRIPT, ...flags, "--keys-dir", paths.keysDir]);
    await assert.rejects(run(process.execPath, [SCRIPT, ...flags, "--keys-dir", `${paths.keysDir}-b`]), (/** @type {any} */ e) => e.code === 1 && /--rotate/.test(e.stderr));
    await run(process.execPath, [SCRIPT, "--rotate", ...flags, "--keys-dir", `${paths.keysDir}-b`]);
  });
});

test("an instance folder with no world site is refused", async () => {
  await scratch(async (paths) => {
    await mkdir(path.join(paths.instancesDir, "mystery-site"));
    await writeFile(path.join(paths.instancesDir, "mystery-site", "x.config.json"), JSON.stringify({ origin: "https://m.example", network: "m_net", ein: "99-1000050" }));
    await assert.rejects(writeSite(paths), /mystery-site/);
  });
});

test("the counterfeit Helping Hands Hub's instance is skipped: no voucher or index entry names it, and the folder is not an error", async () => {
  await scratch(async (paths) => {
    await writeSite(paths);
    const written = await snapshot(paths.siteDir);
    assert.ok(Object.keys(written).length > 0);
    for (const [file, text] of Object.entries(written)) {
      assert.doesNotMatch(text, /helping[-_]hands|99-1000099|:8085\b/i, `${file} names the counterfeit`);
    }
    assert.deepEqual((await checkSite(paths)).problems, []);
  });
});
