// Shared fixtures for the Juniper worker tests. Everything here is fictional; keys are generated
// at runtime and never leave the test process.

import { generateKeyPair } from "@ohl/ledger/crypto";
import { createJuniperHandler } from "../../src/handler.js";
import { InMemoryStorage } from "../../src/storage.js";

export const CALLER_ORIGIN = "https://assistant.example";
export const NOW = new Date("2026-11-19T12:00:00Z");
export const MARIA_CASE = "JNP-2026-0041873";
export const INCOME_CASE = "JNP-2026-0050001";
export const FRAIL_CASE = "JNP-2026-0050002";
export const FORM_HASH = "ab".repeat(32);
export const ATT_HASH_A = "cd".repeat(32);
export const ATT_HASH_B = "ef".repeat(32);

/** @type {Promise<{ publicJwk: any, privateJwk: any }> | undefined} */
let pairPromise;
/** @returns {Promise<{ publicJwk: any, privateJwk: any }>} One key pair shared by the test process. */
export function keyPair() {
  pairPromise ??= generateKeyPair();
  return pairPromise;
}

/**
 * A valid Juniper config.
 *
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {Promise<any>} The config.
 */
export async function juniperConfig(over = {}) {
  const { publicJwk, privateJwk } = await keyPair();
  return {
    origin: "https://juniper.example",
    allowedOrigins: [CALLER_ORIGIN],
    privateJwk,
    publicJwk,
    seeded: {
      [MARIA_CASE]: { income_monthly: 0, exemption_on_file: null },
      [INCOME_CASE]: { income_monthly: 620, exemption_on_file: null },
      [FRAIL_CASE]: { income_monthly: 0, exemption_on_file: "medically_frail" },
    },
    ...over,
  };
}

/**
 * A handler over fresh in-memory storage and a movable clock.
 *
 * @param {{ over?: Record<string, unknown>, storage?: any }} [opts] - Config overrides and storage.
 * @returns {Promise<{ handler: (req: Request, ctx?: { clientId?: string }) => Promise<Response>, storage: any, config: any, clock: { t: Date } }>} The pieces.
 */
export async function makeHandler({ over = {}, storage } = {}) {
  const clock = { t: NOW };
  const config = await juniperConfig(over);
  const store = storage ?? new InMemoryStorage({ now: () => clock.t.getTime() });
  const handler = createJuniperHandler({ storage: store, config, now: () => clock.t });
  return { handler, storage: store, config, clock };
}

/**
 * A POST /mcp request.
 *
 * @param {unknown} body - A value sent as JSON, or a string sent as is.
 * @param {{ origin?: string | null, path?: string }} [opts] - The Origin header (default the caller; null for none).
 * @returns {Request} The request.
 */
export function mcpRequest(body, { origin = CALLER_ORIGIN, path = "/mcp" } = {}) {
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (origin !== null) {
    headers.origin = origin;
  }
  return new Request(`https://juniper.example${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

/**
 * A JSON-RPC request object.
 *
 * @param {string} method - The method.
 * @param {unknown} [params] - The params.
 * @param {number | string | null} [id] - The id.
 * @returns {Record<string, unknown>} The request.
 */
export function rpc(method, params, id = 1) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

/**
 * Call a tool and return the parsed JSON-RPC response.
 *
 * @param {(req: Request, ctx?: any) => Promise<Response>} handler - The handler.
 * @param {string} name - The tool name.
 * @param {unknown} args - The tool arguments.
 * @param {number} [id] - The JSON-RPC id.
 * @returns {Promise<{ res: Response, body: any }>} The HTTP response and its parsed body.
 */
export async function callTool(handler, name, args, id = 7) {
  const res = await handler(mcpRequest(rpc("tools/call", { name, arguments: args }, id)));
  return { res, body: await res.json() };
}

/**
 * The JSON a tool returned in its single text content item.
 *
 * @param {any} body - A parsed JSON-RPC response.
 * @returns {any} The parsed payload.
 */
export function toolJson(body) {
  return JSON.parse(body.result.content[0].text);
}

/** Headers every response must carry, whatever its status. */
export const STANDARD_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, MCP-Protocol-Version",
  "access-control-max-age": "600",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/**
 * Assert a response carries the standard CORS and safety headers.
 *
 * @param {Response} res - The response.
 * @param {(a: unknown, b: unknown, m?: string) => void} equal - An equality assertion.
 * @returns {void}
 */
export function checkStandardHeaders(res, equal) {
  for (const [name, value] of Object.entries(STANDARD_HEADERS)) {
    equal(res.headers.get(name), value, `${name} on status ${res.status}`);
  }
  equal(res.headers.get("vary")?.includes("Origin"), true, `Vary: Origin on status ${res.status}`);
}
