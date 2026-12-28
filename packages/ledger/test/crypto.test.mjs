import { test } from "node:test";
import assert from "node:assert/strict";
import {
  b64u,
  sha256Hex,
  sha256Bytes,
  generateKeyPair,
  signDetached,
  verifyDetached,
  webCryptoBackend,
  createNobleBackend,
  detectBackend,
  setBackend,
} from "../src/crypto.js";

const enc = new TextEncoder();
const hex = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString("hex");
const unhex = (/** @type {string} */ h) => new Uint8Array(Buffer.from(h, "hex"));

// RFC 8032 section 7.1 test vectors 1 and 2.
const RFC_VECTORS = [
  {
    name: "vector 1 (empty message)",
    seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    msg: "",
    sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    name: "vector 2 (one byte 0x72)",
    seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    pub: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    msg: "72",
    sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
];

/** Build the JWK pair for an RFC vector. */
function jwksFor(/** @type {typeof RFC_VECTORS[number]} */ v) {
  const x = b64u.encode(unhex(v.pub));
  return {
    publicJwk: { kty: "OKP", crv: "Ed25519", x },
    privateJwk: { kty: "OKP", crv: "Ed25519", x, d: b64u.encode(unhex(v.seed)) },
  };
}

test("Node WebCrypto supports Ed25519 (precondition for the primary path)", async () => {
  const key = await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const sig = await globalThis.crypto.subtle.sign("Ed25519", /** @type {CryptoKeyPair} */ (key).privateKey, enc.encode("x"));
  assert.equal(sig.byteLength, 64);
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", /** @type {CryptoKeyPair} */ (key).publicKey);
  assert.equal(jwk.kty, "OKP");
  assert.equal(jwk.crv, "Ed25519");
});

test("b64u round-trips and is unpadded url-safe", () => {
  const bytes = new Uint8Array([0xfb, 0xff, 0xfe, 1, 2]);
  const s = b64u.encode(bytes);
  assert.equal(s, "-__-AQI");
  assert.deepEqual(b64u.decode(s), bytes);
  assert.equal(b64u.encode(new Uint8Array()), "");
  assert.deepEqual(b64u.decode(""), new Uint8Array());
  for (let n = 0; n < 40; n++) {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(n));
    assert.deepEqual(b64u.decode(b64u.encode(b)), b);
  }
});

test("b64u.decode is strict", () => {
  for (const bad of ["AQI=", "AQ==", "a+b/", "a b", "A", "AQJ", "AB", "éé", "-__-AQI\n"]) {
    assert.throws(() => b64u.decode(bad), TypeError, JSON.stringify(bad));
  }
  assert.throws(() => b64u.decode(/** @type {any} */ (5)), TypeError);
});

test("sha256Hex: known answers for string and bytes", async () => {
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  assert.equal(await sha256Hex("abc"), abc);
  assert.equal(await sha256Hex(enc.encode("abc")), abc);
  assert.equal(await sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  // UTF-8, not UTF-16.
  assert.equal(await sha256Hex("é"), await sha256Hex(new Uint8Array([0xc3, 0xa9])));
});

test("sha256Bytes: known answers, agrees with sha256Hex", async () => {
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const out = await sha256Bytes(enc.encode("abc"));
  assert.ok(out instanceof Uint8Array);
  assert.equal(out.length, 32);
  assert.equal(hex(out), abc);
  assert.equal(hex(await sha256Bytes("abc")), abc);
  assert.equal(hex(await sha256Bytes(new Uint8Array())), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(hex(await sha256Bytes("é")), await sha256Hex("é"));
});

for (const v of RFC_VECTORS) {
  test(`RFC 8032 ${v.name}: sign matches and verify accepts`, async () => {
    setBackend(webCryptoBackend);
    const { publicJwk, privateJwk } = jwksFor(v);
    const msg = unhex(v.msg);
    const sig = await signDetached(privateJwk, msg);
    assert.equal(hex(b64u.decode(sig)), v.sig);
    assert.equal(await verifyDetached(publicJwk, msg, b64u.encode(unhex(v.sig))), true);
    const tampered = msg.length ? Uint8Array.from(msg, (b, i) => (i === 0 ? b ^ 1 : b)) : new Uint8Array([0]);
    assert.equal(await verifyDetached(publicJwk, tampered, b64u.encode(unhex(v.sig))), false);
  });
}

test("generate, sign, verify; deterministic; tamper checks; wrong key", async () => {
  setBackend(null);
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  assert.deepEqual(Object.keys(a.publicJwk).sort(), ["crv", "kty", "x"]);
  assert.deepEqual(Object.keys(a.privateJwk).sort(), ["crv", "d", "kty", "x"]);
  assert.equal(a.publicJwk.x, a.privateJwk.x);
  assert.notEqual(a.publicJwk.x, b.publicJwk.x);

  const payload = enc.encode("hello ledger");
  const sig = await signDetached(a.privateJwk, payload);
  assert.equal(b64u.decode(sig).length, 64);
  assert.equal(sig, await signDetached(a.privateJwk, payload), "deterministic");
  assert.equal(await verifyDetached(a.publicJwk, payload, sig), true);

  const badPayload = Uint8Array.from(payload);
  badPayload[0] ^= 1;
  assert.equal(await verifyDetached(a.publicJwk, badPayload, sig), false);

  const sigBytes = b64u.decode(sig);
  sigBytes[10] ^= 1;
  assert.equal(await verifyDetached(a.publicJwk, payload, b64u.encode(sigBytes)), false);

  assert.equal(await verifyDetached(b.publicJwk, payload, sig), false);
});

test("verifyDetached returns false for malformed signatures, throws for malformed keys", async () => {
  const k = await generateKeyPair();
  const payload = enc.encode("p");
  assert.equal(await verifyDetached(k.publicJwk, payload, "not base64!"), false);
  assert.equal(await verifyDetached(k.publicJwk, payload, b64u.encode(new Uint8Array(63))), false);
  assert.equal(await verifyDetached(k.publicJwk, payload, ""), false);
  await assert.rejects(() => verifyDetached(/** @type {any} */ ({ kty: "RSA" }), payload, "AA"), TypeError);
  await assert.rejects(() => signDetached(k.publicJwk, payload), TypeError);
});

test("detectBackend picks WebCrypto here and noble when importKey fails", async () => {
  const real = await detectBackend();
  assert.equal(real.name, "webcrypto");
  const broken = {
    importKey: async () => {
      throw new DOMException("Unrecognized algorithm name", "NotSupportedError");
    },
  };
  const fallback = await detectBackend(/** @type {any} */ (broken));
  assert.equal(fallback.name, "noble");
  
});

test("noble fallback: RFC vectors and interop with WebCrypto both ways", async () => {
  const noble = await createNobleBackend();
  assert.equal(noble.name, "noble");
  for (const v of RFC_VECTORS) {
    const { publicJwk, privateJwk } = jwksFor(v);
    const sig = await noble.sign(privateJwk, unhex(v.msg));
    assert.equal(hex(sig), v.sig);
    assert.equal(await noble.verify(publicJwk, unhex(v.msg), unhex(v.sig)), true);
  }

  const payload = enc.encode("interop");

  // Signed by noble, verified through the public API on WebCrypto.
  const nobleKeys = await noble.generate();
  setBackend(noble);
  const nobleSig = await signDetached(nobleKeys.privateJwk, payload);
  setBackend(webCryptoBackend);
  assert.equal(await verifyDetached(nobleKeys.publicJwk, payload, nobleSig), true);

  // Signed by WebCrypto, verified on noble.
  const wcKeys = await generateKeyPair();
  const wcSig = await signDetached(wcKeys.privateJwk, payload);
  setBackend(noble);
  assert.equal(await verifyDetached(wcKeys.publicJwk, payload, wcSig), true);
  const tampered = Uint8Array.from(payload);
  tampered[0] ^= 1;
  assert.equal(await verifyDetached(wcKeys.publicJwk, tampered, wcSig), false);
  assert.equal(await verifyDetached(nobleKeys.publicJwk, payload, wcSig), false);

  // Keys generated by noble have the same JWK shape.
  assert.deepEqual(Object.keys(nobleKeys.privateJwk).sort(), ["crv", "d", "kty", "x"]);
  setBackend(null);
});
