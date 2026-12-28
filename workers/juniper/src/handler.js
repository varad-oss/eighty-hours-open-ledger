// The Juniper state handler: a fictional State of Juniper's records desk, simulated end to end.
//
// `createJuniperHandler` returns `(request, ctx) => Promise<Response>`. It speaks MCP over HTTP
// ("streamable HTTP", single JSON responses, stateless: no session id) at `POST /mcp` and offers two
// tools to the skill runtime's MCP client:
//
//   state_records_lookup({case_ref})                      -> {case_ref, income_monthly, exemption_on_file, source: "simulated"}
//   submit_verification({form_hash, attestation_hashes})  -> {receipt: {...}, sig}   (a signed receipt)
//
// Submission is a receipt, not an upload (design section 14.6): the worker keeps no copy of what it
// is sent. The only thing it stores is a receipt counter. Every record it serves comes from a seeded
// table in its configuration and says so ("source": "simulated").
//
// Routes:
//   OPTIONS *                              204, answered before any routing or checks
//   POST    /mcp                           JSON-RPC 2.0: initialize, notifications/*, ping, tools/list, tools/call
//   GET     /.well-known/juniper-keys.json the receipt-signing public key
//   GET     /status                        {ok: true, simulated: true}
//
// Browser-safe and Workers-safe: only web-standard APIs (Request, Response, crypto) are used.

import { canonicalize } from "@ohl/ledger/canonical";
import { b64u, sha256Bytes, signDetached, verifyDetached } from "@ohl/ledger/crypto";

/**
 * @typedef {import("@ohl/ledger/crypto").Ed25519Jwk} Ed25519Jwk
 * @typedef {import("./storage.js").JuniperStorage} JuniperStorage
 */

/**
 * What the seeded table says about one case.
 *
 * @typedef {object} SeededRecord
 * @property {number | null} income_monthly - Monthly income on file, in dollars, or null for none.
 * @property {string | null} exemption_on_file - An exemption category on file, or null.
 */

/**
 * The handler's configuration. The private key must come from a secret, never from a file.
 *
 * @typedef {object} JuniperConfig
 * @property {string} origin - The worker's web origin.
 * @property {string[]} allowedOrigins - Browser origins allowed to call `POST /mcp` (exact match).
 * @property {Ed25519Jwk} privateJwk - Signs receipts.
 * @property {Ed25519Jwk} publicJwk - The matching public key, published at juniper-keys.json.
 * @property {Record<string, SeededRecord>} seeded - Fictional records by case reference.
 */

const PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 8192;
const RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 60;
const MAX_ATTESTATIONS = 20;
const CASE_REF = /^[A-Z]{3}-\d{4}-\d{7}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RECEIPT_ID_LENGTH = 22;
const MAX_CLIENT_ID_LENGTH = 64;

const ALLOW_METHODS = "GET, POST, OPTIONS";
const ALLOW_HEADERS = "Content-Type, Accept, MCP-Protocol-Version";
const MAX_AGE = "600";

const PUBLIC_PATHS = new Set(["/.well-known/juniper-keys.json", "/status"]);

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const RATE_LIMITED = -32029;

const TOOLS = [
  {
    name: "state_records_lookup",
    description:
      "SIMULATED. Look up a case in the fictional State of Juniper's records. Returns the monthly income and any exemption on file, or nulls when the case is unknown.",
    inputSchema: {
      type: "object",
      properties: { case_ref: { type: "string", pattern: "^[A-Z]{3}-\\d{4}-\\d{7}$", description: "The case reference, such as JNP-2026-0041873." } },
      required: ["case_ref"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_verification",
    description:
      "SIMULATED. Submit a verification package by hash and get a signed receipt back. Nothing but the hashes is sent and nothing is kept except a receipt counter.",
    inputSchema: {
      type: "object",
      properties: {
        form_hash: { type: "string", pattern: "^[0-9a-f]{64}$", description: "SHA-256 of the form, 64 lowercase hex characters." },
        attestation_hashes: {
          type: "array",
          maxItems: MAX_ATTESTATIONS,
          items: { type: "string", pattern: "^[0-9a-f]{64}$" },
          description: "SHA-256 of each attestation attached to the form.",
        },
      },
      required: ["form_hash", "attestation_hashes"],
      additionalProperties: false,
    },
  },
];

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A TypeError that says the two keys are not a pair, so callers can name that step.
 *
 * @returns {TypeError & { code: string }} The error.
 */
function keyMismatchError() {
  return Object.assign(new TypeError("createJuniperHandler: private key and public key do not match"), { code: "key_mismatch" });
}

/**
 * Check the configuration once, at construction, so a mistake fails loudly at start-up instead of
 * as a 500 on the first request.
 *
 * @param {unknown} storage - The storage.
 * @param {unknown} config - The configuration.
 * @param {unknown} now - The clock.
 * @returns {void} Throws TypeError naming the first problem.
 */
function checkConfig(storage, config, now) {
  if (!isRecord(storage) || typeof storage.incrReceipts !== "function" || typeof storage.incrRate !== "function") {
    throw new TypeError("createJuniperHandler: storage must implement the JuniperStorage interface");
  }
  if (typeof now !== "function") {
    throw new TypeError("createJuniperHandler: now must be a function returning a Date");
  }
  if (!isRecord(config)) {
    throw new TypeError("createJuniperHandler: config must be an object");
  }
  if (typeof config.origin !== "string" || config.origin === "") {
    throw new TypeError("createJuniperHandler: config.origin must be a non-empty string");
  }
  if (!Array.isArray(config.allowedOrigins) || !config.allowedOrigins.every((o) => typeof o === "string")) {
    throw new TypeError("createJuniperHandler: config.allowedOrigins must be an array of strings");
  }
  const { privateJwk, publicJwk } = config;
  if (!isRecord(privateJwk) || privateJwk.kty !== "OKP" || privateJwk.crv !== "Ed25519" || typeof privateJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw new TypeError("createJuniperHandler: config.privateJwk must be an Ed25519 private JWK");
  }
  if (!isRecord(publicJwk) || publicJwk.kty !== "OKP" || publicJwk.crv !== "Ed25519" || typeof publicJwk.x !== "string" || "d" in publicJwk) {
    throw new TypeError("createJuniperHandler: config.publicJwk must be an Ed25519 public JWK");
  }
  if (privateJwk.x !== publicJwk.x) {
    throw keyMismatchError();
  }
  if (!isRecord(config.seeded)) {
    throw new TypeError("createJuniperHandler: config.seeded must be an object");
  }
  for (const [ref, record] of Object.entries(config.seeded)) {
    const income = isRecord(record) ? record.income_monthly : undefined;
    if (!CASE_REF.test(ref)) {
      throw new TypeError("createJuniperHandler: config.seeded keys must be case references");
    }
    if (!(income === null || (typeof income === "number" && Number.isFinite(income) && income >= 0))) {
      throw new TypeError("createJuniperHandler: config.seeded income_monthly must be a non-negative number or null");
    }
    if (!(record.exemption_on_file === null || typeof record.exemption_on_file === "string")) {
      throw new TypeError("createJuniperHandler: config.seeded exemption_on_file must be a string or null");
    }
  }
}

/**
 * The real key check: sign a probe with the private key and verify it with the public key. The
 * private key is never returned or logged.
 *
 * @param {Ed25519Jwk} privateJwk - The signing key.
 * @param {Ed25519Jwk} publicJwk - The published key.
 * @returns {Promise<boolean>} True only when the two are a pair. Any failure is false.
 */
export async function keyPairMatches(privateJwk, publicJwk) {
  try {
    const probe = new TextEncoder().encode("juniper-key-self-test");
    return await verifyDetached(publicJwk, probe, await signDetached(privateJwk, probe));
  } catch {
    return false;
  }
}

/**
 * @param {string} pathname - A request path.
 * @returns {boolean} True for the public read-only routes, which answer any origin.
 */
export function isPublicPath(pathname) {
  return PUBLIC_PATHS.has(pathname);
}

/**
 * The headers every response carries: CORS, no-store and nosniff. `Access-Control-Allow-Origin` is
 * `*` on public routes and otherwise the caller's origin, only when it is on the allow list.
 *
 * @param {{ origin: string | null, isPublic: boolean }} reach - The request's Origin header and whether the route is public.
 * @param {string[]} allowedOrigins - Exact origins allowed to call the worker.
 * @returns {Headers} The headers.
 */
export function standardHeaders({ origin, isPublic }, allowedOrigins) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Methods": ALLOW_METHODS,
    "Access-Control-Allow-Headers": ALLOW_HEADERS,
    "Access-Control-Max-Age": MAX_AGE,
    Vary: "Origin",
  });
  if (isPublic) {
    headers.set("Access-Control-Allow-Origin", "*");
  } else if (origin !== null && allowedOrigins.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}

/**
 * Read the request body, giving up as soon as it passes the cap. Counts bytes actually read, not
 * the declared length and not characters. The body is never parsed here.
 *
 * @param {Request} req - The request.
 * @returns {Promise<string | null>} The body text, or null when it is larger than the cap. Throws TypeError for invalid UTF-8.
 */
async function readBodyText(req) {
  const declared = req.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    return null;
  }
  if (!req.body) {
    return "";
  }
  const reader = req.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/**
 * Whether an argument object has exactly the given keys (no more, no fewer).
 *
 * @param {Record<string, unknown>} args - The tool arguments.
 * @param {string[]} keys - The allowed keys, all required.
 * @returns {boolean} True when the key sets are equal.
 */
function hasExactKeys(args, keys) {
  const given = Object.keys(args);
  return given.length === keys.length && keys.every((k) => Object.hasOwn(args, k));
}

/**
 * Build the Juniper handler.
 *
 * @param {{ storage: JuniperStorage, config: JuniperConfig, now: () => Date }} options - Storage, configuration and clock. Throws TypeError when the configuration is malformed or the two keys are not a pair.
 * @returns {(req: Request, ctx?: { clientId?: string }) => Promise<Response>} The request handler. It never throws: an unexpected failure becomes a 500 with `{error: "internal"}`.
 */
export function createJuniperHandler({ storage, config, now }) {
  checkConfig(storage, config, now);
  const allowedOrigins = [...config.allowedOrigins];
  const { privateJwk, publicJwk } = config;
  const seeded = new Map(Object.entries(config.seeded).map(([ref, r]) => [ref, { income_monthly: r.income_monthly, exemption_on_file: r.exemption_on_file }]));
  const encoder = new TextEncoder();

  // Start the sign-then-verify self-test now. A key that only looks like the public one is
  // caught here and every request except a preflight is then refused with a 500.
  const keyCheck = keyPairMatches(privateJwk, publicJwk);

  /**
   * @typedef {object} Reach
   * @property {string | null} origin - The request's Origin header.
   * @property {boolean} isPublic - Whether the route is a public read-only one (`*`).
   */

  /**
   * A response with the standard headers.
   *
   * @param {number} status - The HTTP status.
   * @param {unknown} body - JSON body, or undefined for none (204, 202).
   * @param {Reach} reach - Who is asking and what class of route it is.
   * @param {Record<string, string>} [extra] - More headers.
   * @returns {Response} The response.
   */
  function respond(status, body, reach, extra = {}) {
    const headers = standardHeaders(reach, allowedOrigins);
    for (const [name, value] of Object.entries(extra)) {
      headers.set(name, value);
    }
    if (body === undefined) {
      return new Response(null, { status, headers });
    }
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(body), { status, headers });
  }

  /**
   * @param {Reach} reach - Who is asking.
   * @param {number | string | null} id - The request id to echo.
   * @param {unknown} result - The JSON-RPC result.
   * @returns {Response} A 200 JSON-RPC success.
   */
  function rpcResult(reach, id, result) {
    return respond(200, { jsonrpc: "2.0", id, result }, reach);
  }

  /**
   * @param {Reach} reach - Who is asking.
   * @param {number | string | null} id - The request id to echo (null when it could not be read).
   * @param {number} code - The JSON-RPC error code.
   * @param {string} message - A fixed message. Never a caller's value.
   * @param {number} [status] - The HTTP status.
   * @param {Record<string, string>} [extra] - More headers.
   * @returns {Response} A JSON-RPC error.
   */
  function rpcError(reach, id, code, message, status = 200, extra = {}) {
    return respond(status, { jsonrpc: "2.0", id, error: { code, message } }, reach, extra);
  }

  /**
   * A tool's result: one text content item holding JSON.
   *
   * @param {Reach} reach - Who is asking.
   * @param {number | string} id - The request id.
   * @param {unknown} payload - The value to serialize.
   * @returns {Response} The response.
   */
  function toolResult(reach, id, payload) {
    return rpcResult(reach, id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
  }

  /**
   * @param {Reach} reach - Who is asking.
   * @param {number | string} id - The request id.
   * @param {Record<string, any>} args - The tool arguments.
   * @returns {Response} The lookup result, or -32602.
   */
  function lookup(reach, id, args) {
    const caseRef = args.case_ref;
    if (!hasExactKeys(args, ["case_ref"]) || typeof caseRef !== "string" || !CASE_REF.test(caseRef)) {
      return rpcError(reach, id, INVALID_PARAMS, "invalid params: expected only case_ref, like JNP-2026-0041873");
    }
    const record = seeded.get(caseRef);
    return toolResult(reach, id, {
      case_ref: caseRef,
      income_monthly: record?.income_monthly ?? null,
      exemption_on_file: record?.exemption_on_file ?? null,
      source: "simulated",
    });
  }

  /**
   * Issue a signed receipt. The only write is the receipt counter.
   *
   * @param {Reach} reach - Who is asking.
   * @param {number | string} id - The request id.
   * @param {Record<string, any>} args - The tool arguments.
   * @returns {Promise<Response>} The signed receipt, or -32602.
   */
  async function submit(reach, id, args) {
    const formHash = args.form_hash;
    const hashes = args.attestation_hashes;
    if (
      !hasExactKeys(args, ["form_hash", "attestation_hashes"]) ||
      typeof formHash !== "string" ||
      !HEX64.test(formHash) ||
      !Array.isArray(hashes) ||
      hashes.length > MAX_ATTESTATIONS ||
      !hashes.every((h) => typeof h === "string" && HEX64.test(h))
    ) {
      return rpcError(reach, id, INVALID_PARAMS, "invalid params: expected only form_hash and attestation_hashes (at most 20), each a 64 character lowercase hex hash");
    }
    const digest = await sha256Bytes(`juniper-receipt|${formHash}`);
    const receipt = {
      v: "receipt.v1",
      receipt_id: b64u.encode(digest).slice(0, RECEIPT_ID_LENGTH),
      received_at: now().toISOString(),
      form_hash: formHash,
      attestation_count: hashes.length,
    };
    const sig = await signDetached(privateJwk, encoder.encode(canonicalize(receipt)));
    await storage.incrReceipts();
    return toolResult(reach, id, { receipt, sig });
  }

  /**
   * @param {Reach} reach - Who is asking.
   * @param {number | string} id - The request id.
   * @param {Record<string, any> | undefined} params - The `tools/call` params.
   * @returns {Promise<Response>} The tool's response.
   */
  async function callTool(reach, id, params) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== "string" || !isRecord(args)) {
      return rpcError(reach, id, INVALID_PARAMS, "invalid params: expected a tool name and an arguments object");
    }
    if (name === "state_records_lookup") {
      return lookup(reach, id, args);
    }
    if (name === "submit_verification") {
      return submit(reach, id, args);
    }
    return rpcError(reach, id, INVALID_PARAMS, "invalid params: unknown tool");
  }

  /**
   * Handle `POST /mcp` once the origin and the rate limit have passed.
   *
   * @param {Request} req - The request.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} The response.
   */
  async function handleMcp(req, reach) {
    /** @type {string | null} */
    let text;
    try {
      text = await readBodyText(req);
    } catch {
      return rpcError(reach, null, PARSE_ERROR, "parse error", 400);
    }
    if (text === null) {
      return respond(413, { error: "payload_too_large" }, reach);
    }
    /** @type {unknown} */
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return rpcError(reach, null, PARSE_ERROR, "parse error", 400);
    }
    if (Array.isArray(message)) {
      return rpcError(reach, null, INVALID_REQUEST, "batch requests are not supported", 400);
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" || !(message.params === undefined || isRecord(message.params))) {
      return rpcError(reach, null, INVALID_REQUEST, "invalid request", 400);
    }
    const hasId = Object.hasOwn(message, "id");
    const rawId = message.id;
    if (hasId && !(typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId)))) {
      return rpcError(reach, null, INVALID_REQUEST, "invalid request: id must be a string or a number", 400);
    }
    const { method, params } = message;
    if (!hasId) {
      return method.startsWith("notifications/") ? respond(202, undefined, reach) : rpcError(reach, null, INVALID_REQUEST, "invalid request: a request needs an id", 400);
    }
    const id = /** @type {number | string} */ (rawId);
    switch (method) {
      case "initialize":
        return rpcResult(reach, id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "juniper-state-worker", title: "State of Juniper records desk (simulated)", version: "0.0.0" },
        });
      case "ping":
        return rpcResult(reach, id, {});
      case "tools/list":
        return rpcResult(reach, id, { tools: TOOLS });
      case "tools/call":
        return callTool(reach, id, params);
      default:
        return rpcError(reach, id, METHOD_NOT_FOUND, "method not found");
    }
  }

  /**
   * @param {{ clientId?: string } | undefined} ctx - What the entry point knows about the caller.
   * @returns {string} The rate-limit key part: the entry point's client id, or "unknown".
   */
  function clientIdOf(ctx) {
    const id = ctx?.clientId;
    return typeof id === "string" && id !== "" && id.length <= MAX_CLIENT_ID_LENGTH ? id : "unknown";
  }

  return async function handle(req, ctx = {}) {
    /** @type {Reach} */
    let reach = { origin: null, isPublic: false };
    try {
      const url = new URL(req.url);
      const path = url.pathname;
      reach = { origin: req.headers.get("origin"), isPublic: isPublicPath(path) };
      if (req.method === "OPTIONS") {
        return respond(204, undefined, reach);
      }
      if (!(await keyCheck)) {
        console.error("juniper: key self-test failed");
        return respond(500, { error: "internal" }, reach);
      }
      switch (path) {
        case "/mcp": {
          if (req.method !== "POST") {
            return respond(405, { error: "method_not_allowed" }, reach, { Allow: "POST, OPTIONS" });
          }
          if (reach.origin === null || !allowedOrigins.includes(reach.origin)) {
            return respond(403, { error: "origin_not_allowed" }, reach);
          }
          if ((await storage.incrRate(`mcp|${clientIdOf(ctx)}`, RATE_WINDOW_SECONDS)) > RATE_LIMIT) {
            return rpcError(reach, null, RATE_LIMITED, "rate limited: at most 30 calls a minute", 429, { "Retry-After": String(RATE_WINDOW_SECONDS) });
          }
          return await handleMcp(req, reach);
        }
        case "/.well-known/juniper-keys.json":
          return req.method === "GET"
            ? respond(200, { v: "juniper-keys.v1", signer: "juniper-coverage", publicJwk }, reach)
            : respond(405, { error: "method_not_allowed" }, reach, { Allow: "GET, OPTIONS" });
        case "/status":
          return req.method === "GET" ? respond(200, { ok: true, simulated: true }, reach) : respond(405, { error: "method_not_allowed" }, reach, { Allow: "GET, OPTIONS" });
        default:
          return respond(404, { error: "not_found" }, reach);
      }
    } catch (error) {
      // Log only the error class: messages and stacks can carry secrets.
      console.error("juniper: internal error", error instanceof Error ? error.name : "unknown");
      return respond(500, { error: "internal" }, reach);
    }
  };
}
