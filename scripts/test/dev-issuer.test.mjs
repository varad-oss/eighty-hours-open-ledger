import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describeStartup, devIssuer, makeDevCodes } from "../dev-issuer.mjs";
import { getDevKeys } from "../dev-keys.mjs";

const COMMITTED = {
  origin: "https://tri-river-food.pages.dev",
  network: "northgate_pantry",
  ein: "99-1000001",
  logId: "ohl-northgate",
  basePath: "/northgate",
  roster: {
    "maria-alvarez-ng": { activity_type: "community_service", hours_by_period: { "2026-10": 52 } },
    "jordan-lee-ng": { activity_type: "community_service", hours_by_period: { "2026-10": 30 } },
  },
  capacityByPeriod: { "2026-10": 400 },
  pointOfContact: { name: "Pat Example", phone: "555-0100" },
  allowedOrigins: ["https://hours-wallet.pages.dev"],
  vouchers: [],
  debug: false,
};

/**
 * Write a config into a temporary folder.
 *
 * @param {Record<string, unknown>} config - The JSON to write.
 * @returns {Promise<{ file: string, dir: string }>} Where it is.
 */
async function writeConfig(config) {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-issuer-"));
  const file = path.join(dir, "northgate.config.json");
  await writeFile(file, JSON.stringify(config));
  return { file, dir };
}

test("makeDevCodes gives every roster member a code and keeps the fixed ones", () => {
  const codes = makeDevCodes(["maria-alvarez-ng", "jordan-lee-ng", "sam-okafor-ng"], { "maria-alvarez-ng": "4821", "someone-else": "9999" });
  assert.deepEqual(Object.keys(codes).sort(), ["jordan-lee-ng", "maria-alvarez-ng", "sam-okafor-ng"]);
  assert.equal(codes["maria-alvarez-ng"], "4821");
  assert.match(codes["jordan-lee-ng"], /^\d{4}$/);
  assert.match(codes["sam-okafor-ng"], /^\d{4}$/);
});

test("devIssuer fills in what the committed file leaves out", async () => {
  const { file, dir } = await writeConfig(COMMITTED);
  try {
    const keysDir = path.join(dir, "keys");
    const { issuer, codes } = await devIssuer({
      file,
      keysName: "northgate",
      keysDir,
      origin: "http://127.0.0.1:8082",
      walletOrigin: "http://localhost:8080",
      fixedCodes: { "maria-alvarez-ng": "4821" },
    });
    const keys = await getDevKeys("northgate", { dir: keysDir });
    assert.equal(issuer.origin, "http://127.0.0.1:8082", "the deploy placeholder is replaced by the local origin");
    assert.deepEqual(issuer.allowedOrigins, ["http://localhost:8080"]);
    assert.equal(issuer.debug, true);
    assert.deepEqual(issuer.publicJwk, keys.publicJwk);
    assert.deepEqual(issuer.privateJwk, keys.privateJwk);
    assert.equal(issuer.codes["maria-alvarez-ng"], "4821");
    assert.deepEqual(codes, issuer.codes);
    assert.equal(issuer.basePath, "/northgate");
    assert.equal(issuer.ein, "99-1000001");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("devIssuer refuses a committed file that holds a secret", async () => {
  for (const extra of [{ privateJwk: { d: "x" } }, { codes: { a: "1" } }]) {
    const { file, dir } = await writeConfig({ ...COMMITTED, ...extra });
    try {
      await assert.rejects(
        () => devIssuer({ file, keysName: "x", keysDir: path.join(dir, "k"), origin: "http://127.0.0.1:1", walletOrigin: "http://localhost:8080" }),
        /secret|must not contain/i,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("describeStartup prints codes only when asked to", () => {
  const issuers = [{ basePath: "/northgate", codes: { "maria-alvarez-ng": "4821", "jordan-lee-ng": "6677" } }];
  const quiet = describeStartup({ origin: "http://127.0.0.1:8082", issuers, showCodes: false });
  assert.match(quiet, /http:\/\/127\.0\.0\.1:8082/);
  assert.match(quiet, /\/northgate/);
  assert.ok(!quiet.includes("4821") && !quiet.includes("6677"));
  assert.match(quiet, /DEV_SHOW_CODES=1/);
  const loud = describeStartup({ origin: "http://127.0.0.1:8082", issuers, showCodes: true });
  assert.ok(loud.includes("maria-alvarez-ng") && loud.includes("4821") && loud.includes("6677"));
});
