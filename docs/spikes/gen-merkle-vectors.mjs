// THROWAWAY (day-one spike). Computes RFC 6962 Merkle tree vectors with Node's crypto
// so the vectors hard-coded in ed25519.html can be cross-checked. Never imported by product code.
import { createHash, verify, createPublicKey } from "node:crypto";

const sha = (...bufs) => createHash("sha256").update(Buffer.concat(bufs)).digest();
const leafHash = (data) => sha(Buffer.from([0]), data);
const nodeHash = (l, r) => sha(Buffer.from([1]), l, r);
// Largest power of two strictly less than n (RFC 6962 section 2.1).
const split = (n) => { let k = 1; while (k * 2 < n) k *= 2; return k; };
export function mth(leaves) {
  if (leaves.length === 0) return sha();
  if (leaves.length === 1) return leafHash(leaves[0]);
  const k = split(leaves.length);
  return nodeHash(mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}
// Audit path PATH(m, D[n]) per RFC 6962 section 2.1.1.
export function path(m, leaves) {
  const n = leaves.length;
  if (n === 1) return [];
  const k = split(n);
  return m < k ? [...path(m, leaves.slice(0, k)), mth(leaves.slice(k))]
                : [...path(m - k, leaves.slice(k)), mth(leaves.slice(0, k))];
}

// The 8 leaves of the Certificate Transparency reference test tree (google/certificate-transparency).
export const LEAVES = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"]
  .map((h) => Buffer.from(h, "hex"));

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = { leaves: LEAVES.map((l) => l.toString("hex")), roots: {}, proofs: {} };
  for (const size of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const set = LEAVES.slice(0, size);
    out.roots[size] = mth(set).toString("hex");
    out.proofs[size] = set.map((_, i) => path(i, set).map((h) => h.toString("hex")));
  }
  console.log(JSON.stringify(out, null, 1));
  // Sanity against two values published in the CT reference tests.
  console.error("empty-tree root (RFC 6962 SHA-256 of ''):", sha().toString("hex"));
  console.error("root[1] (leaf '') expected 6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d:", out.roots[1]);
  console.error("root[7] expected ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c:", out.roots[7]);
  console.error("root[8] expected 5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328:", out.roots[8]);
}
