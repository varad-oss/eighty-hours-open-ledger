import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { MerkleLog, hashLeaf, verifyInclusion, verifyConsistency } from "../src/merkle.js";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/rfc6962-vectors.json", import.meta.url), "utf8"));
const unhex = (/** @type {string} */ h) => new Uint8Array(Buffer.from(h, "hex"));
const EMPTY_ROOT = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// Nine leaves: the eight CT reference leaves plus one more, so sizes up to 9 exercise a 8+1 split.
const LEAVES = [...FIXTURE.leaves.map(unhex), new Uint8Array([0x70, 0x71])];

// --- Independent reference implementation (RFC 6962 section 2.1), Node crypto, hex in and out. ---
const sha = (/** @type {Buffer[]} */ ...b) => createHash("sha256").update(Buffer.concat(b)).digest("hex");
const refLeaf = (/** @type {Uint8Array} */ d) => sha(Buffer.from([0]), Buffer.from(d));
const refNode = (/** @type {string} */ l, /** @type {string} */ r) => sha(Buffer.from([1]), Buffer.from(l, "hex"), Buffer.from(r, "hex"));
const split = (/** @type {number} */ n) => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};
/** @param {string[]} h */
const refMth = (h) => (h.length === 0 ? sha() : h.length === 1 ? h[0] : refNode(refMth(h.slice(0, split(h.length))), refMth(h.slice(split(h.length)))));
/** @param {number} m @param {string[]} h @param {boolean} b @returns {string[]} */
const refSub = (m, h, b) => {
  const n = h.length;
  if (m === n) return b ? [] : [refMth(h)];
  const k = split(n);
  return m <= k ? [...refSub(m, h.slice(0, k), b), refMth(h.slice(k))] : [...refSub(m - k, h.slice(k), false), refMth(h.slice(0, k))];
};
const refLeaves = LEAVES.map(refLeaf);

async function buildLog(count = LEAVES.length) {
  const log = new MerkleLog();
  for (let i = 0; i < count; i++) {
    assert.equal(await log.append(LEAVES[i]), i);
  }
  return log;
}

/** Flip one hex digit of a 64-char hash. */
const flip = (/** @type {string} */ h) => (h[0] === "0" ? "1" : "0") + h.slice(1);

test("hashLeaf: 0x00 prefix, matches reference", async () => {
  assert.equal(await hashLeaf(new Uint8Array()), "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d");
  for (const l of LEAVES) assert.equal(await hashLeaf(l), refLeaf(l));
});

test("roots for sizes 1..8 match the RFC 6962 vectors", async () => {
  const log = await buildLog();
  for (let n = 1; n <= 8; n++) {
    assert.equal(await log.root(n), FIXTURE.roots[String(n)], `size ${n}`);
  }
  assert.equal(await log.root(8), "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328");
});

test("empty log root is SHA-256 of the empty string; size 0 proofs throw", async () => {
  const log = new MerkleLog();
  assert.equal(log.size, 0);
  assert.equal(await log.root(), EMPTY_ROOT);
  assert.equal(await log.root(0), EMPTY_ROOT);
  await assert.rejects(log.inclusionProof(0), RangeError);
  await assert.rejects(log.inclusionProof(0, 0), RangeError);
  await assert.rejects(log.consistencyProof(0, 0), RangeError);
});

test("inclusion proofs match the golden audit paths for sizes 1..8", async () => {
  const log = await buildLog();
  for (let n = 1; n <= 8; n++) {
    for (let i = 0; i < n; i++) {
      assert.deepEqual(await log.inclusionProof(i, n), FIXTURE.proofs[String(n)][i], `size ${n} index ${i}`);
    }
  }
});

test("every inclusionProof(i, n) verifies for n in 1..9, default size too", async () => {
  const log = await buildLog();
  for (let n = 1; n <= 9; n++) {
    const root = await log.root(n);
    assert.equal(root, refMth(refLeaves.slice(0, n)));
    for (let i = 0; i < n; i++) {
      const proof = await log.inclusionProof(i, n);
      assert.deepEqual(proof, (function path(m, h) {
        if (h.length === 1) return [];
        const k = split(h.length);
        return m < k ? [...path(m, h.slice(0, k)), refMth(h.slice(k))] : [...path(m - k, h.slice(k)), refMth(h.slice(0, k))];
      })(i, refLeaves.slice(0, n)));
      const leafHash = await hashLeaf(LEAVES[i]);
      assert.equal(await verifyInclusion({ leafHash, index: i, size: n, proof, root }), true, `n=${n} i=${i}`);
    }
  }
  const proof = await log.inclusionProof(4);
  assert.deepEqual(proof, await log.inclusionProof(4, 9));
});

test("verifyInclusion: tampered leaf, proof, root, index or size gives false", async () => {
  const log = await buildLog();
  const n = 7;
  const i = 3;
  const root = await log.root(n);
  const proof = await log.inclusionProof(i, n);
  const leafHash = await hashLeaf(LEAVES[i]);
  const ok = { leafHash, index: i, size: n, proof, root };
  assert.equal(await verifyInclusion(ok), true);
  assert.equal(await verifyInclusion({ ...ok, leafHash: flip(leafHash) }), false);
  assert.equal(await verifyInclusion({ ...ok, leafHash: await hashLeaf(LEAVES[4]) }), false);
  assert.equal(await verifyInclusion({ ...ok, root: flip(root) }), false);
  assert.equal(await verifyInclusion({ ...ok, root: await log.root(8) }), false);
  for (let p = 0; p < proof.length; p++) {
    const bad = proof.slice();
    bad[p] = flip(bad[p]);
    assert.equal(await verifyInclusion({ ...ok, proof: bad }), false, `proof[${p}]`);
  }
  assert.equal(await verifyInclusion({ ...ok, proof: [...proof].reverse() }), false);
  assert.equal(await verifyInclusion({ ...ok, index: 2 }), false);
  // PINNED: the proof does not authenticate `size`. Leaf 3 has the same path shape in sizes 7 and 8,
  // so the size-7 proof verifies at size 8 against the size-7 root. Callers must take size and root
  // together from a head whose signature verifyTreeHead accepted.
  assert.equal(await verifyInclusion({ ...ok, size: 8 }), true);
  // A proof for another size is rejected when the path shape differs (leaf 6 of 7 vs leaf 6 of 8).
  const proof6 = await log.inclusionProof(6, 7);
  const leaf6 = await hashLeaf(LEAVES[6]);
  assert.equal(await verifyInclusion({ leafHash: leaf6, index: 6, size: 8, proof: proof6, root }), false);
  assert.equal(await verifyInclusion({ leafHash: leaf6, index: 6, size: 7, proof: proof6, root }), true);
});

test("verifyInclusion: malformed input returns false and never throws", async () => {
  const log = await buildLog();
  const root = await log.root(5);
  const proof = await log.inclusionProof(2, 5);
  const leafHash = await hashLeaf(LEAVES[2]);
  const ok = { leafHash, index: 2, size: 5, proof, root };
  assert.equal(await verifyInclusion(ok), true);
  // bad hex: not hex, uppercase, odd length, wrong length
  assert.equal(await verifyInclusion({ ...ok, leafHash: "zz" + leafHash.slice(2) }), false);
  assert.equal(await verifyInclusion({ ...ok, leafHash: leafHash.toUpperCase() }), false);
  assert.equal(await verifyInclusion({ ...ok, leafHash: leafHash.slice(1) }), false);
  assert.equal(await verifyInclusion({ ...ok, root: root + "00" }), false);
  assert.equal(await verifyInclusion({ ...ok, root: "" }), false);
  assert.equal(await verifyInclusion({ ...ok, proof: [proof[0].slice(2), ...proof.slice(1)] }), false);
  assert.equal(await verifyInclusion({ ...ok, proof: ["xyz", ...proof.slice(1)] }), false);
  // proof of wrong length
  assert.equal(await verifyInclusion({ ...ok, proof: proof.slice(1) }), false);
  assert.equal(await verifyInclusion({ ...ok, proof: [...proof, proof[0]] }), false);
  assert.equal(await verifyInclusion({ ...ok, proof: [] }), false);
  // index >= size, size 0, negatives, non-integers
  assert.equal(await verifyInclusion({ ...ok, index: 5 }), false);
  assert.equal(await verifyInclusion({ ...ok, index: 99 }), false);
  assert.equal(await verifyInclusion({ ...ok, size: 0 }), false);
  assert.equal(await verifyInclusion({ ...ok, index: 0, size: 0, proof: [], root: EMPTY_ROOT }), false);
  assert.equal(await verifyInclusion({ ...ok, index: -1 }), false);
  assert.equal(await verifyInclusion({ ...ok, index: 1.5 }), false);
  assert.equal(await verifyInclusion({ ...ok, size: NaN }), false);
  // wrong types altogether
  assert.equal(await verifyInclusion(/** @type {any} */ ({ ...ok, proof: "nope" })), false);
  assert.equal(await verifyInclusion(/** @type {any} */ ({ ...ok, proof: [5] })), false);
  assert.equal(await verifyInclusion(/** @type {any} */ ({ ...ok, leafHash: null })), false);
  assert.equal(await verifyInclusion(/** @type {any} */ (null)), false);
  assert.equal(await verifyInclusion(/** @type {any} */ ({})), false);
});

test("single-leaf tree: empty proof verifies only against the leaf hash itself", async () => {
  const leafHash = await hashLeaf(LEAVES[0]);
  assert.equal(await verifyInclusion({ leafHash, index: 0, size: 1, proof: [], root: leafHash }), true);
  assert.equal(await verifyInclusion({ leafHash, index: 0, size: 1, proof: [], root: flip(leafHash) }), false);
});

test("consistencyProof(m, n) verifies for all 1 <= m <= n <= 9 and matches the reference", async () => {
  const log = await buildLog();
  for (let n = 1; n <= 9; n++) {
    const newRoot = await log.root(n);
    for (let m = 1; m <= n; m++) {
      const oldRoot = await log.root(m);
      const proof = await log.consistencyProof(m, n);
      assert.deepEqual(proof, refSub(m, refLeaves.slice(0, n), true), `m=${m} n=${n}`);
      assert.equal(await verifyConsistency({ oldSize: m, newSize: n, oldRoot, newRoot, proof }), true, `m=${m} n=${n}`);
    }
  }
});

test("verifyConsistency fails when newRoot, oldRoot or the proof is altered", async () => {
  const log = await buildLog();
  for (let n = 2; n <= 9; n++) {
    const newRoot = await log.root(n);
    for (let m = 1; m < n; m++) {
      const oldRoot = await log.root(m);
      const proof = await log.consistencyProof(m, n);
      const ok = { oldSize: m, newSize: n, oldRoot, newRoot, proof };
      assert.equal(await verifyConsistency({ ...ok, newRoot: flip(newRoot) }), false, `newRoot m=${m} n=${n}`);
      assert.equal(await verifyConsistency({ ...ok, oldRoot: flip(oldRoot) }), false, `oldRoot m=${m} n=${n}`);
      for (let p = 0; p < proof.length; p++) {
        const bad = proof.slice();
        bad[p] = flip(bad[p]);
        assert.equal(await verifyConsistency({ ...ok, proof: bad }), false, `proof[${p}] m=${m} n=${n}`);
      }
      assert.equal(await verifyConsistency({ ...ok, proof: proof.slice(1) }), false);
      assert.equal(await verifyConsistency({ ...ok, proof: [...proof, newRoot] }), false);
    }
  }
});

test("verifyConsistency: equal sizes need an empty proof and equal roots; malformed input is false", async () => {
  const log = await buildLog();
  const r5 = await log.root(5);
  const r7 = await log.root(7);
  const proof = await log.consistencyProof(5, 7);
  const ok = { oldSize: 5, newSize: 7, oldRoot: r5, newRoot: r7, proof };
  assert.equal(await verifyConsistency(ok), true);
  assert.equal(await verifyConsistency({ oldSize: 5, newSize: 5, oldRoot: r5, newRoot: r5, proof: [] }), true);
  assert.equal(await verifyConsistency({ oldSize: 5, newSize: 5, oldRoot: r5, newRoot: r7, proof: [] }), false);
  assert.equal(await verifyConsistency({ oldSize: 5, newSize: 5, oldRoot: r5, newRoot: r5, proof: [r5] }), false);
  // sizes
  assert.equal(await verifyConsistency({ ...ok, oldSize: 0 }), false);
  assert.equal(await verifyConsistency({ ...ok, oldSize: 8 }), false);
  assert.equal(await verifyConsistency({ ...ok, newSize: 0, oldSize: 0 }), false);
  assert.equal(await verifyConsistency({ ...ok, oldSize: -1 }), false);
  assert.equal(await verifyConsistency({ ...ok, newSize: 7.5 }), false);
  // bad hex and wrong lengths
  assert.equal(await verifyConsistency({ ...ok, oldRoot: "nothex" }), false);
  assert.equal(await verifyConsistency({ ...ok, newRoot: r7.slice(2) }), false);
  assert.equal(await verifyConsistency({ ...ok, proof: [proof[0].toUpperCase(), ...proof.slice(1)] }), false);
  assert.equal(await verifyConsistency({ ...ok, proof: [proof[0].slice(1), ...proof.slice(1)] }), false);
  assert.equal(await verifyConsistency({ ...ok, proof: [] }), false);
  assert.equal(await verifyConsistency(/** @type {any} */ ({ ...ok, proof: null })), false);
  assert.equal(await verifyConsistency(/** @type {any} */ (undefined)), false);
});

test("append-only: a root rewritten at the same size is not consistent with an older head", async () => {
  const log = await buildLog(6);
  const forked = new MerkleLog();
  for (let i = 0; i < 7; i++) await forked.append(i === 2 ? new Uint8Array([0xff]) : LEAVES[i]);
  const oldRoot = await log.root(6);
  const forkedRoot = await forked.root(7);
  const proof = await forked.consistencyProof(6, 7);
  assert.equal(await verifyConsistency({ oldSize: 6, newSize: 7, oldRoot, newRoot: forkedRoot, proof }), false);
});

test("RangeError for out-of-range arguments", async () => {
  const log = await buildLog(5);
  await assert.rejects(log.root(6), RangeError);
  await assert.rejects(log.root(-1), RangeError);
  await assert.rejects(log.root(1.5), RangeError);
  await assert.rejects(log.inclusionProof(5), RangeError);
  await assert.rejects(log.inclusionProof(5, 5), RangeError);
  await assert.rejects(log.inclusionProof(0, 6), RangeError);
  await assert.rejects(log.inclusionProof(3, 3), RangeError);
  await assert.rejects(log.inclusionProof(-1), RangeError);
  await assert.rejects(log.inclusionProof(0, 0), RangeError);
  await assert.rejects(log.consistencyProof(0, 3), RangeError);
  await assert.rejects(log.consistencyProof(3, 2), RangeError);
  await assert.rejects(log.consistencyProof(2, 6), RangeError);
  await assert.rejects(log.consistencyProof(1, 2.5), RangeError);
  // in range still works
  assert.deepEqual(await log.consistencyProof(5, 5), []);
});

test("constructor rebuilds from persisted leaf hashes and keeps appending", async () => {
  const first = await buildLog(5);
  const persisted = first.leafHashes();
  assert.equal(persisted.length, 5);
  assert.equal(persisted[0], await hashLeaf(LEAVES[0]));
  const rebuilt = new MerkleLog(persisted);
  assert.equal(rebuilt.size, 5);
  assert.equal(await rebuilt.root(), await first.root());
  assert.equal(await rebuilt.append(LEAVES[5]), 5);
  assert.equal(await rebuilt.root(6), FIXTURE.roots["6"]);
  // Persisted state is copied, not aliased.
  persisted.push("00".repeat(32));
  assert.equal(rebuilt.size, 6);
  assert.equal(first.size, 5);
  assert.throws(() => new MerkleLog(["abc"]), TypeError);
  assert.throws(() => new MerkleLog(["Z".repeat(64)]), TypeError);
  assert.throws(() => new MerkleLog(/** @type {any} */ ("nope")), TypeError);
});

test("append returns sequential indices even when calls overlap", async () => {
  const log = new MerkleLog();
  const idx = await Promise.all(LEAVES.map((l) => log.append(l)));
  assert.deepEqual(idx.slice().sort((a, b) => a - b), LEAVES.map((_, i) => i));
  assert.equal(log.size, LEAVES.length);
  assert.equal(await log.root(), refMth(log.leafHashes()));
});

test("a larger tree stays consistent with the reference (n = 40)", async () => {
  const log = new MerkleLog();
  const hashes = [];
  for (let i = 0; i < 40; i++) {
    const data = new Uint8Array([i, i >> 1, 7]);
    await log.append(data);
    hashes.push(refLeaf(data));
  }
  for (const n of [1, 16, 17, 31, 32, 33, 40]) {
    assert.equal(await log.root(n), refMth(hashes.slice(0, n)), `root ${n}`);
  }
  const root = await log.root();
  for (const i of [0, 15, 16, 31, 32, 39]) {
    const proof = await log.inclusionProof(i);
    assert.equal(await verifyInclusion({ leafHash: hashes[i], index: i, size: 40, proof, root }), true);
  }
  for (const m of [1, 7, 16, 17, 32, 39]) {
    const proof = await log.consistencyProof(m, 40);
    assert.deepEqual(proof, refSub(m, hashes, true));
    assert.equal(await verifyConsistency({ oldSize: m, newSize: 40, oldRoot: await log.root(m), newRoot: root, proof }), true);
  }
});
