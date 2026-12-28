// The caseworker page's memory: what this browser has counted, and for which case. It stands in for the records a real
// state office keeps. Nothing is stored until the caseworker presses the button, and one button forgets it all.
//
// What is stored: for each counted statement, a keyed hash of the case, the organization, the month and the hours, and
// the last size and root of each organization's published log. No name, no case reference, no statement, no link.
// The rules are in ledger/desk.js; this file stores the memory and says the answer in fixed sentences.

import { acceptAtDesk, countedFor, emptyDesk, isDesk } from "./ledger/desk.js";

const STORE = "juniper-desk.v1";

/** Fixed sentences for a statement that is not counted. */
export const REFUSED = Object.freeze({
  counted_for_another_case: "Not counted. These hours were already counted here for another case. One volunteer's hours for a month count for one case only.",
  log_rewritten: "Not counted. The organization's published log no longer holds what this browser saw in it before. Ask the organization why.",
  desk_capacity_exceeded: "Not counted. With this statement, the hours counted here would be more than the organization can host in that month.",
  desk_umbrella_exceeded: "Not counted. With this statement, the hours counted here would be more than the organization's network can host in that month.",
  again: "Not counted. The organization's records could not be read just now. Try again.",
  storage: "Not counted. This browser did not let the page store anything.",
});

/** @param {Storage} store @returns {import("./ledger/desk.js").DeskState} The memory, or an empty one. Throws when what is stored is damaged. */
function read(store) {
  const text = store.getItem(STORE);
  if (text === null) {
    return emptyDesk();
  }
  const value = JSON.parse(text);
  if (!isDesk(value)) {
    throw new TypeError("damaged desk memory");
  }
  return value;
}

/** @param {() => Promise<string>} job @returns {Promise<string>} The job's answer; two tabs never count at the same moment where the browser has locks. */
const alone = (job) => (globalThis.navigator?.locks ? globalThis.navigator.locks.request(STORE, job) : job());

/**
 * Count a statement that has passed every check for a case.
 *
 * @param {Storage} store - Where the memory is kept.
 * @param {{ bundle: any, ctx: any }} checked - What `runVerification` returned.
 * @param {string} caseRef - The case reference that matched.
 * @returns {Promise<{ counted: boolean, text: string }>} One line for the page.
 */
export async function countStatement(store, { bundle, ctx }, caseRef) {
  let counted = false;
  const text = await alone(async () => {
    try {
      const state = read(store);
      const answer = await acceptAtDesk(state, { bundle, caseRef, ctx });
      store.setItem(STORE, JSON.stringify(state));
      if (!answer.ok) {
        return REFUSED[/** @type {keyof typeof REFUSED} */ (answer.reason)] ?? REFUSED.again;
      }
      counted = true;
      const { attestation } = bundle;
      if (attestation.kind !== "hours") {
        return "Counted for this case: a signed exemption.";
      }
      const month = attestation.period.start.slice(0, 7);
      const { hours, statements } = await countedFor(state, caseRef, month);
      const total = `This case now has ${hours} ${hours === 1 ? "hour" : "hours"} counted here for ${month}, from ${statements} ${statements === 1 ? "statement" : "statements"}.`;
      return answer.already > 0 ? `These hours were already counted for this case, so nothing was added. ${total}` : `Counted. ${total}`;
    } catch {
      return REFUSED.storage;
    }
  });
  return { counted, text };
}

/** @param {Storage} store @returns {string} Forget everything this browser counted; says so in one line. */
export function forgetAll(store) {
  store.removeItem(STORE);
  return "This browser has forgotten every statement it counted.";
}
