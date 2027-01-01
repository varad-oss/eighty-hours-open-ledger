// Mounts the assistant inside the existing page. Load it with:
//   <script type="module" src="site.js"></script>
// The page needs the mount markup from assistant-section.html.
// The visitor confirms each of these in this page's own dialog, in the page's language and in plain words:
// submit_verification (irreversible), the two actions that contact another website, fetch_state_records and
// request_attestation (their dialog shows the same To / Sends / Does not send facts as the page's own buttons),
// and vault_write, which saves on this device; the saving itself sends nothing. The patched runtime (patches/wallet/0001) asks
// before every action that is not a read, so a write that has no dialog here would get the runtime's own.
import { consentFacts, hostOf } from "./consent.js";
import { parseNotice } from "./ledger/notice.js";
import { netlog } from "./netlog.js";
import { visible } from "./runtime/visible.js";
import { peekSession } from "./session.js";
import { checkTranslatorCredit } from "./partner-credit.js";
import { chatSlyData } from "./sly.js";

/**
 * Boots the browser runtime in the page's assistant section.
 *
 * It points the runtime at this folder, so the manifest, network and actions load from
 * the same place as the page. Before each irreversible action, it shows its own
 * confirmation dialog, written for the visitor.
 */
export class AssistantMount {
  /**
   * The first chat message once the visitor has a key: what the assistant can do here.
   */
  static GREETING = "I can explain your notice, the state's rules, and each statement. I cannot decide anything: the page's own code checks the statements and counts the hours. The page does not give me your signed statements, codes or secret, only short results such as \"Northgate: 52 hours verified, counts\". What you type here goes to an AI server, so do not type a code or your whole notice.";

  /**
   * The confirmation dialog's English words for each action that asks first. They are the fallback: the page's
   * dictionaries (dialog.* in i18n/en.json and es.json) give the words in the member's language.
   */
  static DIALOGS = {
    submit_verification: {
      title: "Send the state a receipt request?",
      sentence: "This sends the State of Juniper a fingerprint of your filled-in form and one for each statement. The state keeps no copy of them and the receipt confirms nothing about your case. It cannot be undone.",
      confirm: "Send the request",
      decline: "Do not send",
    },
    fetch_state_records: {
      title: "Ask the state what it has on file?",
      sentence: "The assistant wants to ask the State of Juniper's records service (a simulation). Check what is sent, below.",
      confirm: "Send",
      decline: "Cancel",
    },
    request_attestation: {
      title: "Ask this organization for a signed statement?",
      sentence: "The assistant wants to ask an organization for your signed statement. It uses the ID and code you typed on the page. Check what is sent, below.",
      confirm: "Send",
      decline: "Cancel",
    },
    vault_write: {
      title: "Save this on this device?",
      sentence: "The assistant wants to save what you typed in the chat on this device. Saving sends nothing about you, but what you typed has already gone to the AI server. Saving a notice also gets the state's current rules and form. Check what is saved, below.",
      confirm: "Save",
      decline: "Do not save",
    },
  };

  /**
   * @param {string} action - An action in DIALOGS.
   * @returns {{ title: string, sentence: string, confirm: string, decline: string }} Its words in the page's language (English when the page has none).
   */
  static words(action) {
    const i18n = peekSession()?.i18n;
    const fallback = AssistantMount.DIALOGS[action];
    const pick = (/** @type {string} */ key, /** @type {string} */ dflt) => (i18n?.has(key) ? i18n.t(key) : dflt);
    const prefix = { submit_verification: "dialog.submit", fetch_state_records: "dialog.state", vault_write: "dialog.vault" }[action] ?? "dialog.issuer";
    return {
      title: pick(`${prefix}.title`, fallback.title),
      sentence: pick(`${prefix}.sentence`, fallback.sentence),
      confirm: pick(`${prefix}.confirm`, pick("consent.send", fallback.confirm)),
      decline: pick(`${prefix}.decline`, pick("consent.cancel", fallback.decline)),
    };
  }

  /**
   * Boot the runtime and report the result in the status line.
   *
   * :return: The runtime engine, or null when boot failed.
   */
  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      // Load the runtime here, so a missing or broken runtime is reported too.
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      checkTranslatorCredit(booted.engine, () => {
        const i18n = peekSession()?.i18n;
        return i18n?.has("chat.credit.none") ? i18n.t("chat.credit.none") : "Note from this page: Lingo Bridge was not asked for this answer. The AI model wrote it.";
      });
      // The review month goes with each chat turn as private data, never in the model's prompt (sly.js).
      booted.engine.chatSlyData = () => chatSlyData(peekSession()?.wallet.noticeSummary());
      // Without a key the chat cannot answer yet. This is the same test as the
      // runtime's "API key required" badge in runtime/ui.js.
      // A page whose own manifest offers a free assistant needs no key (runtime 0004).
      const free = booted.engine.keylessLLM === true;
      const needsKey = !booted.engine.mockLLM && !free
        && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      const statusKey = needsKey ? "chat.status.nokey" : free ? "chat.status.free" : "chat.status.ready";
      AssistantMount.say(status, statusKey, needsKey ? "The free assistant is not available yet. Add your own AI key in the settings below, or use the page without it." : free ? "The free assistant is connected to this page. It is limited each month, and this page says so if it cannot be reached." : "Assistant connected to this page.");
      if (!needsKey) {
        AssistantMount.greet();
      }
      return booted.engine;
    } catch (error) {
      // The page must keep working without the assistant.
      AssistantMount.say(status, "chat.status.failed", "The assistant could not load. You can still use the page directly.");
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /**
   * Put a sentence in the status line in the page's language. The line keeps its dictionary key, so the page
   * translates it again when the member switches language.
   *
   * :param element: The status line.
   * :param key: The dictionary key.
   * :param fallback: The English sentence used when the page has no dictionary.
   */
  static say(element, key, fallback) {
    const i18n = peekSession()?.i18n;
    element.setAttribute("data-i18n", key);
    element.textContent = i18n?.has(key) ? i18n.t(key) : fallback;
  }

  /**
   * Replace the runtime's general first chat message with GREETING. "New chat" keeps the
   * first message, so the greeting stays for the whole visit.
   */
  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      AssistantMount.say(first, "chat.greeting", AssistantMount.GREETING);
    }
  }

  /**
   * Ask the visitor to confirm actions before they run. One of this page's actions listed
   * in DIALOGS gets this page's dialog. Anything else, such as a partner site's action,
   * gets the runtime's own dialog.
   *
   * :param items: The actions waiting for confirmation, each with action, origin, effect
   *   and arguments.
   * :return: True when the visitor confirms.
   * :raises Error: The site's reason, when its own check refuses the action, or when a
   *   chat form bundles one of this page's DIALOGS actions with other actions.
   */
  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    // This page's dialog shows one action with its details and runs the site's own check.
    // A chat form that bundles such an action with others would skip both, so nothing
    // runs.
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.words(item.action).confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    // A partner's action can have the same name as one of this page's. It gets the
    // runtime's dialog, which names the partner's origin, and this page's check never runs.
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        // A dialog would offer a button that cannot work. The runtime runs nothing
        // and gives the agent this reason as an "Error from tool" message.
        throw new Error(content.refusal);
      }
      const record = AssistantMount.recordQuestion(items[0]);
      const shown = AssistantMount.inputsKey(items[0].action);
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
      record(confirmed === true ? "yes" : "no");
      // What the member said yes to is what the dialog showed. If it has changed since, nothing is sent.
      if (confirmed === true && AssistantMount.inputsKey(items[0].action) !== shown) {
        AssistantMount.keepFocusInChat();
        const i18n = peekSession()?.i18n;
        throw new Error(i18n?.has("dialog.refuse.changed") ? i18n.t("dialog.refuse.changed") : "Nothing was sent. Your notice or statements changed while the question was open.");
      }
    } else {
      const records = items.map(AssistantMount.recordQuestion);
      confirmed = await AssistantMount.defaultReview(items);
      for (const record of records) {
        record(confirmed === true ? "yes" : "no");
      }
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * What an action would send depends on, taken when its dialog opens and again after the yes.
   *
   * :param action: One of this page's actions.
   * :return: The notice's key (and the statements' for a receipt), or "" for an action that sends nothing.
   */
  static inputsKey(action) {
    const wallet = peekSession()?.wallet;
    if (!wallet || action === "vault_write") {
      return "";
    }
    return action === "submit_verification" ? wallet.formKey() : wallet.noticeKey();
  }

  /**
   * Say what saving a notice's text would save, read by the same fixed rules that will read it.
   *
   * :param i18n: The page's strings.
   * :param text: The text the assistant would save.
   * :return: The month, deadline and masked case number, or what the rules could not find.
   */
  static noticeSaves(i18n, text) {
    const parsed = parseNotice(text);
    if (!parsed.ok) {
      return i18n.t("consent.vault.saves.notice_unread", { count: text.length, missing: parsed.missing.map((m) => i18n.t(`notice.missing.${m}`)).join("; ") });
    }
    const reference = String(parsed.case_ref);
    return i18n.t("consent.vault.saves.notice_facts", { count: text.length, month: String(parsed.period?.start).slice(0, 7), deadline: String(parsed.deadline), case: `${reference.slice(0, 3)}-…${reference.slice(-3)}` });
  }

  /**
   * Note a confirmation dialog, as it is shown, for the proof page: which question and which host.
   *
   * :param item: An action waiting for confirmation.
   * :return: Records the answer, "yes" or "no".
   */
  static recordQuestion(item) {
    const wallet = peekSession()?.wallet;
    const own = item.origin === new URL(document.URL).origin;
    let kind = "action";
    let to = "";
    if (own && item.action === "vault_write") {
      kind = "vault";
    } else if (own && wallet && (item.action === "fetch_state_records" || item.action === "submit_verification")) {
      kind = item.action === "fetch_state_records" ? "state" : "receipt";
      to = hostOf(wallet.stateOrigin());
    } else if (own && wallet && item.action === "request_attestation") {
      const issuer = wallet.issuers().find((i) => i.origin === item.arguments?.origin && i.network === item.arguments?.network);
      kind = issuer?.kind === "exemption" ? "exemption" : "issuer";
      to = hostOf(String(item.arguments?.origin ?? ""));
    } else {
      to = hostOf(String(item.destination || item.origin || ""));
    }
    return netlog().ask({ kind, who: "assistant", to, tool: kind === "action" ? item.action : undefined });
  }

  /**
   * Ask the visitor, with the runtime's consent card, whether to contact a partner site.
   * Focus the card while it waits, then put focus back in the chat.
   *
   * :param info: What the card shows, such as the partner's label and host and the request.
   * :return: The card's answer, unchanged: "allow", "always" or "decline". The patched runtime
   *   treats any answer other than "allow" or "always", including none, as a no.
   */
  static async consent(info) {
    // defaultConsent() adds the card at once. The card has no role, and the stylesheet
    // hides the status line while it waits, so name the card and focus its title.
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const record = netlog().ask({ kind: info.kind === "mcp" ? "mcp" : "partner", who: "assistant", to: info.url ? hostOf(info.url) : String(info.peerOrigin ?? ""), tool: info.tool });
    const decision = await answer;
    record(decision === "always" ? "always" : decision === "allow" ? "yes" : "no");
    // Answering the card removes its buttons, so focus may fall to the page body.
    AssistantMount.keepFocusInChat();
    return decision;
  }

  /**
   * Name the newest consent card after its title, for screen readers. Move focus to that
   * title when focus is in the chat or on the page body, not from the page's own form.
   */
  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    // A visitor typing in the page's own form keeps focus, and their keystrokes.
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    // tabIndex -1 lets the title take focus. Enter cannot activate a title, so a stray
    // Enter answers nothing.
    title.tabIndex = -1;
    title.focus();
  }

  /**
   * Work out what the dialog says for one action: its words from DIALOGS, the readable
   * details and the exact call. This is plain data, so tests can check it.
   *
   * :param item: An action waiting for confirmation, with action, origin, effect and
   *   arguments.
   * :return: The title, sentence, button labels, details, exact call text and the
   *   site's refusal, if any.
   */
  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      // The dialog then opens the exact call, and the visitor decides.
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.words(item.action),
      // Hidden and direction-changing characters in what the assistant sends are named, not obeyed.
      details: Object.fromEntries(Object.entries(details).map(([label, value]) => [label, visible(value)])),
      refusal: details.refusal,
      exact: visible(`${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`),
    };
  }

  /**
   * Give the readable details of one irreversible action, such as items, total, name,
   * email and what undoing it would cost, from the page's own read-only operations, so
   * no rule is copied here. When the operation's own check refuses the call, return
   * {refusal: reason}, and review() opens no dialog.
   *
   * :param action: The action name.
   * :param args: The action's arguments.
   * :return: Details by label, {refusal: reason}, or {} when the action has none.
   */
  static reviewDetails(action, args) {
    const session = peekSession();
    if (session === null) {
      return {};
    }
    const { wallet, i18n } = session;
    const refuseForm = () => ({ refusal: i18n.has("dialog.refuse.form") ? i18n.t("dialog.refuse.form") : "The form is not showing on the page yet. Fill it in on the page first, so you can see what would be sent." });
    if (action === "submit_verification") {
      if (!session.formVisible()) {
        return refuseForm();
      }
      // The fingerprints that will be sent: the statements that count, not every statement the wallet holds.
      const facts = consentFacts("receipt", { wallet, i18n, count: wallet.receiptCount() });
      return { [i18n.t("consent.to")]: facts.to, [i18n.t("consent.sends")]: facts.sends, [i18n.t("consent.never")]: facts.never };
    }
    if (action === "vault_write") {
      // Saving sends nothing, though the text was already part of the chat. The member sees what is saved.
      const field = args?.field === "notice_text" ? "notice_text" : "legal_name";
      const value = typeof args?.value === "string" ? args.value : "";
      return {
        [i18n.t("consent.to")]: i18n.t("consent.vault.to"),
        [i18n.t("consent.sends")]: i18n.t("consent.vault.sends"),
        [i18n.t("consent.saves")]: field === "notice_text" ? AssistantMount.noticeSaves(i18n, value) : i18n.t("consent.vault.saves.legal_name", { value: value.trim().slice(0, 80) }),
      };
    }
    if (action === "fetch_state_records") {
      if (wallet.noticeSummary() === null) {
        return { refusal: i18n.t("state.error.needs_notice") };
      }
      const facts = consentFacts("state", { wallet, i18n });
      return { [i18n.t("consent.to")]: facts.to, [i18n.t("consent.sends")]: facts.sends, [i18n.t("consent.never")]: facts.never };
    }
    if (action === "request_attestation") {
      const origin = typeof args?.origin === "string" ? args.origin : "";
      const issuer = wallet.issuers().find((i) => i.origin === origin && i.network === args?.network);
      if (!wallet.isAllowedPeer(origin) || issuer === undefined) {
        return { refusal: i18n.t("gap.error.issuer_not_recognized", { org: origin, month: "" }) };
      }
      const facts = consentFacts(issuer.kind === "exemption" ? "clinic" : "issuer", { wallet, i18n, origin });
      return { [i18n.t("consent.to")]: facts.to, [i18n.t("consent.sends")]: facts.sends, [i18n.t("consent.never")]: facts.never };
    }
    return {};
  }

  /**
   * Open the confirmation dialog: a question, a plain sentence, the readable details,
   * the exact call under "Technical details", and two buttons.
   *
   * :param content: What the dialog says, from dialogContent().
   * :param resolve: Receives true when the visitor confirms, and false otherwise.
   */
  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    // Start on the heading, which Enter cannot activate, so a stray Enter confirms nothing.
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = peekSession()?.i18n.has("dialog.technical") ? peekSession().i18n.t("dialog.technical") : "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      // Without readable details, open the exact call, so the visitor still sees it.
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    // Escape also closes the dialog, without "confirm".
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  /**
   * Remove the closed dialog and report the visitor's choice.
   *
   * :param dialog: The dialog that just closed.
   * :param resolve: Receives true when the visitor pressed the confirm button.
   */
  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  /**
   * Put focus back in the chat input when a dialog or the consent card left it on the
   * page body. A chat form disables its controls when it is sent, so focus can fall to
   * the body, and the next Tab would start at the top of the page.
   */
  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

// Boot only in a browser. Node tests import this file to check the dialog's words.
if (typeof window !== "undefined") {
  await AssistantMount.start();
}
