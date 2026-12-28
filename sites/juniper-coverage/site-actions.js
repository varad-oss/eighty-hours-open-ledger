// Registers this website's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// This site has one action and it only reads: the public facts the page already shows. It writes
// nothing, signs nothing and has no way to reach anyone's case, records or exemption. The rules run
// in the member's own browser (Hours Wallet) and the caseworker's check runs in the verify page,
// never in this site's assistant.
import { getCoverageInfo } from "./coverage.js";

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
    actions.register(SiteActions.coverageInfoAction());
  }

  /**
   * Describe the read action that returns the page's public facts.
   *
   * :return: The action definition.
   */
  static coverageInfoAction() {
    return {
      name: "get_coverage_info",
      description: "Read the public facts this website publishes about the Juniper Coverage Office: the published Medicaid community engagement rules (version, hours per month, which activities count, exemption categories, the income alternative and the evidence dates), the SNAP placeholder, the state's form, how a caseworker verifies a form's QR code, what the verify page sends, and which organizations and signers Juniper trusts. Changes nothing. It holds no one's case, record or exemption and cannot look up, decide or change anyone's eligibility.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      execute: SiteActions.readCoverageInfo,
    };
  }

  /**
   * Read the facts through the site's own function.
   *
   * :param args: The validated arguments, which are empty.
   * :return: The facts as fresh plain data, or {ok: false, reason}.
   */
  static readCoverageInfo(args) {
    // The assistant is mounted on the home page only, so "./" is the site root.
    return getCoverageInfo(args, new URL("./", document.URL).href);
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
