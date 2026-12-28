// The demo's registered commitments, computed where issuer configs are made (the local world and the hosted build),
// because they depend on the issuer's address, network and month.
//
// Every demo visitor is the same fictional volunteer with the same public codes. A code anyone can read lets anyone
// ask for that volunteer's statement, so each such volunteer is signed for one commitment only: the one the wallet
// (or the counterfeit's own page) sends for the sample notice's case. Visitors then all get the same statement, and
// none can replace it for another case.

import { memberSalt, subjectCommitment } from "@ohl/ledger/attest";

import { certificateSalt } from "../sites/helping-hands-hub/salt.js";
import { DEMO_IDENTITY } from "../sites/hours-wallet/config.js";
import { PROGRAM_PERIOD } from "./make-trust-anchors.mjs";

/** The wallet never asks the counterfeit (the state does not recognize it): its own page does, with its own salt. */
const HUB_NETWORK = "helping_hands_hub";

/**
 * @param {{ hours_by_period?: Record<string, number>, exemption?: { valid_until: string } }} member - A roster record.
 * @returns {string[]} Every `YYYY-MM` it covers, oldest first: its months of hours, and for an exemption the program's months up to its last day.
 */
function monthsOf(member) {
  const months = new Set(Object.keys(member.hours_by_period ?? {}));
  if (member.exemption !== undefined) {
    const last = [member.exemption.valid_until.slice(0, 7), PROGRAM_PERIOD.end.slice(0, 7)].sort()[0];
    for (let [year, month] = PROGRAM_PERIOD.start.split("-").map(Number); ; month += 1) {
      const key = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 7);
      if (key > last) {
        break;
      }
      months.add(key);
    }
  }
  return [...months].sort();
}

/**
 * The only commitment a public-code volunteer is signed for, by one organization for one month.
 *
 * @param {{ origin: string, network: string, rosterId: string, month: string }} where - The issuer as configured, the volunteer and `YYYY-MM`.
 * @returns {Promise<string>} 64 hex characters.
 */
export async function demoCommitment({ origin, network, rosterId, month }) {
  const salt = network === HUB_NETWORK ? await certificateSalt(rosterId, month) : await memberSalt(DEMO_IDENTITY.secret, origin, network, `${month}-01`);
  return subjectCommitment(DEMO_IDENTITY.caseRef, salt);
}

/**
 * Register the demo's commitment for every month of every volunteer whose code is public.
 *
 * @template {{ origin: string, network: string, roster: Record<string, any> }} T
 * @param {T} issuer - An issuer config with its real origin and network. It is not changed.
 * @param {string[]} publicIds - The roster ids whose codes are published.
 * @returns {Promise<T>} The config with `registered_commitments` on those volunteers.
 */
export async function withDemoCommitments(issuer, publicIds) {
  const roster = { ...issuer.roster };
  for (const id of publicIds.filter((id) => Object.hasOwn(roster, id))) {
    /** @type {Record<string, string>} */
    const table = {};
    for (const month of monthsOf(roster[id])) {
      table[month] = await demoCommitment({ origin: issuer.origin, network: issuer.network, rosterId: id, month });
    }
    if (Object.keys(table).length > 0) {
      roster[id] = { ...roster[id], registered_commitments: table };
    }
  }
  return { ...issuer, roster };
}
