// QR payload: a compact, offline-checkable package of one person's proof, carried in a URL fragment.
//
// The payload is `{v: 1, bundle, salt}` where `bundle` is the attestation, its signature and the
// log proof, but NOT the vouchers (public data the verify page re-fetches from the issuer). It is
// written with `canonicalize`, compressed with deflate-raw and written as base64url. The person's
// case reference is never in it: the attestation holds only the salted `subject_commitment`, and
// `verifySubjectBinding` lets whoever knows the case reference and holds the salt check the link.
//
// Compression uses CompressionStream and DecompressionStream ("deflate-raw"), which exist in
// browsers and in Node 18 and later. Browser-safe: no Node APIs.

import { canonicalize } from "./canonical.js";
import { b64u } from "./crypto.js";
import { subjectCommitment } from "./attest.js";

/**
 * What a QR fragment carries.
 *
 * @typedef {object} QrPayload
 * @property {Record<string, any>} bundle - The bundle without its `vouchers` field.
 * @property {string} salt - The subject salt, unpadded base64url.
 */

const VERSION = 1;
const MAX_FRAGMENT_CHARS = 65_536;
const MAX_INFLATED_BYTES = 64 * 1024;

/**
 * Test whether a value is a plain (non-array, non-null) object.
 *
 * @param {unknown} value - The value to test.
 * @returns {value is Record<string, any>} True for a plain object.
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compress bytes with deflate-raw.
 *
 * @param {Uint8Array} bytes - The bytes to compress.
 * @returns {Promise<Uint8Array>} The compressed bytes.
 */
async function deflate(bytes) {
  const stream = new Blob([/** @type {BlobPart} */ (bytes)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decompress deflate-raw bytes, stopping as soon as the output passes the size cap so a small
 * input cannot inflate to something huge. Any decompression failure is a TypeError.
 *
 * @param {Uint8Array} bytes - The compressed bytes.
 * @returns {Promise<Uint8Array>} The decompressed bytes, at most 64 KB.
 */
async function inflateCapped(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  // Feed the input without awaiting: the reader below drains the output. A bad stream rejects both
  // sides; the read loop reports it, so the writer's rejection is swallowed here.
  writer.write(/** @type {BufferSource} */ (bytes)).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.length;
      if (total > MAX_INFLATED_BYTES) {
        await reader.cancel().catch(() => {});
        throw new TypeError("parseQrFragment: payload is too large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof TypeError && /too large/.test(error.message)) {
      throw error;
    }
    throw new TypeError("parseQrFragment: not valid deflate data");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Build the URL fragment for a bundle. The bundle's `vouchers` are left out, and the bundle passed
 * in is not changed. Throws TypeError (as a rejected promise) if the bundle is not a plain object,
 * the salt is not valid base64url, or the bundle holds data that cannot be serialized as JSON.
 *
 * @param {Record<string, any>} bundle - The bundle: attestation, sig, log, and optionally vouchers.
 * @param {string} saltB64u - The subject salt, unpadded base64url.
 * @returns {Promise<string>} The compressed payload as unpadded base64url.
 */
export async function buildQrFragment(bundle, saltB64u) {
  if (!isObject(bundle)) {
    throw new TypeError("buildQrFragment: bundle must be an object");
  }
  if (typeof saltB64u !== "string") {
    throw new TypeError("buildQrFragment: salt must be a string");
  }
  b64u.decode(saltB64u);
  const { vouchers: _vouchers, ...rest } = bundle;
  const json = canonicalize({ v: VERSION, bundle: rest, salt: saltB64u });
  return b64u.encode(await deflate(new TextEncoder().encode(json)));
}

/**
 * Read a fragment made by `buildQrFragment`. Rejects with TypeError for anything that is not one:
 * bad base64url, data that is not deflate, more than 64 KB once decompressed (checked while
 * streaming), JSON that is not `{v: 1, bundle, salt}`, a `bundle` that is not an object or still
 * holds `vouchers`, or a `salt` that is not base64url.
 *
 * @param {string} fragment - The URL fragment, without a leading "#".
 * @returns {Promise<QrPayload>} The bundle and salt.
 */
export async function parseQrFragment(fragment) {
  if (typeof fragment !== "string" || fragment.length === 0 || fragment.length > MAX_FRAGMENT_CHARS) {
    throw new TypeError("parseQrFragment: fragment must be a non-empty string of reasonable length");
  }
  const compressed = b64u.decode(fragment); // throws TypeError
  const bytes = await inflateCapped(compressed);
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new TypeError("parseQrFragment: payload is not JSON");
  }
  if (!isObject(payload) || payload.v !== VERSION) {
    throw new TypeError("parseQrFragment: unsupported payload version");
  }
  const keys = Object.keys(payload).sort().join(",");
  if (keys !== "bundle,salt,v" || !isObject(payload.bundle) || typeof payload.salt !== "string") {
    throw new TypeError("parseQrFragment: payload must hold exactly v, bundle and salt");
  }
  if ("vouchers" in payload.bundle) {
    throw new TypeError("parseQrFragment: payload must not carry vouchers");
  }
  b64u.decode(payload.salt); // throws TypeError
  return { bundle: payload.bundle, salt: payload.salt };
}

/**
 * Check that a parsed fragment belongs to a case reference: recompute the subject commitment from
 * the case reference and the fragment's salt and compare it with the attestation's. Never throws;
 * anything malformed is false.
 *
 * @param {QrPayload} parsed - The result of `parseQrFragment`.
 * @param {string} caseRef - The person's case reference.
 * @returns {Promise<boolean>} True only when the commitments match.
 */
export async function verifySubjectBinding(parsed, caseRef) {
  try {
    const expected = parsed?.bundle?.attestation?.subject_commitment;
    if (typeof expected !== "string") {
      return false;
    }
    return (await subjectCommitment(caseRef, parsed.salt)) === expected;
  } catch {
    return false;
  }
}
