// Hashing and Ed25519 detached signatures for the ledger.
//
// The primary path is WebCrypto (`crypto.subtle`, Ed25519), which passed on chromium, firefox and
// webkit. All signing goes through a small backend object `{name, generate, sign, verify}` so a
// browser without Ed25519 can fall back to `@noble/ed25519` (loaded lazily, never a hard
// dependency of this file). Keys are JWK objects (`kty: "OKP"`, `crv: "Ed25519"`, `x`, and `d`
// for a private key). Signatures travel as base64url text without padding.
//
// Browser-safe: only globalThis.crypto and TextEncoder are used; there are no Node APIs here.

/**
 * An Ed25519 JWK. The private key also carries `d`.
 *
 * @typedef {{ kty: string, crv: string, x: string, d?: string }} Ed25519Jwk
 */

/**
 * Interchangeable Ed25519 implementation. Signatures are the raw 64 bytes.
 *
 * @typedef {object} CryptoBackend
 * @property {string} name - A label for diagnostics, such as "webcrypto" or "noble".
 * @property {() => Promise<{publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk}>} generate - Make a new key pair.
 * @property {(privateJwk: Ed25519Jwk, payload: Uint8Array) => Promise<Uint8Array>} sign - Sign a payload.
 * @property {(publicJwk: Ed25519Jwk, payload: Uint8Array, sig: Uint8Array) => Promise<boolean>} verify - Check a signature.
 */

const B64U_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Base64url without padding, written by hand so it works without atob/btoa or Buffer. */
export const b64u = {
  /**
   * Encode bytes as unpadded base64url.
   *
   * @param {Uint8Array} bytes - The bytes to encode.
   * @returns {string} The base64url text.
   */
  encode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
      out += B64U_ALPHABET[(n >> 18) & 63] + B64U_ALPHABET[(n >> 12) & 63];
      if (i + 1 < bytes.length) {
        out += B64U_ALPHABET[(n >> 6) & 63];
      }
      if (i + 2 < bytes.length) {
        out += B64U_ALPHABET[n & 63];
      }
    }
    return out;
  },

  /**
   * Decode strict unpadded base64url. Padding, other alphabets, whitespace, impossible lengths and
   * non-zero trailing bits (a second spelling of the same bytes) all throw.
   *
   * @param {string} text - The base64url text.
   * @returns {Uint8Array} The decoded bytes.
   */
  decode(text) {
    if (typeof text !== "string" || !B64U_PATTERN.test(text) || text.length % 4 === 1) {
      throw new TypeError("b64u.decode: not valid unpadded base64url");
    }
    const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
    let acc = 0;
    let bits = 0;
    let o = 0;
    for (let i = 0; i < text.length; i++) {
      acc = (acc << 6) | B64U_ALPHABET.indexOf(text[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[o++] = (acc >> bits) & 0xff;
        acc &= (1 << bits) - 1;
      }
    }
    if (acc !== 0) {
      throw new TypeError("b64u.decode: non-canonical trailing bits");
    }
    return bytes;
  },
};

/**
 * Hash text (as UTF-8) or bytes with SHA-256.
 *
 * @param {string | Uint8Array} input - The data to hash.
 * @returns {Promise<Uint8Array>} The 32-byte digest.
 */
export async function sha256Bytes(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", /** @type {BufferSource} */ (bytes)));
}

/**
 * Hash text (as UTF-8) or bytes with SHA-256.
 *
 * @param {string | Uint8Array} input - The data to hash.
 * @returns {Promise<string>} The digest as 64 lowercase hex characters.
 */
export async function sha256Hex(input) {
  return Array.from(await sha256Bytes(input), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Check that a value is an Ed25519 JWK of the required kind.
 *
 * @param {unknown} jwk - The value to check.
 * @param {boolean} isPrivate - Whether the private part `d` is required.
 * @returns {Ed25519Jwk} The same value, typed.
 */
function assertJwk(jwk, isPrivate) {
  const k = /** @type {Partial<Ed25519Jwk> | null} */ (jwk);
  if (!k || k.kty !== "OKP" || k.crv !== "Ed25519" || typeof k.x !== "string" || (isPrivate && typeof k.d !== "string")) {
    throw new TypeError(`expected an Ed25519 ${isPrivate ? "private" : "public"} JWK (kty OKP, crv Ed25519)`);
  }
  return /** @type {Ed25519Jwk} */ (k);
}

/**
 * Reduce a JWK to exactly its Ed25519 fields, dropping `key_ops`, `ext` and similar extras.
 *
 * @param {JsonWebKey} jwk - A JWK exported from WebCrypto.
 * @returns {Ed25519Jwk} The trimmed JWK.
 */
function trimJwk(jwk) {
  /** @type {Ed25519Jwk} */
  const out = { kty: "OKP", crv: "Ed25519", x: /** @type {string} */ (jwk.x) };
  if (jwk.d !== undefined) {
    out.d = jwk.d;
  }
  return out;
}

/** The WebCrypto (`crypto.subtle`) Ed25519 backend. */
export const webCryptoBackend = /** @type {CryptoBackend} */ ({
  name: "webcrypto",

  async generate() {
    const subtle = globalThis.crypto.subtle;
    const pair = /** @type {CryptoKeyPair} */ (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    return {
      publicJwk: trimJwk(await subtle.exportKey("jwk", pair.publicKey)),
      privateJwk: trimJwk(await subtle.exportKey("jwk", pair.privateKey)),
    };
  },

  async sign(privateJwk, payload) {
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey("jwk", /** @type {JsonWebKey} */ (privateJwk), { name: "Ed25519" }, false, ["sign"]);
    return new Uint8Array(await subtle.sign("Ed25519", key, /** @type {BufferSource} */ (payload)));
  },

  async verify(publicJwk, payload, sig) {
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey("jwk", /** @type {JsonWebKey} */ (publicJwk), { name: "Ed25519" }, false, ["verify"]);
    return subtle.verify("Ed25519", key, /** @type {BufferSource} */ (sig), /** @type {BufferSource} */ (payload));
  },
});

/**
 * Build the `@noble/ed25519` fallback backend. The package is imported lazily, so it is only needed
 * (and only has to be installed or bundled) where WebCrypto lacks Ed25519.
 *
 * @returns {Promise<CryptoBackend>} A backend using noble with SHA-512 from `crypto.subtle.digest`.
 */
export async function createNobleBackend() {
  const ed = await import("@noble/ed25519");
  ed.etc.sha512Async = async (...messages) =>
    new Uint8Array(await globalThis.crypto.subtle.digest("SHA-512", /** @type {BufferSource} */ (ed.etc.concatBytes(...messages))));
  return {
    name: "noble",

    async generate() {
      const seed = ed.utils.randomPrivateKey();
      const x = b64u.encode(await ed.getPublicKeyAsync(seed));
      return {
        publicJwk: { kty: "OKP", crv: "Ed25519", x },
        privateJwk: { kty: "OKP", crv: "Ed25519", x, d: b64u.encode(seed) },
      };
    },

    async sign(privateJwk, payload) {
      return ed.signAsync(payload, b64u.decode(/** @type {string} */ (privateJwk.d)));
    },

    async verify(publicJwk, payload, sig) {
      return ed.verifyAsync(sig, payload, b64u.decode(publicJwk.x));
    },
  };
}

/**
 * Pick a backend: WebCrypto when `importKey` accepts an Ed25519 key, otherwise noble.
 *
 * @param {SubtleCrypto | undefined} [subtle] - The SubtleCrypto to probe. Defaults to `globalThis.crypto.subtle`.
 * @returns {Promise<CryptoBackend>} The backend to use.
 */
export async function detectBackend(subtle = globalThis.crypto?.subtle) {
  try {
    // RFC 8032 section 7.1 test vector 1 public key.
    await subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return webCryptoBackend;
  } catch {
    return createNobleBackend();
  }
}

/** @type {Promise<CryptoBackend> | null} */
let active = null;

/**
 * Force a backend, or pass null to go back to detection. This is the seam for tests and for a page
 * that knows WebCrypto is unusable.
 *
 * @param {CryptoBackend | null} backend - The backend to use from now on, or null to re-detect.
 * @returns {void}
 */
export function setBackend(backend) {
  active = backend ? Promise.resolve(backend) : null;
}

/**
 * Get the current backend, detecting it on first use.
 *
 * @returns {Promise<CryptoBackend>} The backend in use.
 */
function backend() {
  active ??= detectBackend();
  return active;
}

/**
 * Generate an Ed25519 key pair.
 *
 * @returns {Promise<{publicJwk: Ed25519Jwk, privateJwk: Ed25519Jwk}>} The pair, as JWKs.
 */
export async function generateKeyPair() {
  return (await backend()).generate();
}

/**
 * Sign a payload.
 *
 * @param {Ed25519Jwk} privateJwk - The signing key. Throws TypeError if it is not an Ed25519 private JWK.
 * @param {Uint8Array} payload - The bytes to sign.
 * @returns {Promise<string>} The 64-byte signature as unpadded base64url.
 */
export async function signDetached(privateJwk, payload) {
  const key = assertJwk(privateJwk, true);
  return b64u.encode(await (await backend()).sign(key, payload));
}

/**
 * Verify a detached signature. A malformed signature (bad base64url or wrong length) is simply
 * invalid and gives false; a malformed key is a caller error and throws TypeError.
 *
 * @param {Ed25519Jwk} publicJwk - The verification key.
 * @param {Uint8Array} payload - The bytes that were signed.
 * @param {string} sig - The signature as unpadded base64url.
 * @returns {Promise<boolean>} True only when the signature is valid for this payload and key.
 */
export async function verifyDetached(publicJwk, payload, sig) {
  const key = assertJwk(publicJwk, false);
  let raw;
  try {
    raw = b64u.decode(sig);
  } catch {
    return false;
  }
  if (raw.length !== 64) {
    return false;
  }
  return (await backend()).verify(key, payload, raw);
}
