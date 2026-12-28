// Registers this website's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// This site has one action and it only reads: the public facts the page already shows. It writes
// nothing, signs nothing, and has no way to reach any patient's record, diagnosis or exemption.
// Exemption statements are issued by the clinic's issuing service when Hours Wallet calls it with
// the front desk's code, never by this site's assistant.
import { getClinicInfo } from "./clinic.js";

/**
 * Describes the site's operations as actions the agents can call.
 */
class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(SiteActions.clinicInfoAction());
  }

  /**
   * Describe the read action that returns the page's public facts.
   *
   * :return: The action definition.
   */
  static clinicInfoAction() {
    return {
      name: "get_clinic_info",
      description: "Read the public facts this website publishes about Riverbend Community Health: what the clinic does, address, EIN, front-desk contact and hours, services, the state's exemption categories and which of them the clinic can confirm, how a patient gets a confirmation, what a statement contains and what is never shared. Changes nothing. It holds no one's record, diagnosis, name or exemption and cannot issue or look up any.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      execute: SiteActions.readClinicInfo,
    };
  }

  /**
   * Read the facts through the site's own function.
   *
   * :param args: The validated arguments, which are empty.
   * :return: The facts as fresh plain data, or {ok: false, reason}.
   */
  static readClinicInfo(args) {
    // The assistant is mounted on the home page only, so "./" is the site root.
    return getClinicInfo(args, new URL("./", document.URL).href);
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
