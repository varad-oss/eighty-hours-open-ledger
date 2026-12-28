// A counterfeit statement for tests and for the page's "try a counterfeit" example: a well-formed
// signed statement from a website that Juniper does not recognize (no registration, no vouchers),
// claiming 120 hours, with a log of its own. Everything is made up and the key is thrown away.
//
// Run `node tests/make-example.mjs` to write examples/counterfeit-statement.json.

import { issueAttestation, attestationLeaf, subjectCommitment } from "@ohl/ledger/attest";
import { b64u, generateKeyPair } from "@ohl/ledger/crypto";
import { MerkleLog } from "@ohl/ledger/merkle";
import { signTreeHead } from "@ohl/ledger/sth";

/**
 * @param {{ caseRef?: string, salt?: string, hours?: number, nonce?: string, period?: { start: string, end: string } }} [options] - What to claim.
 * @returns {Promise<{ attestation: any, sig: string, log: any }>} A bundle without vouchers.
 */
export async function makeCounterfeit({ caseRef = "JNP-2026-0041873", salt = "AQIDBAUGBwgJCgsMDQ4PEA", hours = 120, nonce, period = { start: "2026-10-01", end: "2026-10-31" } } = {}) {
  const { publicJwk: _public, privateJwk } = await generateKeyPair();
  const { attestation, sig } = await issueAttestation({
    privateJwk,
    claim: {
      issuer_origin: "http://127.0.0.1:8085",
      issuer_network: "helping_hands",
      ein: "99-1000009",
      subject_commitment: await subjectCommitment(caseRef, salt),
      kind: "hours",
      activity_type: "food_bank",
      period,
      hours,
      point_of_contact: { name: "Pat Example", phone: "555-0100" },
      issued_at: "2026-11-02T09:00:00Z",
      nonce: nonce ?? b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16))),
    },
  });
  const log = new MerkleLog();
  const leaf = await log.append(attestationLeaf(attestation, sig));
  const head = { log_id: "helping-hands", size: log.size, root: await log.root(), ts: "2026-11-02T10:00:00.000Z", totals_by_period: { "2026-10": hours }, capacity_by_period: { "2026-10": 40 } };
  return { attestation, sig, log: { log_id: "helping-hands", leaf_index: leaf, size: log.size, proof: await log.inclusionProof(leaf, log.size), sth: await signTreeHead(privateJwk, head) } };
}
