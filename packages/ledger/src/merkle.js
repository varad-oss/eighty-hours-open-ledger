// Append-only Merkle transparency log (RFC 6962 / RFC 9162 hashing) with inclusion and
// consistency proofs.
//
// Hashing: leaf = SHA-256(0x00 || data), node = SHA-256(0x01 || left || right), and the root of an
// empty tree is SHA-256 of the empty string. Every hash in the public API is 64 lowercase hex
// characters. The verifiers follow the iterative algorithms of RFC 9162 sections 2.1.3.2 and
// 2.1.4.2 and take the tree size as an argument (the caller gets it from a verified signed tree
// head). They return false for anything malformed and never throw.
//
// Sizes and indexes are limited to 2^31 - 1 because the verifiers use 32-bit shifts.
//
// Browser-safe: only globalThis.crypto (through crypto.js) and TextEncoder are used.

import { sha256Bytes } from "./crypto.js";

/** Largest tree size or index the verifiers accept (they use 32-bit shifts). */
export const MAX_TREE_SIZE = 0x7fffffff;
const HASH_HEX = /^[0-9a-f]{64}$/;

/**
 * @param {Uint8Array} bytes - The bytes to encode.
 * @returns {string} Lowercase hex.
 */
function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {string} hex - 64 lowercase hex characters (already validated).
 * @returns {Uint8Array} The 32 bytes.
 */
function fromHex(hex) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * @param {unknown} value - The value to test.
 * @returns {value is string} True for a 64-character lowercase hex string.
 */
function isHash(value) {
  return typeof value === "string" && HASH_HEX.test(value);
}

/**
 * @param {unknown} value - The value to test.
 * @param {number} min - The smallest allowed value.
 * @returns {value is number} True for an integer in [min, 2^31 - 1].
 */
function isSize(value, min) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= MAX_TREE_SIZE;
}

/**
 * Hash two child hashes into their parent.
 *
 * @param {Uint8Array} left - The left child (32 bytes).
 * @param {Uint8Array} right - The right child (32 bytes).
 * @returns {Promise<Uint8Array>} SHA-256(0x01 || left || right).
 */
function hashChildren(left, right) {
  const buf = new Uint8Array(65);
  buf[0] = 1;
  buf.set(left, 1);
  buf.set(right, 33);
  return sha256Bytes(buf);
}

/**
 * Compute a leaf hash.
 *
 * @param {Uint8Array} data - The leaf data.
 * @returns {Promise<string>} SHA-256(0x00 || data) as lowercase hex.
 */
export async function hashLeaf(data) {
  const buf = new Uint8Array(data.length + 1);
  buf.set(data, 1);
  return toHex(await sha256Bytes(buf));
}

/**
 * The largest power of two strictly less than n (n >= 2).
 *
 * @param {number} n - The number of leaves.
 * @returns {number} The size of the left subtree.
 */
function split(n) {
  let k = 1;
  while (k * 2 < n) {
    k *= 2;
  }
  return k;
}

/** An append-only Merkle tree over leaf hashes. */
export class MerkleLog {
  /** @type {Uint8Array[]} */
  #leaves = [];

  /** Memoised subtree hashes by "lo:hi". Leaves only ever grow, so an entry never goes stale. @type {Map<string, Uint8Array>} */
  #memo = new Map();

  /**
   * @param {string[]} [leafHashes] - Persisted leaf hashes (lowercase hex), oldest first. Throws TypeError if malformed.
   */
  constructor(leafHashes = []) {
    if (!Array.isArray(leafHashes) || !leafHashes.every(isHash)) {
      throw new TypeError("MerkleLog: leafHashes must be an array of 64-character lowercase hex strings");
    }
    this.#leaves = leafHashes.map(fromHex);
  }

  /**
   * @returns {number} The number of leaves.
   */
  get size() {
    return this.#leaves.length;
  }

  /**
   * The leaf hashes, for persisting and rebuilding with the constructor.
   *
   * @returns {string[]} A copy of the leaf hashes as lowercase hex.
   */
  leafHashes() {
    return this.#leaves.map(toHex);
  }

  /**
   * Append a leaf.
   *
   * @param {Uint8Array} leaf - The leaf data (it is hashed with the 0x00 prefix).
   * @returns {Promise<number>} The index of the new leaf.
   */
  async append(leaf) {
    const hash = fromHex(await hashLeaf(leaf));
    this.#leaves.push(hash);
    return this.#leaves.length - 1;
  }

  /**
   * Hash of the subtree over leaves [lo, hi), the RFC 6962 MTH of that range.
   *
   * @param {number} lo - First leaf index.
   * @param {number} hi - One past the last leaf index.
   * @returns {Promise<Uint8Array>} The subtree hash.
   */
  async #range(lo, hi) {
    const n = hi - lo;
    if (n === 0) {
      return sha256Bytes(new Uint8Array());
    }
    if (n === 1) {
      return this.#leaves[lo];
    }
    const key = `${lo}:${hi}`;
    let hash = this.#memo.get(key);
    if (!hash) {
      const k = split(n);
      hash = await hashChildren(await this.#range(lo, lo + k), await this.#range(lo + k, hi));
      this.#memo.set(key, hash);
    }
    return hash;
  }

  /**
   * @param {number | undefined} size - A requested tree size, or undefined for the current one.
   * @param {number} min - The smallest allowed size.
   * @returns {number} The size to use. Throws RangeError when not an integer in [min, this.size].
   */
  #checkSize(size, min) {
    const n = size ?? this.#leaves.length;
    if (!isSize(n, min) || n > this.#leaves.length) {
      throw new RangeError(`size ${String(size)} is out of range (log has ${this.#leaves.length} leaves)`);
    }
    return n;
  }

  /**
   * The Merkle root of the first `size` leaves.
   *
   * @param {number} [size] - Tree size, 0..this.size. Defaults to the current size.
   * @returns {Promise<string>} The root as lowercase hex (SHA-256 of "" for size 0).
   */
  async root(size) {
    return toHex(await this.#range(0, this.#checkSize(size, 0)));
  }

  /**
   * The audit path for a leaf (RFC 9162 section 2.1.3.1), deepest sibling first.
   *
   * @param {number} index - Leaf index, 0 <= index < size.
   * @param {number} [size] - Tree size, 1..this.size. Defaults to the current size.
   * @returns {Promise<string[]>} Sibling hashes as lowercase hex.
   */
  async inclusionProof(index, size) {
    const n = this.#checkSize(size, 1);
    if (!isSize(index, 0) || index >= n) {
      throw new RangeError(`index ${String(index)} is out of range for size ${n}`);
    }
    /** @type {Uint8Array[]} */
    const path = [];
    let lo = 0;
    let hi = n;
    while (hi - lo > 1) {
      const k = split(hi - lo);
      if (index < lo + k) {
        path.push(await this.#range(lo + k, hi));
        hi = lo + k;
      } else {
        path.push(await this.#range(lo, lo + k));
        lo += k;
      }
    }
    return path.reverse().map(toHex);
  }

  /**
   * The consistency proof between two sizes (RFC 9162 section 2.1.4.1).
   *
   * @param {number} oldSize - The earlier size, 1 <= oldSize <= newSize.
   * @param {number} newSize - The later size, at most this.size.
   * @returns {Promise<string[]>} The proof hashes as lowercase hex (empty when the sizes are equal).
   */
  async consistencyProof(oldSize, newSize) {
    const n = this.#checkSize(newSize, 1);
    if (!isSize(oldSize, 1) || oldSize > n) {
      throw new RangeError(`oldSize ${String(oldSize)} is out of range for newSize ${n}`);
    }
    /** @type {Uint8Array[]} */
    const path = [];
    let m = oldSize;
    let lo = 0;
    let hi = n;
    let complete = true; // RFC "b": the old tree is still a complete subtree of the current range
    while (m !== hi - lo) {
      const k = split(hi - lo);
      if (m <= k) {
        path.push(await this.#range(lo + k, hi));
        hi = lo + k;
      } else {
        path.push(await this.#range(lo, lo + k));
        m -= k;
        lo += k;
        complete = false;
      }
    }
    if (!complete) {
      path.push(await this.#range(lo, hi));
    }
    return path.reverse().map(toHex);
  }
}

/**
 * Verify that a leaf is in the tree of a given size and root (RFC 9162 section 2.1.3.2).
 *
 * @remarks
 * WARNING: the proof does NOT authenticate `size`. A proof for leaf i of size n also verifies at any
 * other size n' where leaf i has the same path shape (for example leaf 3 with a size-7 proof
 * verifies at size 8 against the size-7 root). `size` and `root` must therefore be taken together
 * from a tree head whose signature `verifyTreeHead` accepted, never from an unauthenticated
 * receipt or bundle.
 *
 * @param {{ leafHash: string, index: number, size: number, proof: string[], root: string }} args - The claim. Hashes are lowercase hex. `size` and `root` must come together from a head that `verifyTreeHead` accepted; the proof does not authenticate `size`.
 * @returns {Promise<boolean>} True only for a valid proof. False for any mismatch or malformed input; never throws.
 */
export async function verifyInclusion(args) {
  try {
    const { leafHash, index, size, proof, root } = args;
    if (!isHash(leafHash) || !isHash(root) || !isSize(size, 1) || !isSize(index, 0) || index >= size) {
      return false;
    }
    if (!Array.isArray(proof) || !proof.every(isHash)) {
      return false;
    }
    let fn = index;
    let sn = size - 1;
    let r = fromHex(leafHash);
    for (const p of proof) {
      if (sn === 0) {
        return false;
      }
      const sibling = fromHex(p);
      if (fn & 1 || fn === sn) {
        r = await hashChildren(sibling, r);
        if (!(fn & 1)) {
          while (!(fn & 1) && fn !== 0) {
            fn >>= 1;
            sn >>= 1;
          }
        }
      } else {
        r = await hashChildren(r, sibling);
      }
      fn >>= 1;
      sn >>= 1;
    }
    return sn === 0 && toHex(r) === root;
  } catch {
    return false;
  }
}

/**
 * Verify that the tree of `newSize` extends the tree of `oldSize` (RFC 9162 section 2.1.4.2).
 *
 * @remarks
 * WARNING: the proof does NOT authenticate `oldSize` or `newSize`. Each size and its root must be
 * taken together from a tree head whose signature `verifyTreeHead` accepted, never from an
 * unauthenticated receipt or bundle.
 *
 * @param {{ oldSize: number, newSize: number, oldRoot: string, newRoot: string, proof: string[] }} args - The claim. Hashes are lowercase hex; oldSize must be at least 1. Each size and its root must come together from a head that `verifyTreeHead` accepted; the proof does not authenticate the sizes.
 * @returns {Promise<boolean>} True only for a valid proof. False for any mismatch or malformed input; never throws.
 */
export async function verifyConsistency(args) {
  try {
    const { oldSize, newSize, oldRoot, newRoot, proof } = args;
    if (!isSize(oldSize, 1) || !isSize(newSize, 1) || oldSize > newSize || !isHash(oldRoot) || !isHash(newRoot)) {
      return false;
    }
    if (!Array.isArray(proof) || !proof.every(isHash)) {
      return false;
    }
    if (oldSize === newSize) {
      return proof.length === 0 && oldRoot === newRoot;
    }
    const path = proof.map(fromHex);
    if ((oldSize & (oldSize - 1)) === 0) {
      path.unshift(fromHex(oldRoot));
    }
    if (path.length === 0) {
      return false;
    }
    let fn = oldSize - 1;
    let sn = newSize - 1;
    while (fn & 1) {
      fn >>= 1;
      sn >>= 1;
    }
    let fr = path[0];
    let sr = path[0];
    for (let i = 1; i < path.length; i++) {
      if (sn === 0) {
        return false;
      }
      const c = path[i];
      if (fn & 1 || fn === sn) {
        fr = await hashChildren(c, fr);
        sr = await hashChildren(c, sr);
        if (!(fn & 1)) {
          while (!(fn & 1) && fn !== 0) {
            fn >>= 1;
            sn >>= 1;
          }
        }
      } else {
        sr = await hashChildren(sr, c);
      }
      fn >>= 1;
      sn >>= 1;
    }
    return toHex(fr) === oldRoot && toHex(sr) === newRoot && sn === 0;
  } catch {
    return false;
  }
}
