// Registers this website's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// This site has one action and it only reads: the facts the pages already show. It writes
// nothing, signs nothing and cannot reach anyone's hours. Hours statements are issued by the
// pantries' issuing services when Hours Wallet calls them with a coordinator's code, never by
// this site's assistant.
import { PANTRY_IDS, getPantryInfo } from "./pantries.js";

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
    actions.register(SiteActions.pantryInfoAction());
  }

  /**
   * Describe the read action that returns the pages' facts.
   *
   * :return: The action definition.
   */
  static pantryInfoAction() {
    return {
      name: "get_pantry_info",
      description: "Read the facts this website publishes about the Tri-River Food Network and its pantry and kitchen: what each does, address, EIN, coordinator, weekly volunteer shifts, volunteer rules, declared capacity, page links, and how volunteers get their hours confirmed. Leave out pantry for both. Changes nothing. It holds no one's hours, names or codes and cannot issue or look up hours.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          pantry: {
            type: "string",
            enum: [...PANTRY_IDS],
            description: "Limit the answer to one member site. Leave out for all.",
          },
        },
      },
      execute: SiteActions.readPantryInfo,
    };
  }

  /**
   * Read the facts through the site's own function.
   *
   * :param args: The validated arguments, with an optional pantry.
   * :return: The facts as fresh plain data, or {ok: false, reason, field}.
   */
  static readPantryInfo(args) {
    // The assistant is mounted on the home page only, so "./" is the site root.
    return getPantryInfo(args, new URL("./", document.URL).href);
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
