// Registers Hours Wallet's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in "actions.agentTools"
// become model tools, called website_<name>.
//
// Code decides, the model explains. These actions call the same wallet methods the page's buttons call.
// What comes back to the model is a short verdict in plain words: never a signed statement, a signature, a
// salt, the member secret, a code or a verifier's own text. Codes the member typed on the page
// are in the vault, and request_attestation reads them there: the model cannot pass or see one.
//
// Effects: vault_read, parse_notice, verify_all, evaluate_rules, render_form and get_hours_rule change nothing outside the
// device (read). vault_write, fetch_state_records and request_attestation change the vault or contact
// one named origin (write). submit_verification sends the state a receipt request and cannot be undone
// (irreversible).
import { HOURS_RULE_ACTION } from "./hours-rule.js";
import { getSession, peekSession } from "./session.js";

/** @returns {string} Where the member puts a notice: the box is in the wallet, and the home page only links to it. */
const where = () =>
  typeof document === "object" && document.getElementById("notice-text") !== null
    ? "The member can paste it into the notice box on this page, or press Use the sample notice to try the demonstration."
    : "This is the home page, which has no notice box. Tell the member to press Start with your notice (it opens the wallet), then paste the notice there or press Use the sample notice.";

/** The fixed wording of each reason the wallet gives a refusal. */
const REFUSALS = Object.freeze({
  origin_not_allowed: "That website is not one this wallet is allowed to contact.",
  issuer_not_recognized: "The state does not recognize that organization.",
  trust_unavailable: "The state's list of trusted organizations is not loaded, so nothing can be checked.",
  get needs_notice() {
    return `The member has not read a notice yet. ${where()}`;
  },
  needs_code: "The member must type their ID and code into the form on the page first.",
  needs_name: "The member must type their name on the page first.",
  needs_form: "The form has not been filled in yet.",
  bad_code: "The code did not work.",
  no_record: "The organization has no record for that month.",
  unknown_member: "The organization has no one with that ID.",
  other_member: "That record is tied to a different case number.",
  too_many_attempts: "Too many tries. Wait a while.",
  rebind_rate_limited: "The organization has replaced that statement too many times in a short while. It can be asked again later.",
  rebind_limit_reached: "The organization will not replace that month's statement any more. The member should ask their coordinator.",
  commitment_not_registered: "The member's record there is not registered for this case number, so nothing was signed.",
  unknown_outcome: "No answer came back. It may or may not have gone through. Do not retry.",
  issuer_error: "The organization could not answer.",
  bad_statement: "The answer was not a usable statement.",
  state_unavailable: "The state's service did not answer.",
  rules_changed: "The state's rules changed. The member must confirm them on the page.",
  rules_unavailable: "The state's rules could not be loaded.",
  rules_not_published: "The rules for this program are not published yet.",
  nothing_to_report: "No statement counts yet.",
  form_unavailable: "The state's form could not be loaded.",
  too_many_statements: "The wallet already holds the most statements it can keep.",
  needs_check: "The statements have changed and must be checked again.",
  notice_changed: "The notice changed while this was running, so nothing was kept.",
  changed: "Something changed while the form was being made. Try again.",
  form_elsewhere: "The form is filled in on the wallet's Report page, not on this page. Tell the member to press Open the wallet.",
  form_not_visible: "The form is not showing on the page. Ask the member to fill it in first (render_form shows it).",
});

/** What the member does on the wallet's own pages, so on the home page the refusal says where. */
const IN_THE_WALLET = Object.freeze(["needs_code", "needs_name", "needs_notice", "rules_changed"]);

/**
 * @param {string | undefined} reason - A wallet reason code.
 * @returns {{ ok: false, reason: string }} A refusal with fixed words.
 */
function refuse(reason) {
  const words = Object.hasOwn(REFUSALS, reason ?? "") ? REFUSALS[/** @type {keyof typeof REFUSALS} */ (reason)] : "That could not be done.";
  const elsewhere = peekSession()?.showsForm === false && IN_THE_WALLET.includes(reason ?? "");
  return { ok: false, reason: elsewhere ? `${words} That is done in the wallet, not on this page: tell the member to press Open the wallet.` : words };
}

/** The exemption categories the state's published rules name. Any other text from a statement is never repeated. */
const EXEMPTION_CATEGORIES = Object.freeze(["medically_frail", "caregiver_of_young_child", "pregnant_or_postpartum", "in_treatment_program", "other_statutory"]);

/** The most hours a month can hold. A claim above it is reported as impossible, without its number. */
const MAX_HOURS = 744;

/**
 * One verdict line for the assistant. It is made only of fixed words, the organization's pinned name (from Juniper's
 * trust anchors) and the verifier's fixed check labels. Text a sender wrote (an exemption category, an activity, a
 * contact, a note) never appears, and the hours are bounded, even for a statement that failed.
 *
 * @param {any} r - One verification result from the wallet.
 * @returns {string} The line.
 */
export function verdictLine(r) {
  const who = typeof r.name === "string" && r.name !== "" ? r.name : "A website the state does not recognize";
  const hours = Number.isSafeInteger(r.hours) && r.hours >= 0 ? r.hours : 0;
  const known = EXEMPTION_CATEGORIES.includes(r.category) ? r.category.replaceAll("_", " ") : "";
  const what = r.kind === "exemption" ? (known === "" ? "an exemption statement" : `an exemption statement (${known})`) : hours > MAX_HOURS ? "an impossible number of hours (more than 744 in a month)" : `${hours} hours`;
  if (r.counted) {
    return `${who}: verified ${what}, counts.`;
  }
  const failed = (r.view?.rows ?? []).filter((/** @type {any} */ row) => row.ok === false).map((/** @type {any} */ row) => String(row.label).slice(0, 40));
  const why =
    r.state === "not_recognized"
      ? "nobody the state trusts vouches for this website"
      : r.state === "unmatched"
        ? "it is not tied to this member's case"
        : r.state === "wrong_month"
          ? "it is for a different month"
          : r.state === "superseded"
            ? "replaced by a newer statement for this month"
            : r.state === "held"
              ? "its network's total hours are unreadable or too high; ask the organization"
          : failed.length > 0
            ? `failed: ${failed.join(", ")}`
            : "it could not be checked";
  return `${who}: ${what} claimed, does not count (${why}).`;
}

/** Describes the site's operations as actions the agents can call. */
class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    for (const definition of SiteActions.definitions()) {
      actions.register(definition);
    }
  }

  /**
   * @returns {object[]} The action definitions, in the order of the manifest's agentTools.
   */
  static definitions() {
    const empty = { type: "object", additionalProperties: false, properties: {} };
    return [
      {
        name: "vault_read",
        description: "Read short facts about what the member has done so far: whether a notice was read, the program and month, the masked case reference, how many statements are collected. It never returns secrets, codes, salts, signatures or the member's name. Changes nothing.",
        effect: "read",
        inputSchema: empty,
        execute: SiteActions.vaultRead,
      },
      {
        name: "vault_write",
        description: "Save one thing the member typed in the chat to this device: their name (for the form) or the text of their notice (which is read by fixed rules and saved as month, deadline and case reference). Use it only when the member asks. Saving happens on this device only and sends nothing, but the text was already sent to the AI server as part of the chat.",
        effect: "write",
        // Where an action sends data, shown in any confirmation (the patched runtime's actions.js). Only this page's own
        // code can set it: a partner's catalog cannot.
        destination: "this device only (saving sends nothing)",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            field: { type: "string", enum: ["legal_name", "notice_text"], description: "What to save: legal_name or notice_text." },
            value: { type: "string", minLength: 1, maxLength: 20000, description: "The text the member typed." },
          },
          required: ["field", "value"],
        },
        execute: SiteActions.vaultWrite,
      },
      {
        name: "parse_notice",
        description: "Read a notice's text with fixed rules and say which program, month, deadline and case reference it names, or what is missing. Changes nothing and saves nothing. The model never extracts these facts itself.",
        effect: "read",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string", minLength: 1, maxLength: 20000, description: "The notice text, as the member typed or pasted it." } },
          required: ["text"],
        },
        execute: SiteActions.parseNotice,
      },
      {
        name: "fetch_state_records",
        description: "Ask the State of Juniper's records service what it already has on file (income and any exemption). Sends only the case reference from the saved notice. Contacts the state's service, after the member agrees.",
        effect: "write",
        destination: async () => (await getSession()).wallet.stateOrigin(),
        // A repeat within one question is recognized only while the notice is the same (runtime 0006).
        stateKey: async () => (await getSession()).wallet.noticeKey(),
        inputSchema: empty,
        execute: SiteActions.fetchStateRecords,
      },
      {
        name: "request_attestation",
        description: "Ask one organization the state recognizes for the member's signed hours (or exemption) statement for the notice's month. The member's ID and code come from what they typed on the page, never from you. Refused for any origin that is not in this wallet's allowed peers. Returns only a short verdict, never the statement.",
        effect: "write",
        destination: (/** @type {{ origin: string }} */ args) => args.origin,
        stateKey: async () => (await getSession()).wallet.noticeKey(),
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            origin: { type: "string", minLength: 1, maxLength: 200, description: "The organization's origin, such as the one in its network's URL." },
            network: { type: "string", minLength: 1, maxLength: 80, description: "The organization's network name, such as northgate_pantry." },
          },
          required: ["origin", "network"],
        },
        execute: SiteActions.requestAttestation,
      },
      {
        name: "verify_all",
        description: "Check every collected statement with the verifier, against the state's trusted list. Returns one short verdict line per statement: who, how many hours, and whether it counts, naming failed checks in fixed words. The member's page shows the same cards.",
        effect: "read",
        inputSchema: empty,
        execute: SiteActions.verifyAll,
      },
      {
        name: "evaluate_rules",
        description: "Run the state's published rules on the verified statements and the state's records. Returns the verified hours, the requirement, whether it is met and the shortfall. Code decides this; explain the result, never change it.",
        effect: "read",
        inputSchema: empty,
        execute: SiteActions.evaluateRules,
      },
      {
        name: "render_form",
        description: "Fill in the state's own form on this device and make a code for each counted statement. The member sees the form on the page. Returns only the total and the number of codes. Needs the member's name saved first.",
        effect: "read",
        inputSchema: empty,
        execute: SiteActions.renderForm,
      },
      {
        name: "submit_verification",
        description: "Send the state a receipt request holding only a fingerprint of the form and of each statement. The state keeps no copy and the receipt confirms nothing. This sends something to the state and cannot be undone.",
        effect: "irreversible",
        destination: async () => (await getSession()).wallet.stateOrigin(),
        stateKey: async () => (await getSession()).wallet.formKey(),
        inputSchema: empty,
        execute: SiteActions.submitVerification,
      },
      // The one action other sites may call too (bridge/bridge-actions.js): public text, nothing about the member.
      HOURS_RULE_ACTION,
    ];
  }

  /** @returns {Promise<any>} The short facts. */
  static async vaultRead() {
    const { wallet } = await getSession();
    const view = wallet.vault.modelView();
    // Said in words, next to the facts: with the flag alone the model asked members to paste a letter the page had read.
    const note = view.notice_read
      ? "The page has read the member's notice (their letter). Explain it from these facts and with notice_reader; do not ask for it."
      : `No notice has been read yet, so nothing is on file here about the member. ${where()}`;
    return { ok: true, ...view, note };
  }

  /**
   * @param {{ field: string, value: string }} args - What to save.
   * @returns {Promise<any>} The outcome.
   */
  static async vaultWrite({ field, value }) {
    const session = await getSession();
    if (field === "legal_name") {
      await session.wallet.vault.set("legal_name", value.trim().slice(0, 80));
      session.changed();
      return { ok: true, summary: "Name saved on this device." };
    }
    const result = await session.wallet.readNotice(value);
    session.changed();
    return result.ok ? { ok: true, summary: "Notice read and saved on this device.", ...SiteActions.noticeFacts(session.wallet) } : { ok: false, reason: "The notice is missing something.", missing: result.missing };
  }

  /**
   * @param {{ text: string }} args - The notice text.
   * @returns {Promise<any>} What the fixed rules found.
   */
  static async parseNotice({ text }) {
    const { parseNotice } = await import("./ledger/notice.js");
    const parsed = parseNotice(text);
    return parsed.ok
      ? { ok: true, program: parsed.program, month: parsed.period?.start.slice(0, 7), respond_by: parsed.deadline, case_reference: `${parsed.case_ref?.slice(0, 3)}-…${parsed.case_ref?.slice(-3)}` }
      : { ok: false, missing: parsed.missing };
  }

  /**
   * @param {import("./wallet.js").Wallet} wallet - The wallet.
   * @returns {Record<string, unknown>} The notice's facts with the case reference masked.
   */
  static noticeFacts(wallet) {
    const view = /** @type {any} */ (wallet.vault.modelView());
    return { program: view.program, month: view.month, respond_by: view.respond_by, case_reference: view.case_reference };
  }

  /** @returns {Promise<any>} The state's answer in a sentence. */
  static async fetchStateRecords() {
    const session = await getSession();
    const result = await session.wallet.fetchStateRecords();
    session.changed();
    if (!result.ok) {
      return refuse(result.reason);
    }
    return { ok: true, summary: `State records (simulated): ${typeof result.income_monthly === "number" ? `income on file $${result.income_monthly} a month` : "no income on file"}; ${result.exemption_on_file ? "an exemption is on file" : "no exemption on file"}.` };
  }

  /**
   * @param {{ origin: string, network: string }} args - Who to ask.
   * @returns {Promise<any>} A verdict string.
   */
  static async requestAttestation({ origin, network }) {
    const session = await getSession();
    // The ID and code are what the member typed on the page. They live in memory only; the model never passes or sees them.
    const typed = session.typed.get(network);
    const result = await session.wallet.requestAttestation({ origin, network, rosterId: typed?.id, code: typed?.code });
    if (!result.ok) {
      return refuse(result.reason);
    }
    session.typed.clear(network);
    session.events.dispatchEvent(new CustomEvent("code-used", { detail: network }));
    session.changed();
    const results = await session.wallet.verifyAll();
    const pinned = session.wallet.issuers().find((i) => i.network === network && i.origin === new URL(origin).origin);
    const mine = results.findLast((r) => pinned !== undefined && r.name === pinned.name);
    return { ok: true, summary: mine ? verdictLine(mine) : "A statement was added." };
  }

  /** @returns {Promise<any>} One line per statement. */
  static async verifyAll() {
    const session = await getSession();
    const results = await session.wallet.verifyAll();
    session.flags.verified = true;
    session.changed();
    return { ok: true, count: results.length, statements: results.map(verdictLine) };
  }

  /** @returns {Promise<any>} The evaluation in numbers and one sentence. */
  static async evaluateRules() {
    const session = await getSession();
    await session.wallet.verifyAll();
    session.flags.verified = true;
    const result = session.wallet.evaluateRules();
    if (!result.ok) {
      return refuse(result.reason);
    }
    const { evaluation: e, rules } = /** @type {any} */ (result);
    const summary = e.exemption.applies
      ? `An exemption applies (${e.exemption.category}). No hours are needed.`
      : e.met
        ? `${e.hours_total} of ${rules.requirement} hours verified. The requirement is met.`
        : `${e.hours_total} of ${rules.requirement} hours verified. ${e.shortfall} more hours are needed.`;
    return { ok: true, met: e.met, hours_verified: e.hours_total, hours_required: rules.requirement, shortfall: e.shortfall, exemption_applies: e.exemption.applies, rules_version: rules.version, summary };
  }

  /** @returns {Promise<any>} The total and the number of codes. */
  static async renderForm() {
    const session = await getSession();
    if (session.showsForm === false) {
      return refuse("form_elsewhere");
    }
    await session.wallet.verifyAll();
    session.flags.verified = true;
    const result = await session.wallet.renderForm();
    if (!result.ok) {
      return refuse(result.reason);
    }
    // The page draws the form, so the member sees exactly what would be sent. Only then can it be submitted.
    session.showForm(result);
    return { ok: true, total_hours: result.total, codes: result.links?.length ?? 0, summary: "The form is filled in and showing on the page. The member can print it or download it from there." };
  }

  /** @returns {Promise<any>} The receipt's short facts. */
  static async submitVerification() {
    const session = await getSession();
    if (!session.formVisible()) {
      return refuse("form_not_visible");
    }
    const result = await session.wallet.submitVerification();
    if (!result.ok) {
      return refuse(result.reason);
    }
    session.changed();
    return { ok: true, receipt_id: result.receipt_id, signature_matches_state_key: result.signature_verified, summary: "The state's receipt was saved. It shows only that the state received the fingerprints; it confirms nothing." };
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
