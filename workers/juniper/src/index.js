// Cloudflare Worker entry for the simulated State of Juniper: a thin Worker that forwards every
// request to a single Durable Object, `JuniperState`, which holds the receipt counter and the
// per-client rate counters and runs the handler.
//
// Configuration (names only here; no value lives in this repository):
//   JUNIPER_CONFIG       a JSON string: origin, allowedOrigins, publicJwk and the seeded fictional records
//   JUNIPER_PRIVATE_JWK  a secret: the receipt-signing Ed25519 private key as a JWK JSON string
//
// This is the only file that reads `CF-Connecting-IP`. It never reads X-Forwarded-For, and it hands
// the handler a normalized client id; the handler itself trusts no address header.
//
// Written for Cloudflare Workers but imports nothing platform specific, so tests run it in Node.

import { createJuniperHandler, isPublicPath, keyPairMatches, standardHeaders } from "./handler.js";
import { DurableObjectStorageAdapter } from "./storage.js";

/**
 * The bindings the Worker and the Durable Object read.
 *
 * @typedef {object} Env
 * @property {string} [JUNIPER_CONFIG] - The config as JSON, without the private key.
 * @property {string} [JUNIPER_PRIVATE_JWK] - The private key as JSON (secret).
 * @property {{ idFromName: (name: string) => unknown, get: (id: unknown) => { fetch: (request: Request) => Promise<Response> } }} [JUNIPER_STATE] - The Durable Object namespace.
 */

/**
 * Parse text as a JSON object.
 *
 * @param {unknown} text - The binding's value.
 * @returns {Record<string, any> | null} The object, or null when the text is missing, not JSON or not an object.
 */
function parseObject(text) {
  if (typeof text !== "string") {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The allowed origins in a config binding, when it can be read.
 *
 * @param {unknown} configText - The `JUNIPER_CONFIG` binding.
 * @returns {string[]} The origins, or none.
 */
function allowedOriginsOf(configText) {
  const config = parseObject(configText);
  return Array.isArray(config?.allowedOrigins) ? config.allowedOrigins.filter((/** @type {unknown} */ o) => typeof o === "string") : [];
}

/**
 * A 500 `{error: "internal"}` with the handler's standard headers (CORS, no-store, nosniff), so a
 * browser sees the failure instead of an opaque CORS error. Nothing about the cause is in the body.
 *
 * @param {Request} request - The request being refused.
 * @param {string[]} [allowedOrigins] - Allowed origins, when the configuration could be read.
 * @returns {Response} The response.
 */
function internalError(request, allowedOrigins = []) {
  let isPublic = false;
  try {
    isPublic = isPublicPath(new URL(request.url).pathname);
  } catch {
    // An unparsable URL is treated as a non-public route.
  }
  const headers = standardHeaders({ origin: request.headers.get("origin"), isPublic }, allowedOrigins);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ error: "internal" }), { status: 500, headers });
}

/**
 * @param {string} text - A dotted-quad candidate.
 * @returns {number[] | null} The four octets, or null.
 */
function parseIpv4(text) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  const octets = m ? m.slice(1).map(Number) : [];
  return m && octets.every((o) => o <= 255) ? octets : null;
}

/**
 * @param {string} text - An IPv6 candidate without a zone id.
 * @returns {number[] | null} The eight 16-bit groups, or null.
 */
function parseIpv6(text) {
  let s = text.toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(":")) {
    return null;
  }
  if (s.includes(".")) {
    const cut = s.lastIndexOf(":") + 1;
    const v4 = parseIpv4(s.slice(cut));
    if (!v4) {
      return null;
    }
    s = `${s.slice(0, cut)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) {
    return null;
  }
  const split = (/** @type {string} */ part) => (part === "" ? [] : part.split(":"));
  const head = split(halves[0]);
  /** @type {string[]} */
  let groups = head;
  if (halves.length === 2) {
    const tail = split(halves[1]);
    const fill = 8 - head.length - tail.length;
    if (fill < 1) {
      return null;
    }
    groups = [...head, ...Array(fill).fill("0"), ...tail];
  }
  return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

/**
 * Turn a `CF-Connecting-IP` value into a client id. IPv4 stays as is; an IPv4-mapped IPv6 address
 * becomes its IPv4 address; any other IPv6 address becomes its /64 prefix (one household or
 * subscriber holds a whole /64, so rotating addresses inside it must not buy a fresh budget).
 *
 * @param {string | null | undefined} raw - The header value.
 * @returns {string} The client id, such as "203.0.113.7" or "2001:db8:0:1::", or "unknown" when it is not an address.
 */
export function normalizeClientIp(raw) {
  const text = typeof raw === "string" ? raw.trim().split("%")[0] : "";
  const v4 = parseIpv4(text);
  if (v4) {
    return v4.join(".");
  }
  const g = parseIpv6(text);
  if (!g) {
    return "unknown";
  }
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::`;
}

/**
 * The Durable Object that holds the receipt counter and the rate counters, and runs the handler.
 */
export class JuniperState {
  #state;
  #env;

  /** @type {((req: Request, ctx?: { clientId?: string }) => Promise<Response>) | null} */
  #handler = null;

  /**
   * @param {{ storage: import("./storage.js").DurableObjectStorageLike }} state - The Durable Object state.
   * @param {Env} env - The bindings.
   */
  constructor(state, env) {
    this.#state = state;
    this.#env = env;
  }

  /**
   * Build the handler on first use and keep it. Each step that can fail logs one fixed line naming
   * only the step; messages and values are never logged.
   *
   * @returns {Promise<((req: Request, ctx?: { clientId?: string }) => Promise<Response>) | null>} The handler, or null when the configuration is unusable.
   */
  async #handlerOnce() {
    if (this.#handler !== null) {
      return this.#handler;
    }
    const config = parseObject(this.#env.JUNIPER_CONFIG);
    if (config === null) {
      console.error("juniper: JUNIPER_CONFIG missing or not a JSON object");
      return null;
    }
    const privateJwk = parseObject(this.#env.JUNIPER_PRIVATE_JWK);
    if (privateJwk === null) {
      console.error("juniper: JUNIPER_PRIVATE_JWK missing or not JSON");
      return null;
    }
    try {
      const handler = createJuniperHandler({
        storage: new DurableObjectStorageAdapter(this.#state),
        config: /** @type {any} */ ({ ...config, privateJwk }),
        now: () => new Date(),
      });
      if (!(await keyPairMatches(/** @type {any} */ (privateJwk), /** @type {any} */ (config.publicJwk)))) {
        console.error("juniper: JUNIPER_PRIVATE_JWK does not match the published key");
        return null;
      }
      this.#handler = handler;
      return handler;
    } catch (error) {
      console.error(
        /** @type {any} */ (error)?.code === "key_mismatch" ? "juniper: JUNIPER_PRIVATE_JWK does not match the published key" : "juniper: JUNIPER_CONFIG failed validation",
      );
      return null;
    }
  }

  /**
   * @param {Request} request - The forwarded request.
   * @returns {Promise<Response>} The handler's response, or a 500 `{error: "internal"}` with CORS headers when the configuration is unusable.
   */
  async fetch(request) {
    const handler = await this.#handlerOnce();
    if (handler === null) {
      return internalError(request, allowedOriginsOf(this.#env.JUNIPER_CONFIG));
    }
    const ip = request.headers.get("cf-connecting-ip");
    if (ip === null) {
      console.error("juniper: CF-Connecting-IP missing");
    }
    return handler(request, { clientId: normalizeClientIp(ip) });
  }
}

/** The Worker: every request goes to the one Durable Object. */
const worker = {
  /**
   * @param {Request} request - The incoming request.
   * @param {Env} env - The bindings.
   * @returns {Promise<Response>} The response.
   */
  async fetch(request, env) {
    const namespace = env.JUNIPER_STATE;
    if (!namespace) {
      console.error("juniper: JUNIPER_STATE binding missing");
      return internalError(request, allowedOriginsOf(env.JUNIPER_CONFIG));
    }
    return namespace.get(namespace.idFromName("state")).fetch(request);
  },
};

export { worker };
export default worker;
