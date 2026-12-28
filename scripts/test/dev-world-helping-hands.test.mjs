// The counterfeit site's recipe: a real issuer with its own key and log, no vouchers, a log seeded with
// other members' hours, and a page that may call its own issuer (so the demo can get a pasteable bundle).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { subjectCommitment } from "@ohl/ledger/attest";
import { verifyTreeHead } from "@ohl/ledger/sth";
import { certificateSalt } from "../../sites/helping-hands-hub/salt.js";
import { DEMO_IDENTITY } from "../../sites/hours-wallet/config.js";
import { RECIPES, startRecipe } from "../dev-world.mjs";
import { DEMO_CODES, WORLD } from "../world-config.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const SITE = path.join(REPO, "sites", "helping-hands-hub");
const NOW = new Date("2026-12-01T12:00:00Z");
const PERIOD = { start: "2026-11-01", end: "2026-11-30" };
const MARIA = "maria-alvarez-hh";
/** What the hub's own page sends for the sample notice: the only commitment her November is registered for. */
const COMMITMENT = await subjectCommitment(DEMO_IDENTITY.caseRef, await certificateSalt(MARIA, "2026-11"));

/**
 * Start the recipe with throwaway keys and a fixed clock.
 *
 * @returns {Promise<{ site: Awaited<ReturnType<typeof startRecipe>>, dir: string }>} The running site and its key folder.
 */
async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-hh-keys-"));
  const site = await startRecipe("helping-hands", { port: 0, keysDir: dir, now: () => NOW });
  return { site, dir };
}

/**
 * @param {string} origin - The site origin.
 * @param {string} from - The Origin header to send.
 * @param {Record<string, unknown>} [body] - Fields merged over Maria's request.
 * @returns {Promise<Response>} The response.
 */
function postIssue(origin, from, body = {}) {
  return fetch(`${origin}/helping-hands/issue`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: from },
    body: JSON.stringify({ roster_id: MARIA, code: DEMO_CODES[MARIA], period: PERIOD, subject_commitment: COMMITMENT, ...body }),
  });
}

test("the helping-hands recipe is the counterfeit origin at its world port, with one issuer and the page's own origin allowed", () => {
  assert.ok(Object.hasOwn(RECIPES, "helping-hands"));
  assert.equal(RECIPES["helping-hands"].dir, SITE);
  assert.deepEqual(RECIPES["helping-hands"].issuers, [{ file: "helping-hands.config.json", keysName: "helping-hands" }]);
  assert.equal(RECIPES["helping-hands"].seedLog, true);
  assert.equal(RECIPES["helping-hands"].allowSelfOrigin, true);
  assert.equal(WORLD["helping-hands"].port, 8085);
});

test("Maria has a fixed demo code at the counterfeit, so the demo is repeatable", () => {
  assert.equal(DEMO_CODES[MARIA], "9917");
});

test("the counterfeit publishes its own real key and a signed log head, and no vouchers", async () => {
  const { site, dir } = await start();
  try {
    const keys = await (await fetch(`${site.origin}/helping-hands/.well-known/attest-keys.json`)).json();
    assert.equal(keys.issuer_origin, site.origin);
    assert.equal(keys.issuer_network, "helping_hands_hub");
    assert.equal(keys.ein, "99-1000099");
    const head = await (await fetch(`${site.origin}/helping-hands/.well-known/attest-log.json`)).json();
    assert.equal(await verifyTreeHead(keys.publicJwk, head), true);
    const vouchers = await (await fetch(`${site.origin}/helping-hands/.well-known/attest-vouchers.json`)).json();
    assert.deepEqual(vouchers.vouchers ?? vouchers, []);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the log is seeded with other members' hours, so its November total is far above any capacity a state would vouch for", async () => {
  const { site, dir } = await start();
  try {
    const head = (await (await fetch(`${site.origin}/helping-hands/.well-known/attest-log.json`)).json()).head;
    assert.ok(head.size >= 6, `log size ${head.size}`);
    assert.ok(head.totals_by_period["2026-11"] > 900, `November total ${head.totals_by_period["2026-11"]}`);
    assert.ok(head.totals_by_period["2026-10"] > 900, `October total ${head.totals_by_period["2026-10"]}`);
    // Maria's own hours are not logged until she asks.
    const before = head.size;
    const reply = await postIssue(site.origin, site.origin);
    assert.equal(reply.status, 200);
    const after = (await (await fetch(`${site.origin}/helping-hands/.well-known/attest-log.json`)).json()).head;
    assert.equal(after.size, before + 1);
    assert.ok(after.totals_by_period["2026-11"] > head.totals_by_period["2026-11"]);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the page's own origin and the wallet may call /issue; any other browser origin may not", async () => {
  const { site, dir } = await start();
  try {
    for (const from of [site.origin, WORLD.wallet.origin]) {
      const reply = await postIssue(site.origin, from);
      assert.equal(reply.status, 200, from);
      assert.equal(reply.headers.get("access-control-allow-origin"), from);
    }
    const stranger = await postIssue(site.origin, "http://evil.invalid:9999");
    assert.equal(stranger.status, 403);
    assert.equal(stranger.headers.get("access-control-allow-origin"), null);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a wrong code is refused, and no other roster member's code is a fixed demo code", async () => {
  const { site, dir } = await start();
  try {
    assert.equal((await postIssue(site.origin, site.origin, { code: "0000" })).status, 403);
    assert.equal(Object.keys(DEMO_CODES).filter((id) => id.endsWith("-hh")).join(), MARIA);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the counterfeit's committed config holds no secret and the site folder hides it", async () => {
  const text = await readFile(path.join(REPO, "workers", "issuer", "instances", "helping-hands-hub", "helping-hands.config.json"), "utf8");
  assert.doesNotMatch(text, /privateJwk|"codes"|"d":/);
  const { site, dir } = await start();
  try {
    for (const hidden of ["/helping-hands.config.json", "/issuer/helping-hands.config.json", "/README.md", "/package.json", "/tests/", "/helping_hands_hub.hocon"]) {
      assert.equal((await fetch(`${site.origin}${hidden}`)).status, 404, hidden);
    }
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
});
