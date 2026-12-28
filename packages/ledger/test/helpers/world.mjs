// A fictional world for verifier tests: pinned signers, a registry snapshot, three sibling pantries
// of one umbrella network, and a way to build complete bundles (attestation, signed log head,
// inclusion proof, vouchers) with the log their issuer publishes. Keys are generated at runtime;
// nothing here is real data.

import { readFile } from "node:fs/promises";
import { b64u, generateKeyPair } from "../../src/crypto.js";
import { issueAttestation, attestationLeaf, subjectCommitment } from "../../src/attest.js";
import { signVoucher } from "../../src/binding.js";
import { MerkleLog, hashLeaf } from "../../src/merkle.js";
import { signTreeHead } from "../../src/sth.js";
import { signPublishedLog } from "../../src/published-log.js";

export const NOW = new Date("2026-11-19T12:00:00Z");
export const MONTH = "2026-11";
export const PROGRAM_PERIOD = { start: "2026-11-01", end: "2026-11-30" };
export const UMBRELLA_ORIGIN = "https://network.tri-river.example";
export const DEFAULT_NETWORK = "Tri-River Food Network (fictional)";

const { orgs: BMF } = JSON.parse(await readFile(new URL("../fixtures/fictional-bmf.json", import.meta.url), "utf8"));
const SIGNER_IDS = ["tri-river-food", "state-coverage-office", "primary-care-association"];
const ISSUERS = {
  northgate: { origin: "https://northgate.tri-river.example", ein: "99-0000001" },
  riverside: { origin: "https://riverside.tri-river.example", ein: "99-0000002" },
  riverbend: { origin: "https://riverbend.tri-river.example", ein: "99-0000004" },
  // Two pantries hosted on ONE origin: only the network tells them apart.
  hostedA: { origin: "https://hosted.tri-river.example", ein: "99-0000001", network: "hosted_a" },
  hostedB: { origin: "https://hosted.tri-river.example", ein: "99-0000002", network: "hosted_b" },
};

let counter = 0;
/** @returns {string} A fresh valid nonce (16 bytes, base64url). */
export function freshNonce() {
  counter += 1;
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, counter);
  bytes.fill(0xa5, 4);
  return b64u.encode(bytes);
}

/**
 * Build the world. Call once per test file.
 *
 * @returns {Promise<any>} The world: `now`, `bmf`, `pinned`, `signers`, `issuers`, `programPeriod`,
 *   `ctx(over)`, `bundle(issuerName, opts)` and `vouchers(issuerName, opts)`.
 */
export async function buildWorld() {
  const signers = {};
  for (const id of SIGNER_IDS) {
    signers[id] = await generateKeyPair();
  }
  const pinned = Object.fromEntries(SIGNER_IDS.map((id) => [id, { publicJwk: signers[id].publicJwk }]));
  const issuers = {};
  for (const [name, info] of Object.entries(ISSUERS)) {
    issuers[name] = { name, ...info, ...(await generateKeyPair()) };
  }
  const byIdentity = Object.fromEntries(Object.values(issuers).map((i) => [`${i.origin}|${i.network ?? DEFAULT_NETWORK}`, i]));
  const salt = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => i + 1));
  /** The published log of each bundle, by its attestation, and each issuer's latest. */
  const publishedFor = new WeakMap();
  const latest = new Map();

  /**
   * Two binding vouchers and one capacity voucher for an issuer.
   *
   * @param {string} name - Issuer name.
   * @param {{ capacity?: number, umbrella?: string | null, month?: string, capacitySigner?: string, network?: string }} [opts] - Capacity per month, optional umbrella origin, the pinned signer of the capacity voucher and an optional `issuer_network` to put on every voucher.
   * @returns {Promise<any[]>} The signed vouchers.
   */
  async function vouchers(name, { capacity = 100, umbrella = UMBRELLA_ORIGIN, month = MONTH, capacitySigner = "tri-river-food", network } = {}) {
    const issuer = issuers[name];
    const base = { v: "voucher.v1", issuer_origin: issuer.origin, ein: issuer.ein, issued_at: "2026-10-01T00:00:00Z", expires_at: "2027-10-01T00:00:00Z" };
    if (network) {
      base.issuer_network = network;
    }
    const cap = { ...base, kind: "capacity", signer: capacitySigner, capacity_by_period: { [month]: capacity } };
    if (umbrella) {
      cap.umbrella_origin = umbrella;
    }
    return [
      await signVoucher(signers["tri-river-food"].privateJwk, { ...base, kind: "binding", signer: "tri-river-food" }),
      await signVoucher(signers["state-coverage-office"].privateJwk, { ...base, kind: "binding", signer: "state-coverage-office" }),
      await signVoucher(signers[capacitySigner].privateJwk, cap),
    ];
  }

  /**
   * A complete bundle for a freshly built log of the issuer.
   *
   * @param {string} name - Issuer name.
   * @param {object} [opts] - Overrides.
   * @param {Record<string, unknown>} [opts.claim] - Fields merged over the default hours claim; an undefined value removes the field.
   * @param {number} [opts.totals] - The head's total for the attestation's month (default 30, or the hours when more). The log's other entries make up the difference; a total below the hours is one the issuer understates.
   * @param {number} [opts.capacity] - Vouched capacity (default 100).
   * @param {string | null} [opts.umbrella] - Umbrella origin on the capacity voucher (default the umbrella; null for none).
   * @param {any[]} [opts.vouchers] - Replaces the default vouchers.
   * @param {any} [opts.sthKey] - Private JWK that signs the head instead of the issuer's.
   * @param {boolean} [opts.omitLeaf] - Do not append the attestation; the bundle then points at another leaf.
   * @param {string} [opts.capacitySigner] - Pinned signer of the capacity voucher (default tri-river-food).
   * @param {string} [opts.logId] - The head's log_id.
   * @param {string} [opts.voucherNetwork] - `issuer_network` to put on the default vouchers.
   * @param {any} [opts.signKey] - Private JWK that signs the attestation instead of the issuer's.
   * @returns {Promise<any>} The bundle.
   */
  async function bundle(name, opts = {}) {
    const issuer = issuers[name];
    const claim = {
      issuer_origin: issuer.origin,
      issuer_network: issuer.network ?? DEFAULT_NETWORK,
      ein: issuer.ein,
      subject_commitment: await subjectCommitment("CASE-0001", salt),
      kind: "hours",
      activity_type: "food_bank",
      period: { start: "2026-11-01", end: "2026-11-15" },
      hours: 20,
      point_of_contact: { name: "Pat Example", phone: "555-0100" },
      issued_at: "2026-11-16T09:00:00Z",
      nonce: freshNonce(),
      ...opts.claim,
    };
    for (const key of Object.keys(claim)) {
      if (claim[key] === undefined) {
        delete claim[key];
      }
    }
    const { attestation, sig } = await issueAttestation({ privateJwk: opts.signKey ?? issuer.privateJwk, claim });
    const month = attestation.period.start.slice(0, 7);
    const hours = attestation.kind === "hours" ? attestation.hours : 0;
    const totals = opts.totals ?? Math.max(30, hours);
    const log = new MerkleLog();
    /** @type {Array<{ leaf_hash: string, month: string, hours: number, supersedes: number | null }>} */
    const entries = [];
    const append = async (data, credited, supersedes = null) => {
      const index = await log.append(data);
      entries.push({ leaf_hash: log.leafHashes()[index], month, hours: credited, supersedes });
      return index;
    };
    for (let i = 0; i < 3; i++) {
      await append(new TextEncoder().encode(`filler-${name}-${i}`), i === 0 ? Math.max(0, totals - hours) : 0);
    }
    const leaf_index = opts.omitLeaf ? 0 : await append(attestationLeaf(attestation, sig), hours, attestation.supersedes ?? null);
    await append(new TextEncoder().encode(`later-${name}`), 0);
    const size = log.size;
    const log_id = opts.logId ?? `ohl-${name}`;
    const head = {
      log_id,
      size,
      root: await log.root(),
      ts: "2026-11-18T00:00:00.000Z",
      totals_by_period: { [month]: totals },
      capacity_by_period: { [month]: opts.capacity ?? 100 },
    };
    const sth = await signTreeHead(opts.sthKey ?? issuer.privateJwk, head);
    const doc = await signPublishedLog(opts.sthKey ?? issuer.privateJwk, { sth, entries });
    publishedFor.set(attestation, doc);
    latest.set(`${issuer.origin}|${attestation.issuer_network}`, doc);
    return {
      attestation,
      sig,
      log: { log_id, leaf_index, size, proof: await log.inclusionProof(leaf_index, size), sth },
      vouchers: opts.vouchers ?? (await vouchers(name, { capacity: opts.capacity, umbrella: opts.umbrella, month, capacitySigner: opts.capacitySigner, network: opts.voucherNetwork })),
    };
  }

  /**
   * A verifier context.
   *
   * @param {Record<string, unknown>} [over] - Fields to replace.
   * @returns {any} The context.
   */
  function ctx(over = {}) {
    return {
      fetchKeys: async (origin, network) => {
        // The frozen v1 verifier asks by origin alone; that is unambiguous only for a lone issuer.
        const sameOrigin = Object.values(issuers).filter((i) => i.origin === origin);
        const issuer = network === undefined ? (sameOrigin.length === 1 ? sameOrigin[0] : undefined) : byIdentity[`${origin}|${network}`];
        if (!issuer) {
          throw new Error(`no keys for ${origin} (${network})`);
        }
        return { publicJwk: issuer.publicJwk };
      },
      now: NOW,
      bmf: BMF,
      pinned,
      seenNonces: new Set(),
      publishedLog: async (origin, network) => {
        const doc = latest.get(`${origin}|${network}`);
        if (!doc) {
          throw new Error(`no published log for ${origin} (${network})`);
        }
        return doc;
      },
      umbrellaOf: () => ({ origin: UMBRELLA_ORIGIN, signer: "tri-river-food" }),
      umbrellaTotals: async () => ({ total: 90, vouchedCapacity: 300 }),
      issuerKind: () => "hours",
      maxHoursPerPeriod: 160,
      priorHours: 0,
      programPeriod: PROGRAM_PERIOD,
      ...over,
    };
  }

  /** @param {any} built - A bundle built here. @returns {any} The log its issuer published when it was built. */
  const published = (built) => publishedFor.get(built.attestation);

  return { now: NOW, bmf: BMF, pinned, signers, issuers, programPeriod: PROGRAM_PERIOD, ctx, bundle, vouchers, published, hashLeaf };
}
