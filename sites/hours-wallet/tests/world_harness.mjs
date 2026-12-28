// The local world for the wallet's tests: Juniper (static), the Tri-River site with its two pantry
// issuers, the clinic with its issuer, and Juniper's state worker, in this process. Every site is on a
// free port; the issuers carry the origins the committed trust anchors name (127.0.0.1:8081 to :8083),
// and `fetchImpl` maps those origins to the real ports. The state worker is answered in process.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generateKeyPair } from "@ohl/ledger/crypto";
import { createJuniperHandler } from "../../../workers/juniper/src/handler.js";
import { InMemoryStorage } from "../../../workers/juniper/src/storage.js";

import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { ISSUER_INSTANCES, startSite } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { DEMO_IDENTITY } from "../config.js";

/** The clock of the whole test world. */
export const FIXED_NOW = new Date("2026-12-03T12:00:00Z");
export const CASE_REF = "JNP-2026-0041873";
export const STATE_ENDPOINT = "http://127.0.0.1:8086/mcp";
export const STATE_ORIGIN = "http://127.0.0.1:8086";
export const WALLET_DIR = fileURLToPath(new URL("../", import.meta.url));

const SITES = path.join(WALLET_DIR, "..");

/**
 * @typedef {object} TestWorld
 * @property {typeof fetch} fetchImpl - A fetch that maps world origins to real ports, answers the state worker in process and logs every request.
 * @property {Array<{ url: string, method: string, body: string | null }>} requests - Every request, as the wallet sent it (before the rewrite).
 * @property {any} juniper - The running Juniper site.
 * @property {() => Promise<void>} close - Stop everything.
 */

/**
 * @param {{ seeded?: Record<string, any>, now?: () => Date }} [options] - The state worker's records.
 * @returns {Promise<TestWorld>} The running world.
 */
export async function startWorld({ seeded, now = () => FIXED_NOW } = {}) {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-wallet-keys-"));
  /** @type {Array<() => Promise<void>>} */
  const closers = [async () => rm(keysDir, { recursive: true, force: true })];
  const issuerSource = (/** @type {string} */ dir, /** @type {string} */ file, /** @type {string} */ keysName, /** @type {string} */ forced) => async () =>
    (await devIssuer({ file: path.join(ISSUER_INSTANCES, dir, file), keysName, keysDir, origin: forced, walletOrigin: WORLD.wallet.origin, fixedCodes: DEMO_CODES })).issuer;
  const triRiver = await startSite({
    dir: path.join(SITES, "tri-river-food"),
    port: 0,
    now,
    issuers: [
      issuerSource("tri-river-food", "northgate.config.json", "northgate", WORLD["tri-river"].origin),
      issuerSource("tri-river-food", "riverside.config.json", "riverside", WORLD["tri-river"].origin),
    ],
  });
  closers.push(() => triRiver.close());
  const riverbend = await startSite({ dir: path.join(SITES, "riverbend-health"), port: 0, now, issuers: [issuerSource("riverbend-health", "riverbend.config.json", "riverbend", WORLD.riverbend.origin)] });
  closers.push(() => riverbend.close());
  const juniper = await startSite({ dir: path.join(SITES, "juniper-coverage"), port: 0, now, publicCors: true });
  closers.push(() => juniper.close());

  const { publicJwk, privateJwk } = await generateKeyPair();
  const state = createJuniperHandler({
    storage: new InMemoryStorage(),
    now,
    config: {
      origin: STATE_ORIGIN,
      allowedOrigins: [WORLD.wallet.origin],
      privateJwk,
      publicJwk,
      seeded: seeded ?? { [CASE_REF]: { income_monthly: 0, exemption_on_file: null } },
    },
  });

  /** @type {Record<string, string>} */
  const map = { [WORLD.juniper.origin]: juniper.origin, [WORLD["tri-river"].origin]: triRiver.origin, [WORLD.riverbend.origin]: riverbend.origin };
  /** @type {TestWorld["requests"]} */
  const requests = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
    const parsed = new URL(url);
    if (parsed.origin === STATE_ORIGIN) {
      // A browser adds the Origin header itself; Node's fetch does not.
      return state(new Request(url, { method: init?.method, headers: { ...(/** @type {Record<string, string>} */ (init?.headers)), origin: WORLD.wallet.origin }, body: init?.body }));
    }
    const target = Object.hasOwn(map, parsed.origin) ? `${map[parsed.origin]}${parsed.pathname}${parsed.search}` : url;
    return fetch(target, init);
  };
  return {
    fetchImpl,
    requests,
    juniper,
    async close() {
      for (const close of closers.reverse()) {
        await close();
      }
    },
  };
}

/** The wallet's configuration for the local profile. */
export const LOCAL_CONFIG = Object.freeze({
  profile: "local",
  juniperOrigin: WORLD.juniper.origin,
  stateEndpoint: STATE_ENDPOINT,
  demo: DEMO_IDENTITY,
  allowedPeers: Object.freeze([WORLD.juniper.origin, WORLD["tri-river"].origin, WORLD.riverbend.origin, STATE_ORIGIN]),
});
