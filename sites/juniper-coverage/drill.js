// The capacity drill: a made-up test organization that signs more hours than it can host, so a visitor can
// see the capacity check refuse it. Everything is built here, in the browser, with throwaway keys and
// drill-only anchors, and checked by the same verifier as a scanned statement. It asks the network for
// nothing, and nothing from it is ever used for a scanned statement: the page's own check reads only
// Juniper's pinned list, which does not hold this organization.
//
// What it shows: the organization signs a total of 80 hours, and its published log holds two statements of
// 80. The verifier adds up the log (160), which is over the 100 that test vouchers say it can host.
//
// Browser-safe: ledger modules and web-standard APIs only.

import { ANCHORS_VERSION, createVerifyContext, vouchersFor } from "./ledger/anchors.js";
import { attestationLeaf, issueAttestation, subjectCommitment } from "./ledger/attest.js";
import { signVoucher } from "./ledger/binding.js";
import { b64u, generateKeyPair } from "./ledger/crypto.js";
import { MerkleLog, hashLeaf } from "./ledger/merkle.js";
import { ENTRIES_PATH, signPublishedLog } from "./ledger/published-log.js";
import { signTreeHead } from "./ledger/sth.js";
import { describeClaim } from "./ledger/verdict-view.js";
import { verifyBundle } from "./ledger/verify.js";

/** The made-up organization and its figures. `.invalid` is a name that can never resolve. */
export const DRILL = Object.freeze({
  origin: "https://drill.invalid",
  network: "drill_test_pantry",
  name: "Drill Test Pantry (made up for this drill)",
  ein: "99-9000001",
  logId: "ohl-drill",
  month: "2026-10",
  capacity: 100,
  hoursEach: 80,
  caseRef: "DRILL-CASE-0001",
});

const SIGNERS = ["drill-signer-one", "drill-signer-two"];
const HOUR = 3_600_000;

/**
 * Build the test organization, sign its statements and verify the last one.
 *
 * @param {{ now: Date, statements?: number }} options - The time to judge dates against, and how many statements it signs (default 2; with 1 it stays within capacity).
 * @returns {Promise<{ verdict: import("./ledger/verify.js").Verdict, claim: import("./ledger/verdict-view.js").ClaimRow[], facts: { capacity: number, signedTotal: number, loggedTotal: number, statements: number, hoursEach: number }, bundle: any, salt: string, anchors: any }>} The verdict and what was built.
 */
export async function runCapacityDrill({ now, statements = 2 }) {
  const issuer = await generateKeyPair();
  const signers = await Promise.all(SIGNERS.map(() => generateKeyPair()));
  const window = { issued_at: new Date(now.getTime() - HOUR).toISOString(), expires_at: new Date(now.getTime() + 24 * HOUR).toISOString() };
  const voucher = { v: /** @type {const} */ ("voucher.v1"), issuer_origin: DRILL.origin, issuer_network: DRILL.network, ein: DRILL.ein, ...window };
  const vouchers = [
    await signVoucher(signers[0].privateJwk, { ...voucher, kind: "binding", signer: SIGNERS[0] }),
    await signVoucher(signers[1].privateJwk, { ...voucher, kind: "binding", signer: SIGNERS[1] }),
    await signVoucher(signers[0].privateJwk, { ...voucher, kind: "capacity", signer: SIGNERS[0], capacity_by_period: { [DRILL.month]: DRILL.capacity } }),
  ];
  const anchors = {
    v: ANCHORS_VERSION,
    _note: "DRILL anchors: a made-up test organization built in the browser. They are never Juniper's list.",
    profile: "drill",
    juniper_origin: "https://juniper.drill.invalid",
    program_period: { start: "2026-10-01", end: "2026-10-31" },
    max_hours_per_period: 160,
    pinned: Object.fromEntries(SIGNERS.map((id, i) => [id, { name: `Test signer ${i + 1} (made up)`, publicJwk: signers[i].publicJwk }])),
    bmf: { [DRILL.ein]: { name: DRILL.name, status: "active" } },
    issuers: [{ origin: DRILL.origin, network: DRILL.network, base_path: "", ein: DRILL.ein, name: DRILL.name, kind: "hours", vouchers }],
    umbrellas: [],
  };

  const salt = b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const log = new MerkleLog();
  /** @type {import("./ledger/published-log.js").LogEntry[]} */
  const entries = [];
  /** @type {{ attestation: any, sig: string }} */
  let last = { attestation: null, sig: "" };
  for (let i = 0; i < statements; i++) {
    last = await issueAttestation({
      privateJwk: issuer.privateJwk,
      claim: {
        issuer_origin: DRILL.origin,
        issuer_network: DRILL.network,
        ein: DRILL.ein,
        subject_commitment: await subjectCommitment(DRILL.caseRef, salt),
        kind: "hours",
        activity_type: "food_bank",
        period: { start: `${DRILL.month}-01`, end: `${DRILL.month}-31` },
        hours: DRILL.hoursEach,
        point_of_contact: { name: "Nobody (drill)", phone: "555-0100" },
        issued_at: now.toISOString(),
        nonce: b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16))),
      },
    });
    const leaf = attestationLeaf(last.attestation, last.sig);
    await log.append(leaf);
    entries.push({ leaf_hash: await hashLeaf(leaf), month: DRILL.month, hours: DRILL.hoursEach, supersedes: null });
  }

  // The lie the drill is about: whatever the log holds, the organization signs one statement's hours as the total.
  const sth = await signTreeHead(issuer.privateJwk, {
    log_id: DRILL.logId,
    size: log.size,
    root: await log.root(),
    ts: now.toISOString(),
    totals_by_period: { [DRILL.month]: DRILL.hoursEach },
    capacity_by_period: { [DRILL.month]: DRILL.capacity },
  });
  const documents = new Map([
    [`${DRILL.origin}/.well-known/attest-keys.json`, { v: "attest-keys.v1", issuer_origin: DRILL.origin, issuer_network: DRILL.network, ein: DRILL.ein, publicJwk: issuer.publicJwk }],
    [`${DRILL.origin}${ENTRIES_PATH}`, await signPublishedLog(issuer.privateJwk, { sth, entries })],
  ]);
  const bundle = {
    attestation: last.attestation,
    sig: last.sig,
    log: { log_id: DRILL.logId, leaf_index: log.size - 1, size: log.size, proof: await log.inclusionProof(log.size - 1, log.size), sth },
    vouchers: vouchersFor(anchors, DRILL.origin, DRILL.network),
  };
  const ctx = createVerifyContext({
    anchors,
    now,
    fetchJson: async (url) => {
      const doc = documents.get(url);
      if (doc === undefined) {
        throw new Error("not part of the drill");
      }
      return structuredClone(doc);
    },
  });
  return {
    verdict: await verifyBundle(bundle, ctx),
    claim: describeClaim(last.attestation, DRILL.name),
    facts: { capacity: DRILL.capacity, signedTotal: DRILL.hoursEach, loggedTotal: DRILL.hoursEach * statements, statements, hoursEach: DRILL.hoursEach },
    bundle,
    salt,
    anchors,
  };
}
