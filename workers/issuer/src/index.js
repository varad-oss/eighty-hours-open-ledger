// Cloudflare Worker entry for one issuer: a thin Worker that forwards every request to a single
// Durable Object, `IssuerLog`, which owns the issuer's log and runs the handler. One Durable Object
// per issuer gives the single writer the log needs.
//
// Configuration (names only here; no value lives in this repository):
//   ISSUER_CONFIG       a JSON string: the issuer config without the private key and the codes
//   ISSUER_PRIVATE_JWK  a secret: the issuer's Ed25519 private key as a JWK JSON string
//   ISSUER_CODES        a secret, required: JSON object of roster id to one-time code
//   ISSUER_LOCAL_DEBUG  never set when hosted. `/debug/last-request` is served only when this is exactly
//                       "local-only", the config says `debug: true` and the config's origin is this computer
//
// This is the only file that reads `CF-Connecting-IP`. It never reads X-Forwarded-For, and it hands
// the handler a normalized client id; the handler itself trusts no address header.
//
// Written for Cloudflare Workers but imports nothing platform specific, so tests run it in Node.

import { createIssuerHandler, keyPairMatches, routeInfo, standardHeaders } from "./handler.js";
import { DurableObjectStorageAdapter } from "./storage.js";

/**
 * The bindings the Worker and the Durable Object read.
 *
 * @typedef {object} Env
 * @property {string} [ISSUER_CONFIG] - The issuer config as JSON, without the private key and the codes.
 * @property {string} [ISSUER_PRIVATE_JWK] - The private key as JSON (secret).
 * @property {string} [ISSUER_CODES] - JSON of roster id to code (secret, required).
 * @property {string} [ISSUER_LOG_NAME] - Which stored log to serve (default "log"). A new name starts an empty one: a demo reset. Statements from the old log then stop verifying.
 * @property {string} [ISSUER_LOCAL_DEBUG] - "local-only" for a run on this computer. Never set when hosted.
 * @property {{ idFromName: (name: string) => unknown, get: (id: unknown) => { fetch: (request: Request) => Promise<Response> } }} [ISSUER_LOG] - The Durable Object namespace.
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
 * A 500 `{error: "internal"}` with the handler's standard headers (CORS, no-store, nosniff), so a
 * browser sees the failure instead of an opaque CORS error. Nothing about the cause is in the body.
 *
 * @param {Request} request - The request being refused.
 * @param {string[]} [allowedOrigins] - Allowed origins, when the configuration could be read.
 * @param {string} [basePath] - The configured base path, when known.
 * @returns {Response} The response.
 */
function internalError(request, allowedOrigins = [], basePath = "") {
  let isPublic = false;
  try {
    isPublic = routeInfo(new URL(request.url).pathname, basePath).isPublic;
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
 * subscriber holds a whole /64, so rotating addresses inside it must not buy fresh attempts).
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
 * Whether the debug route may be served. It holds ONE last request for everyone, so hosted it would show one visitor
 * another's request. All three must hold: the config asks, the local-only flag is set, and the origin is this computer.
 *
 * @param {Record<string, any>} config - The parsed ISSUER_CONFIG.
 * @param {Env} env - The bindings.
 * @returns {boolean} True only for a local run that opted in.
 */
function debugAllowed(config, env) {
  if (config.debug !== true || env.ISSUER_LOCAL_DEBUG !== "local-only") {
    return false;
  }
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(config.origin).hostname);
  } catch {
    return false;
  }
}

/**
 * The Durable Object that owns one issuer's log.
 */
export class IssuerLog {
  #state;
  #env;

  /** @type {((req: Request, ctx?: { clientId?: string }) => Promise<Response>) | null} */
  #handler = null;

  /** @type {string[]} Allowed origins once the configuration has been read, for error responses. */
  #allowedOrigins = [];

  #basePath = "";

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
    const config = parseObject(this.#env.ISSUER_CONFIG);
    if (config === null) {
      console.error("issuer: ISSUER_CONFIG missing or not a JSON object");
      return null;
    }
    this.#allowedOrigins = Array.isArray(config.allowedOrigins) ? config.allowedOrigins.filter((o) => typeof o === "string") : [];
    this.#basePath = typeof config.basePath === "string" ? config.basePath : "";
    const privateJwk = parseObject(this.#env.ISSUER_PRIVATE_JWK);
    if (privateJwk === null) {
      console.error("issuer: ISSUER_PRIVATE_JWK missing or not JSON");
      return null;
    }
    const codes = parseObject(this.#env.ISSUER_CODES);
    if (codes === null) {
      console.error("issuer: ISSUER_CODES missing or not JSON");
      return null;
    }
    try {
      const issuer = /** @type {any} */ ({ ...config, codes, privateJwk, debug: debugAllowed(config, this.#env) });
      const handler = createIssuerHandler({ storage: new DurableObjectStorageAdapter(this.#state), issuer, now: () => new Date() });
      if (!(await keyPairMatches(/** @type {any} */ (privateJwk), issuer.publicJwk))) {
        console.error("issuer: ISSUER_PRIVATE_JWK does not match the published key");
        return null;
      }
      this.#handler = handler;
      return handler;
    } catch {
      console.error("issuer: ISSUER_CONFIG failed validation");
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
      return internalError(request, this.#allowedOrigins, this.#basePath);
    }
    const ip = request.headers.get("cf-connecting-ip");
    if (ip === null) {
      console.error("issuer: CF-Connecting-IP missing");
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
    const namespace = env.ISSUER_LOG;
    if (!namespace) {
      console.error("issuer: ISSUER_LOG binding missing");
      return internalError(request);
    }
    return namespace.get(namespace.idFromName(env.ISSUER_LOG_NAME ?? "log")).fetch(request);
  },
};

export { worker };
export default worker;
