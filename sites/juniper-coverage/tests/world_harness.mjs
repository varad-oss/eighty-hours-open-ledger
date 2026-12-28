// The local world for the verify page's tests: the Tri-River site with its two pantry issuers, the
// clinic site with its issuer, and the Juniper site, each on a free port. The issuers are configured
// with the origins the committed trust anchors name (127.0.0.1:8081 to :8083), so the vouchers bind
// them, and `rewrite` maps those origins to the real ports. No fixed port is ever bound.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { memberSalt, subjectCommitment } from "@ohl/ledger/attest";
import { buildQrFragment } from "@ohl/ledger/qr";

import { devIssuer } from "../../../scripts/dev-issuer.mjs";
import { startSite } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES, WORLD } from "../../../scripts/world-config.mjs";
import { ISSUER_INSTANCES } from "../../../scripts/dev-world.mjs";
import { DEMO_IDENTITY } from "../../hours-wallet/config.js";
import { SITE_DIR } from "./site_harness.mjs";

/** The clock of the whole test world, so it never depends on today's date. */
export const FIXED_NOW = new Date("2026-12-03T12:00:00Z");
/** The fictional case reference on the sample notice. */
export const CASE_REF = DEMO_IDENTITY.caseRef;
const OCTOBER = { start: "2026-10-01", end: "2026-10-31" };
const NOVEMBER = { start: "2026-11-01", end: "2026-11-30" };

const TRI_RIVER_DIR = path.join(SITE_DIR, "..", "tri-river-food");
const RIVERBEND_DIR = path.join(SITE_DIR, "..", "riverbend-health");

/**
 * @typedef {object} TestWorld
 * @property {(url: string) => string} rewrite - Map a world origin (8081..8083) to the real port.
 * @property {Record<string, any>} privateKeys - Each issuer's private key by instance name, for tests that play a dishonest issuer.
 * @property {(url: string) => Promise<any>} fetchJson - A public JSON fetch that logs every URL asked for and rewrites origins.
 * @property {string[]} requests - Every URL `fetchJson` was asked for, as the page would have sent it (before the rewrite).
 * @property {(base: "/northgate" | "/riverside" | "/riverbend", rosterId: string, period?: { start: string, end: string }) => Promise<any>} issue - Get a real bundle from an issuer, as Hours Wallet asks for the sample case reference.
 * @property {(bundle: any) => Promise<string>} fragment - The QR fragment for a bundle this world issued (or a changed copy of one).
 * @property {(bundle: any) => string} saltOf - The salt that bundle was asked for with.
 * @property {any} juniper - The running Juniper site.
 * @property {() => Promise<void>} close - Stop everything.
 */

/**
 * Start the world.
 *
 * @returns {Promise<TestWorld>} The running world.
 */
export async function startWorld() {
  const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-verify-keys-"));
  /** @type {Array<() => Promise<void>>} */
  const closers = [async () => rm(keysDir, { recursive: true, force: true })];
  const now = () => FIXED_NOW;
  /** The issuers' private keys by instance name ("northgate"), so a test can play a dishonest issuer. */
  /** @type {Record<string, any>} */
  const privateKeys = {};
  /**
   * @param {string} dir - Instance folder.
   * @param {string} file - Config file.
   * @param {string} keysName - Dev key name.
   * @param {string} forcedOrigin - The origin the anchors name for it.
   * @returns {(origin: string) => Promise<any>} An issuer source for `startSite`.
   */
  const issuerSource = (dir, file, keysName, forcedOrigin) => async () => {
    const { issuer } = await devIssuer({ file: path.join(ISSUER_INSTANCES, dir, file), keysName, keysDir, origin: forcedOrigin, walletOrigin: WORLD.wallet.origin, fixedCodes: DEMO_CODES });
    privateKeys[file.replace(/\.config\.json$/, "")] = issuer.privateJwk;
    return issuer;
  };
  const triRiver = await startSite({
    dir: TRI_RIVER_DIR,
    port: 0,
    now,
    issuers: [
      issuerSource("tri-river-food", "northgate.config.json", "northgate", WORLD["tri-river"].origin),
      issuerSource("tri-river-food", "riverside.config.json", "riverside", WORLD["tri-river"].origin),
    ],
  });
  closers.push(() => triRiver.close());
  const riverbend = await startSite({ dir: RIVERBEND_DIR, port: 0, now, issuers: [issuerSource("riverbend-health", "riverbend.config.json", "riverbend", WORLD.riverbend.origin)] });
  closers.push(() => riverbend.close());
  const juniper = await startSite({ dir: SITE_DIR, port: 0, now, publicCors: true });
  closers.push(() => juniper.close());

  /** @type {Record<string, string>} */
  const map = { [WORLD.juniper.origin]: juniper.origin, [WORLD["tri-river"].origin]: triRiver.origin, [WORLD.riverbend.origin]: riverbend.origin };
  const rewrite = (/** @type {string} */ url) => {
    const parsed = new URL(url);
    return Object.hasOwn(map, parsed.origin) ? `${map[parsed.origin]}${parsed.pathname}${parsed.search}` : url;
  };
  /** @type {string[]} */
  const requests = [];
  const { fetchPublicJson } = await import("@ohl/ledger/anchors");
  const fetchJson = async (/** @type {string} */ url) => {
    requests.push(url);
    return fetchPublicJson(rewrite(url));
  };
  const originOfBase = { "/northgate": triRiver, "/riverside": triRiver, "/riverbend": riverbend };
  const CONFIGURED = { "/northgate": [WORLD["tri-river"].origin, "northgate_pantry"], "/riverside": [WORLD["tri-river"].origin, "riverside_kitchen"], "/riverbend": [WORLD.riverbend.origin, "riverbend_health"] };
  /** @type {Map<string, string>} */
  const salts = new Map();
  const saltOf = (/** @type {any} */ bundle) => /** @type {string} */ (salts.get(bundle.attestation.subject_commitment));
  return {
    rewrite,
    privateKeys,
    fetchJson,
    requests,
    juniper,
    async issue(base, rosterId, period = OCTOBER) {
      const site = originOfBase[base];
      const salt = await memberSalt(DEMO_IDENTITY.secret, CONFIGURED[base][0], CONFIGURED[base][1], period.start);
      const commitment = await subjectCommitment(CASE_REF, salt);
      salts.set(commitment, salt);
      const res = await fetch(`${site.origin}${base}/issue`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: WORLD.wallet.origin },
        body: JSON.stringify({ roster_id: rosterId, code: DEMO_CODES[/** @type {keyof typeof DEMO_CODES} */ (rosterId)], period, subject_commitment: commitment }),
      });
      if (res.status !== 200) {
        throw new Error(`issue ${base} ${rosterId}: HTTP ${res.status} ${await res.text()}`);
      }
      return (await res.json()).bundle;
    },
    fragment: (bundle) => buildQrFragment(bundle, saltOf(bundle)),
    saltOf,
    async close() {
      for (const close of closers.reverse()) {
        await close();
      }
    },
  };
}

export { NOVEMBER, OCTOBER };
