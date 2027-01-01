// What this site shares with other agent sites, through its action bridge: one read of public text.
// The bridge loads this file in a hidden frame on this site's origin, with no page. It imports nothing that can reach
// the wallet: no vault, no session, no statement.
import { HOURS_RULE_ACTION } from "../hours-rule.js";

/**
 * @param {{ register: (definition: object) => void }} actions - The runtime's registry.
 * @returns {void} Registers the shared read. Every site may call it: it returns only what rights.html shows everyone.
 */
export function registerActions(actions) {
  actions.register({ ...HOURS_RULE_ACTION, availability: "bridge", callerOrigins: ["*"] });
}
