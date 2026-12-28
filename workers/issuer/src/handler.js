// The issuer handler: the core of an attest-kit issuer Worker.
//
// `createIssuerHandler` returns `(request) => Promise<Response>`. It issues signed attestations to
// roster members who present their coordinator's code, keeps an append-only Merkle log of every
// attestation with a signed tree head, and serves the issuer's public keys, log head, vouchers and
// inclusion proofs. Code decides everything: the hours in an attestation come from the issuer's
// own roster, never from the request, and a repeat request returns the attestation already issued
// instead of issuing another (design section 14.2). The same member and month asked for with another
// commitment gets a replacement statement, so the hours are counted once; the published log says which
// leaf it replaces, and verifiers believe that log rather than the statement's own head. A member may
// have a commitment registered for a month (`registered_commitments`): then only that one is signed.
//
// Routes (after the optional `basePath` is removed):
//   OPTIONS *                           204, answered before any routing or checks
//   POST    /issue                      {roster_id, code, period, subject_commitment} -> {bundle}
//   GET     /.well-known/attest-keys.json   the issuer's identity and public key
//   GET     /.well-known/attest-log.json    the current signed tree head
//   GET     /.well-known/attest-entries.json   the published log: one public entry per leaf, signed
//   GET     /.well-known/attest-vouchers.json   the vouchers that bind the issuer
//   GET     /proof?index=&size=         an inclusion proof
//   POST    /.well-known/mcp            public MCP: statement_readiness({period}), no member data (readiness.js)
//   GET     /debug/last-request         only when `issuer.debug` is true
//
// Browser-safe and Workers-safe: only web-standard APIs (Request, Response, crypto) are used.

import { canonicalize } from "@ohl/ledger/canonical";
import { b64u, sha256Bytes } from "@ohl/ledger/crypto";
import { MerkleLog } from "@ohl/ledger/merkle";
import { signTreeHead } from "@ohl/ledger/sth";
import { attestationLeaf, issueAttestation } from "@ohl/ledger/attest";
import { ENTRIES_PATH, MAX_LOG_ENTRIES, signPublishedLog } from "@ohl/ledger/published-log";
import { signDetached, verifyDetached } from "@ohl/ledger/crypto";
import { answerMcp } from "./readiness.js";

/**
 * @typedef {import("@ohl/ledger/crypto").Ed25519Jwk} Ed25519Jwk
 * @typedef {import("@ohl/ledger/binding").SignedVoucher} SignedVoucher
 * @typedef {import("./storage.js").IssuerStorage} IssuerStorage
 */

/**
 * One fictional roster member. No real names are stored.
 *
 * @typedef {object} RosterEntry
 * @property {string} activity_type - What the member does, such as "food_bank".
 * @property {Record<string, number>} [hours_by_period] - Hours per `YYYY-MM` month.
 * @property {{ category: string, valid_until: string }} [exemption] - An exemption and the last day it is valid (`YYYY-MM-DD`).
 * @property {Record<string, string>} [registered_commitments] - Per `YYYY-MM`, the only subject commitment this member's statement for that month may carry (64 hex). Any other is refused, and an older statement for another one is replaced whatever the rebind limits say. A month without one follows the ordinary rules.
 * @property {string} [private_note] - A private note kept with the record, such as a clinic's own working note. Checked at load and then NEVER read again: it is not copied into an attestation, a log, a proof, a debug response, a well-known file or an error body.
 */

/**
 * The issuer's configuration. The private key must come from a secret, never from a file.
 *
 * @typedef {object} IssuerConfig
 * @property {string} origin - The issuer's web origin, written into every attestation.
 * @property {string} network - The network name, written into every attestation.
 * @property {string} ein - The issuer's EIN, `NN-NNNNNNN`.
 * @property {Ed25519Jwk} privateJwk - Signs attestations and tree heads.
 * @property {Ed25519Jwk} publicJwk - The matching public key, published at attest-keys.json.
 * @property {string} logId - The log's id, written into every tree head.
 * @property {Record<string, RosterEntry>} roster - Members by roster id.
 * @property {Record<string, number>} capacityByPeriod - Declared capacity per `YYYY-MM` month. Published in the tree head only: the issuer does NOT enforce it, so totals can exceed it (the verifier's capacity_issuer check is the guard).
 * @property {{ name: string, phone: string }} pointOfContact - Written into every attestation.
 * @property {SignedVoucher[]} vouchers - The vouchers served to wallets and put in every bundle.
 * @property {string[]} allowedOrigins - Browser origins allowed to call `/issue` and `/debug/*`.
 * @property {string} [basePath] - A path prefix such as "/northgate", so issuers can share one origin.
 * @property {boolean} [debug] - Serve `/debug/last-request`. Off by default. It is opt-in and gated only by the Origin allow-list, so never enable it on a production issuer.
 * @property {Record<string, string>} codes - The coordinator's code per roster id.
 * @property {number} [maxAttemptKeys] - Hard cap on stored failed-attempt counters (default 10,000).
 * @property {{ perClientPerHour: number, perHour: number, total: number }} [rebindLimits] - How often one member's statement for a month may be replaced (default REBIND_LIMITS).
 * @property {string[]} [allowedExemptionCategories] - When present, the only exemption categories the roster may use (a non-empty list of distinct names). A roster exemption outside it makes `createIssuerHandler` throw at construction. Absent means any non-blank category loads.
 */

/**
 * How often one member's statement for one month may be replaced by one for another commitment: by one
 * client in an hour, by all clients in an hour, and ever. An honest member replaces one after losing a phone
 * or clearing a browser, so a handful is plenty. The lifetime number bounds how many cases one volunteer's
 * hours can be shown for, one after another, and how far a member's code can grow the log.
 */
export const REBIND_LIMITS = Object.freeze({ perClientPerHour: 2, perHour: 3, total: 5 });
const REBIND_WINDOW_MS = 60 * 60_000;
const MAX_BODY_BYTES = 4096;
const ATTEMPT_WINDOW_MS = 10 * 60_000;
const MAX_FAILED_PER_CLIENT = 5; // per (roster id, client) in the window
const MAX_FAILED_PER_ROSTER = 50; // per roster id across all clients in the window
const MAX_PROBES_PER_CLIENT = 20; // unknown-member lookups per client in the window
const DEFAULT_MAX_ATTEMPT_KEYS = 10_000; // hard cap on stored counters
const MAX_CLIENT_ID_LENGTH = 64;
const NONCE_BYTES = 16;
const BODY_FIELDS = ["roster_id", "code", "period", "subject_commitment"];
const ROSTER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const COMMITMENT = /^[0-9a-f]{64}$/;
const MONTH_START = /^(\d{4})-(\d{2})-01$/;
const SIZE_PARAM = /^\d{1,10}$/;
const MAX_REFLECTED_FIELDS = 20;
const MAX_REFLECTED_LENGTH = 64;
const MAX_PRIVATE_NOTE_LENGTH = 2000;

const ALLOW_METHODS = "GET, POST, OPTIONS";
const ALLOW_HEADERS = "Content-Type, Accept, MCP-Protocol-Version";
const MAX_AGE = "600";
// A browser lets another origin's page read Retry-After only when told to.
const EXPOSE_HEADERS = "Retry-After";
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Where a request stands for CORS purposes.
 *
 * @typedef {object} Reach
 * @property {string | null} origin - The request's Origin header.
 * @property {boolean} isPublic - Whether the route is a public read-only one (`*`).
 */

/**
 * Split a request path into the route path (base path removed) and its CORS class.
 *
 * @param {string} pathname - The URL path.
 * @param {string} [basePath] - The configured base path, or "" for none.
 * @returns {{ path: string | null, isPublic: boolean }} `path` is null when the base path does not match.
 */
export function routeInfo(pathname, basePath = "") {
  const prefixed = basePath === "" || pathname === basePath || pathname.startsWith(`${basePath}/`);
  const path = prefixed ? pathname.slice(basePath.length) || "/" : null;
  return { path, isPublic: path !== null && (path.startsWith("/.well-known/") || path === "/proof") };
}

/**
 * The headers every response carries: no-store, nosniff and the CORS lists. Public read-only
 * routes answer `*`; every other route echoes the Origin only when it is allow-listed, with
 * `Vary: Origin`. Credentials are never allowed.
 *
 * @param {Reach} reach - Who is asking and what class of route it is.
 * @param {Iterable<string>} allowedOrigins - Browser origins allowed on state-changing routes.
 * @returns {Headers} The headers.
 */
export function standardHeaders(reach, allowedOrigins) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Methods": ALLOW_METHODS,
    "Access-Control-Allow-Headers": ALLOW_HEADERS,
    "Access-Control-Max-Age": MAX_AGE,
  });
  if (reach.isPublic) {
    headers.set("Access-Control-Allow-Origin", "*");
  } else {
    headers.set("Vary", "Origin");
    if (reach.origin !== null && new Set(allowedOrigins).has(reach.origin)) {
      headers.set("Access-Control-Allow-Origin", reach.origin);
    }
  }
  return headers;
}

/**
 * Check that the public key belongs to the private key by signing and verifying a probe.
 *
 * @param {Ed25519Jwk} privateJwk - The signing key.
 * @param {Ed25519Jwk} publicJwk - The published key.
 * @returns {Promise<boolean>} True when a signature made with the private key verifies with the public key.
 */
export async function keyPairMatches(privateJwk, publicJwk) {
  try {
    const probe = new TextEncoder().encode("issuer-key-self-test");
    return await verifyDetached(publicJwk, probe, await signDetached(privateJwk, probe));
  } catch {
    return false;
  }
}

/**
 * Test whether a value is a real `YYYY-MM-DD` calendar date.
 *
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for a real date.
 */
function isDateOnly(value) {
  const m = typeof value === "string" ? DATE_ONLY.exec(value) : null;
  if (!m) {
    return false;
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/**
 * Check one roster entry's shape. No real names are stored, so unknown keys are refused.
 *
 * @param {string} id - The roster id.
 * @param {unknown} entry - The entry.
 * @param {ReadonlySet<string> | null} allowedCategories - The allowed exemption categories, or null for any.
 * @returns {void} Throws TypeError naming the first problem. Messages never repeat a note or other roster values.
 */
function checkRosterEntry(id, entry, allowedCategories) {
  const bad = (/** @type {string} */ what) => new TypeError(`createIssuerHandler: issuer.roster[${JSON.stringify(id)}] ${what}`);
  if (!ROSTER_ID.test(id)) {
    throw new TypeError("createIssuerHandler: roster ids must match [A-Za-z0-9._-]{1,64}");
  }
  if (!isRecord(entry)) {
    throw bad("must be an object");
  }
  for (const key of Object.keys(entry)) {
    if (!["activity_type", "hours_by_period", "exemption", "private_note", "registered_commitments"].includes(key)) {
      throw bad(`has an unknown field ${JSON.stringify(key)}`);
    }
  }
  if (typeof entry.activity_type !== "string" || entry.activity_type.trim() === "") {
    throw bad("needs an activity_type");
  }
  if (entry.hours_by_period !== undefined) {
    const table = entry.hours_by_period;
    if (!isRecord(table) || !Object.entries(table).every(([k, v]) => MONTH_KEY.test(k) && typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 744)) {
      throw bad("hours_by_period must map YYYY-MM to whole hours from 0 to 744");
    }
  }
  if (entry.registered_commitments !== undefined) {
    const table = entry.registered_commitments;
    if (!isRecord(table) || !Object.entries(table).every(([k, v]) => MONTH_KEY.test(k) && typeof v === "string" && COMMITMENT.test(v))) {
      throw bad("registered_commitments must map YYYY-MM to 64 lowercase hex characters");
    }
  }
  if (entry.private_note !== undefined && (typeof entry.private_note !== "string" || entry.private_note.length > MAX_PRIVATE_NOTE_LENGTH)) {
    throw bad(`private_note must be a string of at most ${MAX_PRIVATE_NOTE_LENGTH} characters`);
  }
  if (entry.exemption !== undefined) {
    const ex = entry.exemption;
    if (!isRecord(ex) || typeof ex.category !== "string" || ex.category.trim() === "" || !isDateOnly(ex.valid_until)) {
      throw bad("exemption needs a category and a valid_until date (YYYY-MM-DD)");
    }
    if (allowedCategories !== null && !allowedCategories.has(ex.category)) {
      throw bad("has an exemption category that is not in allowedExemptionCategories");
    }
  }
}

/**
 * Check the issuer configuration once, at construction, so a mistake fails loudly at start-up
 * instead of as a 500 on the first request.
 *
 * @param {unknown} storage - The storage.
 * @param {unknown} issuer - The configuration.
 * @param {unknown} now - The clock.
 * @returns {void} Throws TypeError naming the first problem.
 */
function checkConfig(storage, issuer, now) {
  if (!isRecord(storage) || typeof storage.atomically !== "function") {
    throw new TypeError("createIssuerHandler: storage must implement the IssuerStorage interface");
  }
  if (typeof now !== "function") {
    throw new TypeError("createIssuerHandler: now must be a function returning a Date");
  }
  if (!isRecord(issuer)) {
    throw new TypeError("createIssuerHandler: issuer must be an object");
  }
  for (const key of ["origin", "network", "ein", "logId"]) {
    if (typeof issuer[key] !== "string" || issuer[key] === "") {
      throw new TypeError(`createIssuerHandler: issuer.${key} must be a non-empty string`);
    }
  }
  if (!isRecord(issuer.privateJwk) || typeof issuer.privateJwk.d !== "string") {
    throw new TypeError("createIssuerHandler: issuer.privateJwk must be an Ed25519 private JWK");
  }
  for (const key of ["publicJwk", "roster", "capacityByPeriod", "pointOfContact", "codes"]) {
    if (!isRecord(issuer[key])) {
      throw new TypeError(`createIssuerHandler: issuer.${key} must be an object`);
    }
  }
  if (!Array.isArray(issuer.vouchers)) {
    throw new TypeError("createIssuerHandler: issuer.vouchers must be an array");
  }
  if (!Array.isArray(issuer.allowedOrigins) || !issuer.allowedOrigins.every((o) => typeof o === "string")) {
    throw new TypeError("createIssuerHandler: issuer.allowedOrigins must be an array of strings");
  }
  /** @type {Set<string> | null} */
  let allowedCategories = null;
  if (issuer.allowedExemptionCategories !== undefined) {
    const list = issuer.allowedExemptionCategories;
    if (!Array.isArray(list) || list.length === 0 || !list.every((c) => typeof c === "string" && c.trim() !== "") || new Set(list).size !== list.length) {
      throw new TypeError("createIssuerHandler: issuer.allowedExemptionCategories must be a non-empty array of distinct, non-blank strings");
    }
    allowedCategories = new Set(list);
  }
  for (const [id, entry] of Object.entries(issuer.roster)) {
    checkRosterEntry(id, entry, allowedCategories);
  }
  for (const [id, code] of Object.entries(issuer.codes)) {
    if (!ROSTER_ID.test(id) || typeof code !== "string" || code.length < 1 || code.length > 64) {
      throw new TypeError("createIssuerHandler: issuer.codes must map roster ids to codes of 1 to 64 characters");
    }
  }
  if (!Object.entries(issuer.capacityByPeriod).every(([k, v]) => MONTH_KEY.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0)) {
    throw new TypeError("createIssuerHandler: issuer.capacityByPeriod must map YYYY-MM to non-negative numbers");
  }
  if (typeof issuer.pointOfContact.name !== "string" || typeof issuer.pointOfContact.phone !== "string") {
    throw new TypeError("createIssuerHandler: issuer.pointOfContact needs a name and a phone");
  }
  if (issuer.maxAttemptKeys !== undefined && !(Number.isInteger(issuer.maxAttemptKeys) && issuer.maxAttemptKeys > 0)) {
    throw new TypeError("createIssuerHandler: issuer.maxAttemptKeys must be a positive integer");
  }
  const limits = issuer.rebindLimits;
  if (limits !== undefined && !(isRecord(limits) && ["perClientPerHour", "perHour", "total"].every((k) => Number.isInteger(limits[k]) && /** @type {number} */ (limits[k]) > 0))) {
    throw new TypeError("createIssuerHandler: issuer.rebindLimits needs positive integers perClientPerHour, perHour and total");
  }
  // Cheap structural check here; the sign-and-verify self-test (async) runs before the first request.
  if (typeof issuer.publicJwk.x !== "string" || issuer.publicJwk.x !== issuer.privateJwk.x || issuer.publicJwk.crv !== issuer.privateJwk.crv || issuer.publicJwk.kty !== issuer.privateJwk.kty) {
    throw new TypeError("createIssuerHandler: issuer.publicJwk does not match issuer.privateJwk");
  }
  if (issuer.basePath !== undefined && !(typeof issuer.basePath === "string" && /^\/[^?#]*[^/?#]$/.test(issuer.basePath))) {
    throw new TypeError('createIssuerHandler: issuer.basePath must start with "/" and not end with "/"');
  }
}

/**
 * Compare two strings without leaking where they differ: both are hashed to 32 bytes first, then
 * every byte is compared.
 *
 * @param {string} given - What the caller sent.
 * @param {string | undefined} expected - What the issuer holds (undefined when none is set).
 * @returns {Promise<boolean>} True when equal and an expected code exists.
 */
async function codesMatch(given, expected) {
  const a = await sha256Bytes(given);
  const b = await sha256Bytes(expected ?? "");
  let diff = expected === undefined ? 1 : 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Read the request body, giving up as soon as it passes the cap. The body is never parsed here.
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
 * The month key of a period that is exactly one UTC calendar month, first day to last day.
 *
 * @param {unknown} period - The candidate `{start, end}`.
 * @returns {string | null} `YYYY-MM`, or null when it is not exactly one calendar month.
 */
function calendarMonth(period) {
  if (!isRecord(period) || Object.keys(period).sort().join() !== "end,start") {
    return null;
  }
  const { start, end } = period;
  const m = typeof start === "string" ? MONTH_START.exec(start) : null;
  if (!m || typeof end !== "string") {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 2000 || month < 1 || month > 12) {
    return null;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return end === `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}` ? `${m[1]}-${m[2]}` : null;
}

/**
 * Check the `/issue` body field by field.
 *
 * @param {unknown} body - The parsed JSON.
 * @returns {{ ok: true, value: { roster_id: string, code: string, period: { start: string, end: string }, subject_commitment: string, monthKey: string } } | { ok: false, fields: string[] }} The cleaned fields, or the names of the bad ones.
 */
function validateIssueBody(body) {
  if (!isRecord(body)) {
    return { ok: false, fields: ["body"] };
  }
  /** @type {string[]} */
  const fields = [];
  const roster_id = body.roster_id;
  const code = body.code;
  const monthKey = calendarMonth(body.period);
  if (typeof roster_id !== "string" || !ROSTER_ID.test(roster_id)) {
    fields.push("roster_id");
  }
  if (typeof code !== "string" || code.length < 1 || code.length > 64) {
    fields.push("code");
  }
  if (monthKey === null) {
    fields.push("period");
  }
  if (typeof body.subject_commitment !== "string" || !COMMITMENT.test(body.subject_commitment)) {
    fields.push("subject_commitment");
  }
  for (const key of Object.keys(body)) {
    if (!BODY_FIELDS.includes(key) && fields.length < MAX_REFLECTED_FIELDS) {
      fields.push(key.slice(0, MAX_REFLECTED_LENGTH));
    }
  }
  if (fields.length > 0 || monthKey === null) {
    return { ok: false, fields };
  }
  return {
    ok: true,
    value: {
      roster_id: /** @type {string} */ (roster_id),
      code: /** @type {string} */ (code),
      period: { start: body.period.start, end: body.period.end },
      subject_commitment: body.subject_commitment,
      monthKey,
    },
  };
}

/**
 * What the roster says about a member for a month.
 *
 * @param {RosterEntry} member - The roster entry.
 * @param {string} monthKey - `YYYY-MM`.
 * @param {string} periodStart - The month's first day.
 * @returns {{ kind: "hours", hours: number } | { kind: "exemption", category: string, valid_until: string } | null} The record, or null when there is none.
 */
function recordFor(member, monthKey, periodStart) {
  const table = member.hours_by_period;
  const hours = isRecord(table) && Object.hasOwn(table, monthKey) ? table[monthKey] : undefined;
  if (typeof hours === "number" && Number.isInteger(hours) && hours >= 0) {
    return { kind: "hours", hours };
  }
  const exemption = member.exemption;
  if (isRecord(exemption) && typeof exemption.category === "string" && typeof exemption.valid_until === "string" && exemption.valid_until >= periodStart) {
    return { kind: "exemption", category: exemption.category, valid_until: exemption.valid_until };
  }
  return null;
}

/**
 * @param {number} ms - A wait in milliseconds.
 * @returns {Record<string, string>} The headers that say when to try again.
 */
function retryAfter(ms) {
  return { "Retry-After": String(Math.max(1, Math.ceil(ms / 1000))), "Access-Control-Expose-Headers": EXPOSE_HEADERS };
}

/**
 * @param {RosterEntry} member - The roster entry.
 * @param {string} monthKey - `YYYY-MM`.
 * @returns {string | null} The only commitment that month may be signed for, or null when none is registered.
 */
function registeredFor(member, monthKey) {
  const table = member.registered_commitments;
  return isRecord(table) && Object.hasOwn(table, monthKey) ? /** @type {string} */ (table[monthKey]) : null;
}

/**
 * The caller's client id, made safe to use inside a storage key. The handler never reads client
 * addresses from headers itself: the Worker entry passes the id in.
 *
 * @param {{ clientId?: unknown } | undefined} ctx - The per-request context.
 * @returns {string} The id: only `A-Za-z0-9:._-`, at most 64 characters, "unknown" when absent.
 */
function clientIdOf(ctx) {
  const raw = typeof ctx?.clientId === "string" ? ctx.clientId : "unknown";
  return raw.replace(/[^A-Za-z0-9:._-]/g, "_").slice(0, MAX_CLIENT_ID_LENGTH) || "unknown";
}

/**
 * Build the issuer handler.
 *
 * @param {{ storage: IssuerStorage, issuer: IssuerConfig, now: () => Date }} options - Storage, configuration and clock. Throws TypeError when the configuration is malformed.
 * @returns {(req: Request, ctx?: { clientId?: string }) => Promise<Response>} The request handler; `ctx.clientId` (default "unknown") keys the rate limits. It never throws: an unexpected failure becomes a 500 with `{error: "internal"}`.
 */
export function createIssuerHandler({ storage, issuer, now }) {
  checkConfig(storage, issuer, now);
  const basePath = issuer.basePath ?? "";
  const allowedOrigins = new Set(issuer.allowedOrigins);
  /** @type {Record<string, any> | null} */
  let lastRequest = null;

  /**
   * Build a response with the CORS headers every response carries.
   *
   * @param {number} status - The HTTP status.
   * @param {unknown} body - JSON body, or undefined for none (204).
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
   * The current signed tree head over a log.
   *
   * @param {MerkleLog} log - The log.
   * @param {Record<string, number>} totals - Hours per month.
   * @returns {Promise<import("@ohl/ledger/sth").SignedTreeHead>} The signed head, stamped with the current time.
   */
  async function signedHead(log, totals) {
    return signTreeHead(issuer.privateJwk, {
      log_id: issuer.logId,
      size: log.size,
      root: await log.root(),
      ts: now().toISOString(),
      totals_by_period: { ...totals },
      capacity_by_period: { ...issuer.capacityByPeriod },
    });
  }

  /**
   * A bundle for the leaf at `index`, with a proof against the current head.
   *
   * @param {MerkleLog} log - The log.
   * @param {Record<string, number>} totals - Hours per month.
   * @param {number} index - The attestation's leaf index.
   * @param {{ attestation: unknown, sig: string }} signed - The stored attestation.
   * @returns {Promise<Record<string, any>>} The bundle.
   */
  async function bundleFor(log, totals, index, signed) {
    const sth = await signedHead(log, totals);
    return {
      attestation: signed.attestation,
      sig: signed.sig,
      log: { log_id: issuer.logId, leaf_index: index, size: log.size, proof: await log.inclusionProof(index, log.size), sth },
      vouchers: issuer.vouchers,
    };
  }

  const maxKeys = issuer.maxAttemptKeys ?? DEFAULT_MAX_ATTEMPT_KEYS;
  const rebindLimits = issuer.rebindLimits ?? REBIND_LIMITS;

  /**
   * The failure times of one counter that are still inside the window.
   *
   * @param {string} key - The counter key.
   * @param {number} nowMs - The current time.
   * @returns {Promise<number[]>} The recent times.
   */
  async function recentAttempts(key, nowMs) {
    return (await storage.getAttempts(key)).filter((t) => nowMs - t < ATTEMPT_WINDOW_MS);
  }

  /**
   * Count one lookup of an unknown roster id against the client's probe budget.
   *
   * @param {string} client - The caller's client id.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} 404 unknown_member, or 429 when the client has probed too often.
   */
  async function probeInSection(client, reach) {
    const nowMs = now().getTime();
    const key = `probe:${client}`;
    const recent = await recentAttempts(key, nowMs);
    if (recent.length >= MAX_PROBES_PER_CLIENT) {
      return respond(429, { error: "too_many_attempts" }, reach, retryAfter(recent[recent.length - MAX_PROBES_PER_CLIENT] + ATTEMPT_WINDOW_MS - nowMs));
    }
    await storage.putAttempts(key, [...recent, nowMs]);
    await storage.pruneAttempts({ now: nowMs, windowMs: ATTEMPT_WINDOW_MS, maxKeys });
    return respond(404, { error: "unknown_member" }, reach);
  }

  /**
   * Issue an attestation, repeat the one already issued, or replace it for a new commitment. Runs inside
   * `storage.atomically`.
   *
   * @param {{ roster_id: string, code: string, period: { start: string, end: string }, subject_commitment: string, monthKey: string }} req - The validated request.
   * @param {string} client - The caller's client id.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} The response.
   */
  async function issueInSection(req, client, reach) {
    const member = /** @type {RosterEntry} */ (issuer.roster[req.roster_id]);
    const nowMs = now().getTime();

    // Failed codes are counted per (roster id, client) and per roster id across all clients. A locked
    // client is refused before its code is compared, so the right code does not unlock it. Counters
    // are never cleared on success. The per-roster ceiling bounds the lockout a hostile client can
    // cause (trade-off: 50 failures from many clients still lock the roster id for everyone until
    // the window slides).
    const clientKey = `${req.roster_id}|${client}`;
    // Storage never evicts a live `roster:` counter for the cap (see IssuerStorage.pruneAttempts), so a
    // flood of junk client ids cannot reset the ceiling; `probe:` counters are evicted first.
    const rosterKey = `roster:${req.roster_id}`;
    const clientRecent = await recentAttempts(clientKey, nowMs);
    const rosterRecent = await recentAttempts(rosterKey, nowMs);
    // The registered commitment does not meet the ceiling: strangers' wrong codes cannot lock that member out.
    const registered = registeredFor(member, req.monthKey);
    const ceiling = registered !== null && req.subject_commitment === registered ? Infinity : MAX_FAILED_PER_ROSTER;
    if (clientRecent.length >= MAX_FAILED_PER_CLIENT || rosterRecent.length >= ceiling) {
      // Open again once both counters are back under their limits (a locked client adds no failures).
      const until = [
        [clientRecent, MAX_FAILED_PER_CLIENT],
        [rosterRecent, ceiling],
      ].map(([times, limit]) => (/** @type {number[]} */ (times).length >= /** @type {number} */ (limit) ? /** @type {number[]} */ (times)[/** @type {number[]} */ (times).length - /** @type {number} */ (limit)] + ATTEMPT_WINDOW_MS : 0));
      return respond(429, { error: "too_many_attempts" }, reach, retryAfter(Math.max(...until) - nowMs));
    }
    const expected = Object.hasOwn(issuer.codes, req.roster_id) ? issuer.codes[req.roster_id] : undefined;
    if (!(await codesMatch(req.code, expected))) {
      await storage.putAttempts(clientKey, [...clientRecent, nowMs]);
      await storage.putAttempts(rosterKey, [...rosterRecent, nowMs].slice(-MAX_FAILED_PER_ROSTER));
      await storage.pruneAttempts({ now: nowMs, windowMs: ATTEMPT_WINDOW_MS, maxKeys });
      return respond(403, { error: "bad_code" }, reach);
    }

    const record = recordFor(member, req.monthKey, req.period.start);
    if (record === null) {
      return respond(404, { error: "no_record_for_period" }, reach);
    }

    // A registered month is signed for one commitment only. Nothing is logged or replaced for any other.
    if (registered !== null && req.subject_commitment !== registered) {
      return respond(409, { error: "commitment_not_registered" }, reach);
    }

    const leaves = await storage.getLeafHashes();
    const log = new MerkleLog(leaves);
    const totals = await storage.getTotals();
    const key = `${req.roster_id}|${req.period.start}|${issuer.origin}${basePath}`;
    const existing = await storage.getIssued(key);
    if (existing !== null && existing.subject_commitment === req.subject_commitment) {
      return respond(200, { bundle: await bundleFor(log, totals, existing.leaf_index, { attestation: existing.attestation, sig: existing.sig }) }, reach);
    }

    // Verifiers refuse a longer log whole, so one more entry would make every earlier statement fail.
    if (leaves.length >= MAX_LOG_ENTRIES) {
      return respond(503, { error: "log_full" }, reach);
    }

    // A new commitment for a member and month that already have a statement (another browser, or a wallet
    // that deleted its data) gets a replacement: the new statement names the old leaf, which verifiers then
    // refuse, and the month's hours are still counted once. The same rule holds for every member.
    // The registered commitment takes over from an older statement whatever the limits say. Only it is accepted
    // above, so that happens once, and the same statement is returned from then on.
    /** @type {{ total: number, recent: [number, string][] } | undefined} */
    let rebinds = existing?.rebinds;
    if (existing !== null && registered === null) {
      const total = existing.rebinds?.total ?? 0;
      if (total >= rebindLimits.total) {
        return respond(409, { error: "rebind_limit_reached" }, reach);
      }
      const recent = /** @type {[number, string][]} */ (existing.rebinds?.recent ?? []).filter(([t]) => nowMs - t < REBIND_WINDOW_MS);
      const mine = recent.filter(([, who]) => who === client);
      const blocking = recent.length >= rebindLimits.perHour ? recent : mine.length >= rebindLimits.perClientPerHour ? mine : null;
      if (blocking !== null) {
        return respond(429, { error: "rebind_rate_limited" }, reach, retryAfter(blocking[0][0] + REBIND_WINDOW_MS - nowMs));
      }
      rebinds = { total: total + 1, recent: [...recent, [nowMs, client]] };
    }

    const claim = {
      issuer_origin: issuer.origin,
      issuer_network: issuer.network,
      ein: issuer.ein,
      subject_commitment: req.subject_commitment,
      activity_type: record.kind === "hours" ? member.activity_type : "exemption",
      period: { start: req.period.start, end: req.period.end },
      point_of_contact: issuer.pointOfContact,
      issued_at: now().toISOString(),
      nonce: b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES))),
      ...(existing === null ? {} : { supersedes: existing.leaf_index }),
      ...(record.kind === "hours"
        ? { kind: "hours", hours: record.hours }
        : { kind: "exemption", exemption_category: record.category, valid_until: record.valid_until }),
    };
    // Deep-clone through canonical JSON so nothing in the signed claim aliases configuration objects.
    const { attestation, sig } = await issueAttestation({ privateJwk: issuer.privateJwk, claim: JSON.parse(canonicalize(claim)) });

    const hours = record.kind === "hours" ? record.hours : 0;
    const replaced = existing?.attestation.hours ?? 0;
    const index = await log.append(attestationLeaf(attestation, sig));
    await storage.appendLeafHash(log.leafHashes()[index], { month: req.monthKey, hours, supersedes: existing === null ? null : existing.leaf_index });
    if (record.kind === "hours" || replaced > 0) {
      // Capacity is deliberately NOT enforced here: totals may exceed `capacityByPeriod`, and the
      // verifier's capacity_issuer and capacity_umbrella checks are what catch that. A replaced
      // statement's hours leave the total as its replacement's join it.
      totals[req.monthKey] = (totals[req.monthKey] ?? 0) - replaced + hours;
      await storage.setTotals(totals);
    }
    const stored = { attestation, sig, leaf_index: index, subject_commitment: req.subject_commitment, ...(rebinds === undefined ? {} : { rebinds }) };
    await storage.putIssued(key, stored);
    return respond(200, { bundle: await bundleFor(log, totals, index, stored) }, reach);
  }

  /**
   * Handle `POST /issue`.
   *
   * @param {Request} req - The request.
   * @param {string} client - The caller's client id.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} The response.
   */
  async function handleIssue(req, client, reach) {
    if (reach.origin !== null && !allowedOrigins.has(reach.origin)) {
      return respond(403, { error: "origin_not_allowed" }, reach);
    }
    const text = await readBodyText(req).catch(() => undefined);
    if (text === null) {
      return respond(413, { error: "payload_too_large" }, reach);
    }
    /** @type {unknown} */
    let body;
    try {
      if (text === undefined) {
        throw new SyntaxError("invalid UTF-8");
      }
      body = JSON.parse(text);
    } catch {
      return respond(400, { error: "bad_json" }, reach);
    }
    const checked = validateIssueBody(body);
    if (!checked.ok) {
      return respond(400, { error: "bad_request", fields: checked.fields }, reach);
    }
    const { value } = checked;
    lastRequest = { roster_id: value.roster_id, code: "[redacted]", period: { ...value.period }, subject_commitment: value.subject_commitment };
    if (!Object.hasOwn(issuer.roster, value.roster_id)) {
      // 404 is mandated, so probing roster ids cannot be made impossible; it is rate-limited per client
      // with one counter per client, never one per unknown id.
      return storage.atomically(() => probeInSection(client, reach));
    }
    return storage.atomically(() => issueInSection(value, client, reach));
  }

  /**
   * Handle `GET /proof`.
   *
   * @param {URL} url - The request URL.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} The response.
   */
  async function handleProof(url, reach) {
    const indexText = url.searchParams.get("index");
    const sizeText = url.searchParams.get("size");
    if (indexText === null || !SIZE_PARAM.test(indexText)) {
      return respond(400, { error: "bad_request", fields: ["index"] }, reach);
    }
    if (sizeText !== null && !SIZE_PARAM.test(sizeText)) {
      return respond(400, { error: "bad_request", fields: ["size"] }, reach);
    }
    return storage.atomically(async () => {
      const log = new MerkleLog(await storage.getLeafHashes());
      const index = Number(indexText);
      const size = sizeText === null ? log.size : Number(sizeText);
      try {
        return respond(200, { leaf_index: index, size, proof: await log.inclusionProof(index, size) }, reach);
      } catch (error) {
        if (error instanceof RangeError) {
          return respond(400, { error: "out_of_range" }, reach);
        }
        throw error;
      }
    });
  }

  /**
   * Route a request whose base path has been removed.
   *
   * @param {Request} req - The request.
   * @param {URL} url - The request URL.
   * @param {string} path - The path without the base path.
   * @param {string} client - The caller's client id.
   * @param {Reach} reach - Who is asking.
   * @returns {Promise<Response>} The response.
   */
  async function route(req, url, path, client, reach) {
    const method = req.method;
    const only = (/** @type {string} */ allowed) => respond(405, { error: "method_not_allowed" }, reach, { Allow: allowed });
    switch (path) {
      case "/issue":
        return method === "POST" ? handleIssue(req, client, reach) : only("POST, OPTIONS");
      case "/.well-known/mcp": {
        if (method !== "POST") {
          return only("POST, OPTIONS");
        }
        const answer = await answerMcp(req, issuer);
        return respond(answer.status, answer.body, reach);
      }
      case "/.well-known/attest-keys.json":
        return method === "GET"
          ? respond(200, { v: "attest-keys.v1", issuer_origin: issuer.origin, issuer_network: issuer.network, ein: issuer.ein, publicJwk: issuer.publicJwk }, reach)
          : only("GET, OPTIONS");
      case "/.well-known/attest-log.json":
        return method === "GET"
          ? storage.atomically(async () => respond(200, await signedHead(new MerkleLog(await storage.getLeafHashes()), await storage.getTotals()), reach))
          : only("GET, OPTIONS");
      case ENTRIES_PATH:
        return method === "GET"
          ? storage.atomically(async () => {
              const sth = await signedHead(new MerkleLog(await storage.getLeafHashes()), await storage.getTotals());
              return respond(200, await signPublishedLog(issuer.privateJwk, { sth, entries: await storage.getEntries() }), reach);
            })
          : only("GET, OPTIONS");
      case "/.well-known/attest-vouchers.json":
        return method === "GET" ? respond(200, { vouchers: issuer.vouchers }, reach) : only("GET, OPTIONS");
      case "/proof":
        return method === "GET" ? handleProof(url, reach) : only("GET, OPTIONS");
      case "/debug/last-request":
        // OPT-IN AND ORIGIN-GATED ONLY: there is no other authentication. It exposes the last request
        // body (code redacted), so enable `issuer.debug` for demos and tests, never in production.
        if (issuer.debug !== true || lastRequest === null) {
          return respond(404, { error: "not_found" }, reach);
        }
        if (method !== "GET") {
          return only("GET, OPTIONS");
        }
        if (reach.origin !== null && !allowedOrigins.has(reach.origin)) {
          return respond(403, { error: "origin_not_allowed" }, reach);
        }
        return respond(200, lastRequest, reach);
      default:
        return respond(404, { error: "not_found" }, reach);
    }
  }

  /** @type {Promise<boolean> | null} */
  let keyCheck = null;

  return async function handle(req, ctx = {}) {
    /** @type {Reach} */
    let reach = { origin: null, isPublic: false };
    try {
      const url = new URL(req.url);
      const { path, isPublic } = routeInfo(url.pathname, basePath);
      reach = { origin: req.headers.get("origin"), isPublic };
      if (req.method === "OPTIONS") {
        return respond(204, undefined, reach);
      }
      if (path === null) {
        return respond(404, { error: "not_found" }, reach);
      }
      keyCheck ??= keyPairMatches(issuer.privateJwk, issuer.publicJwk);
      if (!(await keyCheck)) {
        throw new Error("key self-test failed");
      }
      return await route(req, url, path, clientIdOf(ctx), reach);
    } catch (error) {
      // Log only the error class: messages and stacks can carry secrets.
      console.error("issuer: internal error", error instanceof Error ? error.name : "unknown");
      return respond(500, { error: "internal" }, reach);
    }
  };
}
