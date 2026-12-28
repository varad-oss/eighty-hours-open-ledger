// What each request tells the member before it is sent: To / Sends / Does not send. The page's consent cards and the
// assistant's confirmation dialogs both use this module, so they can never say different things.

/**
 * @param {string} origin - An origin or URL.
 * @returns {string} Its host (and port).
 */
export function hostOf(origin) {
  return origin.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

/**
 * @param {import("./wallet.js").Wallet} wallet - The wallet.
 * @param {import("./i18n.js").I18n} i18n - The words.
 * @returns {string} The notice's month in the page's language, or "".
 */
export function monthName(wallet, i18n) {
  const n = wallet.noticeSummary();
  if (n === null) {
    return "";
  }
  const d = new Date(`${n.period.start}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? n.period.start : new Intl.DateTimeFormat(i18n.lang === "es" ? "es-US" : "en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(d);
}

/**
 * @param {"state" | "issuer" | "clinic" | "receipt" | "readiness"} kind - Which request.
 * @param {{ wallet: import("./wallet.js").Wallet, i18n: import("./i18n.js").I18n, origin?: string, count?: number }} context - The wallet, the words, the destination (not for the state or the receipt) and the number of statements (receipt).
 * @returns {{ to: string, sends: string, never: string }} The three facts.
 */
export function consentFacts(kind, { wallet, i18n, origin = "", count = 0 }) {
  const month = monthName(wallet, i18n);
  if (kind === "state") {
    // The state is sent the full case number: it is how it finds the record.
    return { to: hostOf(wallet.stateOrigin()), sends: i18n.t("consent.state.sends", { case: wallet.noticeSummary()?.case_ref ?? "" }), never: i18n.t("consent.state.never") };
  }
  if (kind === "receipt") {
    return { to: hostOf(wallet.stateOrigin()), sends: i18n.t("consent.receipt.sends", { count }), never: i18n.t("consent.receipt.never") };
  }
  return { to: hostOf(origin), sends: i18n.t(`consent.${kind}.sends`, { month }), never: i18n.t(`consent.${kind}.never`) };
}
