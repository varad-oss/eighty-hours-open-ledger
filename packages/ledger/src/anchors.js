// Trust anchors: what a relying party (the State of Juniper) pins, and the verifier context built from it.
//
// The anchors document (`trust-anchors.v1`) is the relying party's own list. A hash of each published
// copy is built into the code that reads it (anchors-pin.js, written by scripts/make-trust-anchors.mjs),
// and `anchorsMatchPin` refuses a changed copy before it is used. It holds:
//   - `pinned`: the voucher signers' public keys by id (the only keys that can vouch);
//   - `bmf`: the pinned snapshot of exempt organizations, by EIN;
//   - `issuers`: every issuer Juniper recognizes, identified by `(origin, network)`, with the
//     `base_path` its endpoints live under (ledger ruling 11), its EIN and the signed vouchers that
//     bind it. The relying party's list is the voucher source: a submitter's own vouchers are never
//     used;
//   - `umbrellas`: each umbrella network, its pinned signer, its member issuers and its own signed
//     capacity voucher (ruling 9: membership comes from here, never from the submitter).
//
// `createVerifyContext` turns it into the `ctx` that `verifyBundle` v2 takes. It fetches only public
// documents (an issuer's key and published log) and only from issuers the anchors list, at URLs
// built from the pinned origin and base path, never from anything in a bundle.
//
// `umbrellaTotals` is the umbrella aggregate: the sum, over the umbrella's member issuers, of the
// month's total recomputed from each member's own published log (fetched fresh, signature-checked with
// the member's key), against the capacity the umbrella itself vouched for in a signed voucher. It
// throws when anything is missing or wrong, so the verifier reports `umbrella_unavailable`; it never
// substitutes or invents a number.
//
// Browser-safe: web-standard APIs only.

import { ANCHOR_PINS } from "./anchors-pin.js";
import { validateVoucherShape } from "./binding.js";
import { canonicalize } from "./canonical.js";
import { sha256Hex, verifyDetached } from "./crypto.js";
import { ENTRIES_PATH, MAX_LOG_BYTES, monthTotals, readPublishedLog } from "./published-log.js";

/**
 * @typedef {import("./crypto.js").Ed25519Jwk} Ed25519Jwk
 * @typedef {import("./binding.js").SignedVoucher} SignedVoucher
 * @typedef {import("./verify.js").VerifyContext} VerifyContext
 */

/**
 * One issuer Juniper recognizes.
 *
 * @typedef {object} AnchorIssuer
 * @property {string} origin - The issuer's web origin, as it appears in its attestations.
 * @property {string} network - Its `issuer_network`.
 * @property {string} base_path - Where its endpoints live under the origin: "" or "/segment" (ruling 11).
 * @property {string} ein - Its EIN.
 * @property {string} name - A display name.
 * @property {"hours" | "exemption"} kind - What it attests.
 * @property {SignedVoucher[]} vouchers - The signed vouchers that bind it (and its capacity), each naming this origin, network and EIN.
 */

/**
 * One umbrella network.
 *
 * @typedef {object} AnchorUmbrella
 * @property {string} origin - The umbrella's origin.
 * @property {string} network - The umbrella's own network name.
 * @property {string} ein - The umbrella's EIN.
 * @property {string} name - A display name.
 * @property {string} signer - The pinned signer id that speaks for the umbrella.
 * @property {{ origin: string, network: string }[]} members - The issuers that belong to it.
 * @property {SignedVoucher} capacity_voucher - The umbrella's signed monthly capacity across all members.
 */

/**
 * The trust anchors document.
 *
 * @typedef {object} Anchors
 * @property {"trust-anchors.v1"} v - Format tag.
 * @property {string} [_note] - A note for readers.
 * @property {string} profile - Which set of origins this file names ("local" or "hosted").
 * @property {string} juniper_origin - The relying party's origin.
 * @property {{ start: string, end: string }} program_period - Inclusive `YYYY-MM-DD` dates the program covers.
 * @property {number} max_hours_per_period - The most hours one member may be credited for one period.
 * @property {Record<string, { name?: string, publicJwk: Ed25519Jwk }>} pinned - The voucher signers' public keys by id.
 * @property {Record<string, { name: string, status: string }>} bmf - The exempt-organization snapshot by EIN.
 * @property {AnchorIssuer[]} issuers - Every recognized issuer.
 * @property {AnchorUmbrella[]} umbrellas - Every recognized umbrella network.
 */

/** The version tag of the anchors document. */
export const ANCHORS_VERSION = "trust-anchors.v1";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EIN = /^\d{2}-\d{7}$/;
const BASE_PATH = /^(\/[A-Za-z0-9._~-]+)*$/;
const KEY_PATH = "/.well-known/attest-keys.json";
const MAX_JSON_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const ISO_INSTANT_MS = (/** @type {string} */ text) => Date.parse(text);

/**
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} table - A table.
 * @param {string} key - A key.
 * @returns {unknown} The own value, or undefined.
 */
function own(table, key) {
  return isRecord(table) && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for an origin: its own `URL.origin`, https or http (a local demo host).
 */
function isOrigin(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" || url.protocol === "http:");
  } catch {
    return false;
  }
}

/**
 * @param {unknown} value - The value to test.
 * @returns {boolean} True for an Ed25519 public JWK with exactly kty, crv and x.
 */
function isPublicKey(value) {
  return (
    isRecord(value) &&
    value.kty === "OKP" &&
    value.crv === "Ed25519" &&
    typeof value.x === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value.x) &&
    Object.keys(value).every((k) => k === "kty" || k === "crv" || k === "x")
  );
}

/**
 * @param {unknown} value - Anything.
 * @returns {boolean} True when an own property named `d` (private key material) appears anywhere inside.
 */
function holdsPrivateMaterial(value) {
  if (Array.isArray(value)) {
    return value.some(holdsPrivateMaterial);
  }
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(value).some(([k, v]) => k === "d" || holdsPrivateMaterial(v));
}

/**
 * @param {unknown} entry - A `{voucher, sig}`.
 * @returns {boolean} True when the voucher passes the voucher shape check and has a signature string.
 */
function isSignedVoucherShape(entry) {
  return isRecord(entry) && typeof entry.sig === "string" && entry.sig !== "" && validateVoucherShape(entry.voucher).ok;
}

/**
 * Check an anchors document: shape, internal consistency and that no private key is in it. This does
 * not check signatures (the verifier does that with the pinned keys when it counts a voucher); it
 * checks that every voucher is about the issuer or umbrella that carries it and was signed by a
 * pinned signer id, that no key is pinned twice and that every EIN is in the snapshot.
 *
 * @param {unknown} anchors - The candidate.
 * @returns {{ ok: boolean, errors: string[] }} `ok` and one stable string per problem.
 */
export function validateAnchors(anchors) {
  /** @type {string[]} */
  const errors = [];
  if (!isRecord(anchors)) {
    return { ok: false, errors: ["anchors:not_object"] };
  }
  if (anchors.v !== ANCHORS_VERSION) {
    errors.push("v:invalid");
  }
  if (holdsPrivateMaterial(anchors)) {
    errors.push("private_key_material");
  }
  if (!isOrigin(anchors.juniper_origin)) {
    errors.push("juniper_origin:invalid");
  }
  const period = anchors.program_period;
  if (!isRecord(period) || !DATE.test(period.start) || !DATE.test(period.end) || period.start > period.end) {
    errors.push("program_period:invalid");
  }
  if (!Number.isSafeInteger(anchors.max_hours_per_period) || anchors.max_hours_per_period <= 0) {
    errors.push("max_hours_per_period:invalid");
  }

  const pinned = anchors.pinned;
  /** @type {Set<string>} */
  const pinnedIds = new Set();
  if (!isRecord(pinned) || Object.keys(pinned).length === 0) {
    errors.push("pinned:invalid");
  } else {
    /** @type {Map<string, string>} */
    const byKey = new Map();
    for (const [id, entry] of Object.entries(pinned)) {
      if (Object.hasOwn(Object.prototype, id) || id === "__proto__" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
        errors.push(`pinned_id:invalid:${id}`);
        continue;
      }
      if (!isRecord(entry) || !isPublicKey(entry.publicJwk)) {
        errors.push(`pinned_key:invalid:${id}`);
        continue;
      }
      const first = byKey.get(entry.publicJwk.x);
      if (first !== undefined) {
        errors.push(`duplicate_key:${id}`);
      } else {
        byKey.set(entry.publicJwk.x, id);
      }
      pinnedIds.add(id);
    }
  }

  const bmf = anchors.bmf;
  if (!isRecord(bmf)) {
    errors.push("bmf:invalid");
  }
  const einKnown = (/** @type {unknown} */ ein) => typeof ein === "string" && isRecord(own(bmf, ein)) && typeof own(own(bmf, ein), "status") === "string";

  /** @type {Map<string, number>} */
  const issuerIndex = new Map();
  const issuers = anchors.issuers;
  if (!Array.isArray(issuers)) {
    errors.push("issuers:invalid");
  } else {
    issuers.forEach((issuer, i) => {
      if (!isRecord(issuer)) {
        errors.push(`issuer:${i}:invalid`);
        return;
      }
      if (!isOrigin(issuer.origin)) {
        errors.push(`issuer:${i}:origin`);
      }
      if (typeof issuer.network !== "string" || issuer.network.trim() === "") {
        errors.push(`issuer:${i}:network`);
      }
      if (typeof issuer.base_path !== "string" || !BASE_PATH.test(issuer.base_path) || issuer.base_path.split("/").some((/** @type {string} */ s) => s === "." || s === "..")) {
        errors.push(`issuer:${i}:base_path`);
      }
      if (typeof issuer.ein !== "string" || !EIN.test(issuer.ein)) {
        errors.push(`issuer:${i}:ein`);
      } else if (!einKnown(issuer.ein)) {
        errors.push(`issuer:${i}:ein_not_in_bmf`);
      }
      if (typeof issuer.name !== "string" || issuer.name === "") {
        errors.push(`issuer:${i}:name`);
      }
      if (issuer.kind !== "hours" && issuer.kind !== "exemption") {
        errors.push(`issuer:${i}:kind`);
      }
      const identity = `${issuer.origin}|${issuer.network}`;
      if (issuerIndex.has(identity)) {
        errors.push(`issuer:${i}:duplicate_identity`);
      } else {
        issuerIndex.set(identity, i);
      }
      if (!Array.isArray(issuer.vouchers)) {
        errors.push(`issuer:${i}:vouchers`);
        return;
      }
      issuer.vouchers.forEach((entry, j) => {
        const at = `issuer:${i}:voucher:${j}`;
        if (!isSignedVoucherShape(entry)) {
          errors.push(`${at}:shape`);
          return;
        }
        const v = entry.voucher;
        if (v.issuer_network === undefined) {
          errors.push(`${at}:no_network`);
        } else if (v.issuer_origin !== issuer.origin || v.issuer_network !== issuer.network || v.ein !== issuer.ein) {
          errors.push(`${at}:mismatch`);
        }
        if (!pinnedIds.has(v.signer)) {
          errors.push(`${at}:unpinned_signer`);
        }
      });
    });
  }

  const umbrellas = anchors.umbrellas;
  if (!Array.isArray(umbrellas)) {
    errors.push("umbrellas:invalid");
  } else {
    /** @type {Map<number, number>} */
    const memberOf = new Map();
    /** @type {Set<unknown>} */
    const umbrellaOrigins = new Set();
    umbrellas.forEach((umbrella, i) => {
      const at = `umbrella:${i}`;
      if (!isRecord(umbrella)) {
        errors.push(`${at}:invalid`);
        return;
      }
      if (!isOrigin(umbrella.origin)) {
        errors.push(`${at}:origin`);
      } else if (umbrellaOrigins.has(umbrella.origin)) {
        // `umbrellaTotals` finds an umbrella by origin, so two with one origin would be ambiguous.
        errors.push(`${at}:duplicate_origin`);
      } else {
        umbrellaOrigins.add(umbrella.origin);
      }
      if (typeof umbrella.network !== "string" || umbrella.network.trim() === "") {
        errors.push(`${at}:network`);
      }
      if (typeof umbrella.ein !== "string" || !EIN.test(umbrella.ein)) {
        errors.push(`${at}:ein`);
      } else if (!einKnown(umbrella.ein)) {
        errors.push(`${at}:ein_not_in_bmf`);
      }
      if (!pinnedIds.has(umbrella.signer)) {
        errors.push(`${at}:unpinned_signer`);
      }
      if (!Array.isArray(umbrella.members) || umbrella.members.length === 0) {
        errors.push(`${at}:members`);
      } else {
        /** @type {Set<string>} */
        const seenMembers = new Set();
        umbrella.members.forEach((member, j) => {
          const identity = isRecord(member) ? `${member.origin}|${member.network}` : "";
          if (seenMembers.has(identity)) {
            // A member counted twice would double its hours in the umbrella total.
            errors.push(`${at}:member:${j}:duplicate_member`);
            return;
          }
          seenMembers.add(identity);
          const index = isRecord(member) ? issuerIndex.get(`${member.origin}|${member.network}`) : undefined;
          if (index === undefined) {
            errors.push(`${at}:member:${j}:unknown_issuer`);
          } else if (memberOf.has(index) && memberOf.get(index) !== i) {
            errors.push(`issuer:${index}:in_two_umbrellas`);
          } else {
            memberOf.set(index, i);
          }
        });
      }
      const entry = umbrella.capacity_voucher;
      if (!isSignedVoucherShape(entry) || entry.voucher.kind !== "capacity") {
        errors.push(`${at}:capacity_voucher:shape`);
      } else {
        const v = entry.voucher;
        if (v.signer !== umbrella.signer || v.issuer_origin !== umbrella.origin || v.issuer_network !== umbrella.network || v.ein !== umbrella.ein || v.umbrella_origin !== umbrella.origin) {
          errors.push(`${at}:capacity_voucher:mismatch`);
        }
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Whether an anchors document is the one this code was built with: the SHA-256 of its canonical JSON must
 * equal the pin of its profile. A relying party checks this before it uses the document. It protects
 * against a changed data file, not against a site that also serves changed code.
 *
 * @param {unknown} anchors - The fetched document.
 * @param {string} profile - "local" or "hosted".
 * @param {Readonly<Record<string, string>>} [pins] - Hashes by profile. Default the built-in ones.
 * @returns {Promise<boolean>} True only for the pinned document. Never throws.
 */
export async function anchorsMatchPin(anchors, profile, pins = ANCHOR_PINS) {
  const pin = own(pins, profile);
  if (typeof pin !== "string") {
    return false;
  }
  try {
    return (await sha256Hex(new TextEncoder().encode(canonicalize(anchors)))) === pin;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} anchors - The anchors.
 * @returns {Record<string, { publicJwk: Ed25519Jwk }>} The pinned signers as `verifyBinding` takes them: the key only, as fresh objects.
 */
export function pinnedSigners(anchors) {
  /** @type {Record<string, { publicJwk: Ed25519Jwk }>} */
  const out = {};
  const pinned = isRecord(anchors) && isRecord(anchors.pinned) ? anchors.pinned : {};
  for (const [id, entry] of Object.entries(pinned)) {
    out[id] = { publicJwk: { kty: entry.publicJwk.kty, crv: entry.publicJwk.crv, x: entry.publicJwk.x } };
  }
  return out;
}

/**
 * @param {Anchors} anchors - The anchors.
 * @param {string} origin - An issuer origin.
 * @param {string} network - An `issuer_network`.
 * @returns {AnchorIssuer | null} The pinned issuer with exactly this identity, or null.
 */
export function findIssuer(anchors, origin, network) {
  return anchors.issuers.find((i) => i.origin === origin && i.network === network) ?? null;
}

/**
 * @param {Anchors} anchors - The anchors.
 * @param {string} origin - An issuer origin.
 * @param {string} network - An `issuer_network`.
 * @returns {string | null} Where the issuer's endpoints live (origin plus base path), or null when it is not pinned.
 */
export function issuerBaseUrl(anchors, origin, network) {
  const issuer = findIssuer(anchors, origin, network);
  return issuer === null ? null : `${issuer.origin}${issuer.base_path}`;
}

/**
 * @param {Anchors} anchors - The anchors.
 * @param {string} origin - An issuer origin.
 * @param {string} network - An `issuer_network`.
 * @returns {{ origin: string, signer: string } | null | undefined} The umbrella the issuer belongs to, null when it belongs to none, and undefined when the issuer is not pinned at all.
 */
export function umbrellaOfAnchors(anchors, origin, network) {
  if (findIssuer(anchors, origin, network) === null) {
    return undefined;
  }
  const umbrella = anchors.umbrellas.find((u) => u.members.some((m) => m.origin === origin && m.network === network));
  return umbrella ? { origin: umbrella.origin, signer: umbrella.signer } : null;
}

/**
 * @param {Anchors} anchors - The anchors.
 * @param {string} origin - An issuer origin.
 * @param {string} network - An `issuer_network`.
 * @returns {SignedVoucher[]} Copies of the vouchers pinned for the issuer (empty for an unknown issuer). These are what to put in a bundle's `vouchers`.
 */
export function vouchersFor(anchors, origin, network) {
  const issuer = findIssuer(anchors, origin, network);
  return issuer === null ? [] : structuredClone(issuer.vouchers);
}

/**
 * Read a response body as text, refusing more than `maxBytes` BYTES. The cap is enforced while the body
 * streams, so an endless or huge body is cancelled after the cap and is never held in memory.
 *
 * @param {Response} response - The response.
 * @param {number} maxBytes - The most bytes accepted.
 * @returns {Promise<string>} The body as UTF-8 text. Throws Error "response too large" over the cap.
 */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  const reader = response.body === null ? null : response.body.getReader();
  if (reader === null) {
    return "";
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    await reader.cancel().catch(() => undefined);
    throw new Error("response too large");
  }
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * Fetch a public JSON document: GET only, no cookies, no referrer, no redirects, no cache, a time
 * limit and a size cap. Nothing is sent but the URL.
 *
 * @param {string} url - An http(s) URL.
 * @param {{ fetchImpl?: typeof fetch, maxBytes?: number, timeoutMs?: number }} [options] - Injection points for tests.
 * @returns {Promise<any>} The parsed JSON. Rejects with Error for a bad URL, a non-2xx answer, an oversized body or text that is not JSON.
 */
export async function fetchPublicJson(url, { fetchImpl = globalThis.fetch, maxBytes, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("bad URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("bad URL");
  }
  const response = await fetchImpl(url, {
    method: "GET",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  // A published log grows with the issuer, so it alone has a larger default cap.
  const text = await readCapped(response, maxBytes ?? (parsed.pathname.endsWith(ENTRIES_PATH) ? MAX_LOG_BYTES : MAX_JSON_BYTES));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("response is not JSON");
  }
}

/**
 * Check the umbrella's signed capacity voucher and read one month.
 *
 * @param {AnchorUmbrella} umbrella - The pinned umbrella.
 * @param {Record<string, { publicJwk: Ed25519Jwk }>} pinned - The pinned signers.
 * @param {Date} now - The time to judge the voucher's window against.
 * @param {string} monthKey - `YYYY-MM`.
 * @returns {Promise<number>} The vouched capacity for the month. Throws Error when the voucher is not validly signed by the umbrella's pinned signer, is outside its window, or does not cover the month.
 */
async function vouchedUmbrellaCapacity(umbrella, pinned, now, monthKey) {
  const { voucher, sig } = umbrella.capacity_voucher;
  const key = own(pinned, umbrella.signer);
  const signed = isRecord(key) && (await verifyDetached(/** @type {Ed25519Jwk} */ (key.publicJwk), new TextEncoder().encode(canonicalize(voucher)), sig).catch(() => false));
  const nowMs = now.getTime();
  if (!signed || nowMs < ISO_INSTANT_MS(voucher.issued_at) || nowMs >= ISO_INSTANT_MS(voucher.expires_at)) {
    throw new Error("bad_capacity_voucher");
  }
  const capacity = own(voucher.capacity_by_period, monthKey);
  if (typeof capacity !== "number") {
    throw new Error("no_umbrella_capacity");
  }
  return capacity;
}

/**
 * Build the context `verifyBundle` v2 takes from the relying party's anchors.
 *
 * @param {object} args - The inputs.
 * @param {unknown} args.anchors - The anchors document. Throws TypeError when it fails `validateAnchors`.
 * @param {(url: string) => Promise<any>} args.fetchJson - Fetches one public JSON document (use `fetchPublicJson` in a browser).
 * @param {Date} args.now - The time to judge windows against. Throws TypeError when it is not a valid Date.
 * @param {Set<string>} [args.seenNonces] - Nonces already accepted. Default a fresh empty set.
 * @param {number} [args.priorHours] - Hours already accepted in this packet for the same member and period.
 * @returns {VerifyContext} The context. `fetchKeys` and `umbrellaOf` throw for an issuer that is not pinned, so the verifier fails closed.
 */
export function createVerifyContext({ anchors, fetchJson, now, seenNonces, priorHours }) {
  const shape = validateAnchors(anchors);
  if (!shape.ok) {
    throw new TypeError(`invalid trust anchors: ${shape.errors.slice(0, 5).join(", ")}`);
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("createVerifyContext: now must be a valid Date");
  }
  if (typeof fetchJson !== "function") {
    throw new TypeError("createVerifyContext: fetchJson must be a function");
  }
  const trusted = /** @type {Anchors} */ (anchors);
  const pinned = pinnedSigners(trusted);

  /** @type {Map<string, Promise<any>>} */
  const cache = new Map();
  /**
   * @param {string} url - A document URL.
   * @returns {Promise<any>} The document, fetched once per context.
   */
  const get = (url) => {
    if (!cache.has(url)) {
      cache.set(url, fetchJson(url));
    }
    return /** @type {Promise<any>} */ (cache.get(url));
  };

  /**
   * @param {string} origin - Issuer origin.
   * @param {string} network - Issuer network.
   * @returns {Promise<{ publicJwk: Ed25519Jwk }>} The issuer's key from its own pinned URL. Throws Error for an unpinned issuer (before any request) or a document that does not name this issuer.
   */
  const fetchKeys = async (origin, network) => {
    const issuer = findIssuer(trusted, origin, network);
    if (issuer === null) {
      throw new Error("unknown_issuer");
    }
    const doc = await get(`${issuer.origin}${issuer.base_path}${KEY_PATH}`);
    if (!isRecord(doc) || doc.v !== "attest-keys.v1" || doc.issuer_origin !== issuer.origin || doc.issuer_network !== issuer.network || doc.ein !== issuer.ein || !isPublicKey(doc.publicJwk)) {
      throw new Error("bad_key_document");
    }
    return { publicJwk: { kty: doc.publicJwk.kty, crv: doc.publicJwk.crv, x: doc.publicJwk.x } };
  };

  /**
   * @param {string} origin - Issuer origin.
   * @param {string} network - Issuer network.
   * @returns {Promise<unknown>} The issuer's published log document from its own pinned URL, not yet checked. Throws Error for an unpinned issuer (before any request).
   */
  const publishedLog = async (origin, network) => {
    const issuer = findIssuer(trusted, origin, network);
    if (issuer === null) {
      throw new Error("unknown_issuer");
    }
    return get(`${issuer.origin}${issuer.base_path}${ENTRIES_PATH}`);
  };

  /**
   * @param {string} umbrellaOrigin - The umbrella's origin.
   * @param {string} monthKey - `YYYY-MM`.
   * @returns {Promise<{ total: number, vouchedCapacity: number }>} The members' total, recomputed from each one's published log, and the umbrella's vouched capacity. Throws Error when anything is missing or does not verify, or a member's signed total disagrees with its entries.
   */
  const umbrellaTotals = async (umbrellaOrigin, monthKey) => {
    const umbrella = trusted.umbrellas.find((u) => u.origin === umbrellaOrigin);
    if (umbrella === undefined) {
      throw new Error("unknown_umbrella");
    }
    const vouchedCapacity = await vouchedUmbrellaCapacity(umbrella, pinned, now, monthKey);
    let total = 0;
    for (const member of umbrella.members) {
      const { publicJwk } = await fetchKeys(member.origin, member.network);
      const published = await readPublishedLog(publicJwk, await publishedLog(member.origin, member.network));
      if (published === null) {
        throw new Error("bad_published_log");
      }
      const recomputed = own(monthTotals(published.entries), monthKey) ?? 0;
      if ((own(published.head.totals_by_period, monthKey) ?? 0) !== recomputed) {
        throw new Error("totals_mismatch");
      }
      total += /** @type {number} */ (recomputed);
    }
    return { total, vouchedCapacity };
  };

  return {
    fetchKeys,
    now,
    bmf: structuredClone(trusted.bmf),
    pinned,
    seenNonces: seenNonces ?? new Set(),
    umbrellaOf: (origin, network) => {
      const umbrella = umbrellaOfAnchors(trusted, origin, network);
      if (umbrella === undefined) {
        throw new Error("unknown_issuer");
      }
      return umbrella;
    },
    umbrellaTotals,
    publishedLog,
    issuerKind: (origin, network) => {
      const issuer = findIssuer(trusted, origin, network);
      if (issuer === null) {
        throw new Error("unknown_issuer");
      }
      return issuer.kind;
    },
    maxHoursPerPeriod: trusted.max_hours_per_period,
    ...(priorHours === undefined ? {} : { priorHours }),
    programPeriod: { start: trusted.program_period.start, end: trusted.program_period.end },
  };
}
