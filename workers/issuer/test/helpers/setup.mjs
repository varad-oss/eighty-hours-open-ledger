// Shared fixtures for the issuer tests: a fictional world (from the ledger's test helper), issuer
// configs for a pantry and a clinic, a handler over in-memory storage and small request helpers.
// Nothing here is real data.

import { buildWorld, NOW } from "../../../../packages/ledger/test/helpers/world.mjs";
import { createIssuerHandler } from "../../src/handler.js";
import { InMemoryStorage } from "../../src/storage.js";

export { NOW };
export const WALLET_ORIGIN = "https://wallet.example";
export const COMMIT_A = "ab".repeat(32);
export const COMMIT_B = "cd".repeat(32);
export const NOVEMBER = { start: "2026-11-01", end: "2026-11-30" };

/** The last handler built for each issuer origin, so a test can fetch that issuer's published log. */
export const published = new Map();

/** @type {Promise<any> | undefined} */
let worldPromise;
/** @returns {Promise<any>} The shared fictional world (keys are generated once per test process). */
export function world() {
  worldPromise ??= buildWorld();
  return worldPromise;
}

/**
 * An issuer config for one of the world's issuers.
 *
 * @param {"northgate" | "riverside" | "riverbend"} name - Which world issuer.
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {Promise<any>} The issuer config.
 */
export async function issuerConfig(name, over = {}) {
  const w = await world();
  const i = w.issuers[name];
  const clinic = name === "riverbend";
  return {
    origin: i.origin,
    network: "Tri-River Food Network (fictional)",
    ein: i.ein,
    privateJwk: i.privateJwk,
    publicJwk: i.publicJwk,
    logId: `ohl-${name}`,
    roster: clinic
      ? { "RB-0001": { activity_type: "exemption", exemption: { category: "medical_frailty", valid_until: "2027-03-31" } } }
      : {
          "NG-0001": { activity_type: "food_bank", hours_by_period: { "2026-11": 24, "2026-10": 16 } },
          "NG-0002": { activity_type: "food_bank", hours_by_period: { "2026-11": 8 } },
          "NG-0003": { activity_type: "food_bank", hours_by_period: { "2026-09": 5 } },
        },
    capacityByPeriod: { "2026-11": 100 },
    pointOfContact: { name: "Pat Example", phone: "555-0100" },
    vouchers: await w.vouchers(name, { capacity: 100, month: "2026-11" }),
    allowedOrigins: [WALLET_ORIGIN, "https://juniper.example"],
    codes: clinic ? { "RB-0001": "7351" } : { "NG-0001": "4821", "NG-0002": "9034", "NG-0003": "1177" },
    ...over,
  };
}

/**
 * A handler over fresh in-memory storage and a movable clock.
 *
 * @param {{ name?: "northgate" | "riverside" | "riverbend", over?: Record<string, unknown>, storage?: any }} [opts] - Options.
 * @returns {Promise<{ handler: (req: Request) => Promise<Response>, storage: any, issuer: any, clock: { t: Date }, world: any }>} The pieces.
 */
export async function makeHandler({ name = "northgate", over = {}, storage = new InMemoryStorage() } = {}) {
  const issuer = await issuerConfig(name, over);
  const clock = { t: NOW };
  const handler = createIssuerHandler({ storage, issuer, now: () => clock.t });
  published.set(issuer.origin, handler);
  return { handler, storage, issuer, clock, world: await world() };
}

/**
 * Build a POST /issue request.
 *
 * @param {unknown} body - A value to send as JSON, or a string to send as is.
 * @param {{ origin?: string | null, path?: string, base?: string }} [opts] - The Origin header (default the wallet; null for none) and path.
 * @returns {Request} The request.
 */
export function issueRequest(body, { origin = WALLET_ORIGIN, path = "/issue", base = "https://issuer.example" } = {}) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" };
  if (origin !== null) {
    headers.origin = origin;
  }
  return new Request(`${base}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

/**
 * A valid issue body, with optional overrides.
 *
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {Record<string, unknown>} The body.
 */
export function issueBody(over = {}) {
  return { roster_id: "NG-0001", code: "4821", period: { ...NOVEMBER }, subject_commitment: COMMIT_A, ...over };
}

/**
 * Issue and return the parsed result.
 *
 * @param {(req: Request, ctx?: { clientId?: string }) => Promise<Response>} handler - The handler.
 * @param {Record<string, unknown>} [over] - Body overrides.
 * @param {{ clientId?: string }} [ctx] - The per-request context (client id).
 * @returns {Promise<{ res: Response, json: any }>} The response and its JSON body.
 */
export async function issue(handler, over = {}, ctx = {}) {
  const res = await handler(issueRequest(issueBody(over)), ctx);
  return { res, json: await res.json() };
}

/**
 * GET a path and return the parsed result.
 *
 * @param {(req: Request) => Promise<Response>} handler - The handler.
 * @param {string} path - Path and query.
 * @param {{ origin?: string | null }} [opts] - Optional Origin header.
 * @returns {Promise<{ res: Response, json: any }>} The response and its JSON body.
 */
export async function getJson(handler, path, { origin = null } = {}) {
  /** @type {Record<string, string>} */
  const headers = origin === null ? {} : { origin };
  const res = await handler(new Request(`https://issuer.example${path}`, { headers }));
  return { res, json: await res.json() };
}
