// The systems the lab attacks. The verifier and the issuers are the same shipped code in all three; what differs is what
// the state's desk remembers between two statements.

import { attestationLeaf } from "@ohl/ledger/attest";
import { acceptAtDesk, emptyDesk } from "@ohl/ledger/desk";
import { hashLeaf } from "@ohl/ledger/merkle";
import { readPublishedLog } from "@ohl/ledger/published-log";

/** The state's page as it is: every statement is judged alone, and nothing is remembered between cases. */
const page = () => null;

/**
 * A first repair, never shipped: remember the first statement of each line and refuse the line for a second case (as a
 * reviewer proposed), and refuse a log that no longer holds what it held before. The desk's own sum is missing.
 */
const linesAndLogs = () => {
  /** @type {Map<string, { caseRef: string, hours: number }>} */
  const lines = new Map();
  /** @type {Map<string, { size: number, root: string }>} */
  const heads = new Map();
  return async (/** @type {{ bundle: any, caseRef: string, ctx: any }} */ { bundle, caseRef, ctx }) => {
    const att = bundle.attestation;
    const { publicJwk } = await ctx.fetchKeys(att.issuer_origin, att.issuer_network);
    const published = await readPublishedLog(publicJwk, await ctx.publishedLog(att.issuer_origin, att.issuer_network));
    if (published === null) {
      return { ok: false, reason: "log_unavailable" };
    }
    const seen = heads.get(att.issuer_network);
    if (seen !== undefined && (seen.size > published.head.size || (await published.tree.root(seen.size)) !== seen.root)) {
      return { ok: false, reason: "log_rewritten" };
    }
    heads.set(att.issuer_network, { size: published.head.size, root: published.head.root });
    const { entries } = published;
    let first = bundle.log.leaf_index;
    if (entries[first]?.leaf_hash !== (await hashLeaf(attestationLeaf(att, bundle.sig)))) {
      return { ok: true, already: 0 };
    }
    for (let earlier = entries[first].supersedes; earlier !== null; earlier = entries[earlier].supersedes) {
      first = earlier;
    }
    const known = lines.get(entries[first].leaf_hash);
    if (known !== undefined && known.caseRef !== caseRef) {
      return { ok: false, reason: "counted_for_another_case" };
    }
    lines.set(entries[first].leaf_hash, { caseRef, hours: att.hours ?? 0 });
    return { ok: true, already: known?.hours ?? 0 };
  };
};

/** The desk's memory in packages/ledger/src/desk.js: lines, logs that only grow, and the desk's own sum. */
const memory = () => {
  const state = emptyDesk();
  return (/** @type {{ bundle: any, caseRef: string, ctx: any }} */ claim) => acceptAtDesk(state, claim);
};

/** @type {Readonly<Record<string, () => import("./world.js").Desk | null>>} */
export const SYSTEMS = Object.freeze({ page, lines_and_logs: linesAndLogs, memory });
