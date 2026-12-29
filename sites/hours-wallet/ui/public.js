// The public pages' words, in the language the member chose in the wallet (or the browser's). Nothing else happens here.

import { seal } from "../design/seal.js";
import { I18n, loadDictionaries } from "../i18n.js";

const KEY = "hours-wallet-lang";

const saved = (() => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
})();
const i18n = new I18n(await loadDictionaries(), saved ?? (navigator.language?.toLowerCase().startsWith("es") ? "es" : "en"));

/** Put the words on the page. */
function apply() {
  document.documentElement.lang = i18n.lang;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = i18n.t(el.getAttribute("data-i18n") ?? "");
  }
  for (const el of document.querySelectorAll("[data-i18n-label]")) {
    el.setAttribute("aria-label", i18n.t(el.getAttribute("data-i18n-label") ?? ""));
  }
  for (const el of document.querySelectorAll("img[data-i18n-alt]")) {
    el.setAttribute("alt", i18n.t(el.getAttribute("data-i18n-alt") ?? ""));
  }
  for (const el of document.querySelectorAll("img[data-img]")) {
    el.setAttribute("src", (el.getAttribute("data-img") ?? "").replace("{lang}", i18n.lang));
  }
  for (const button of document.querySelectorAll(".lang-btn")) {
    button.setAttribute("aria-pressed", String(button.getAttribute("data-lang") === i18n.lang));
  }
}

for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".lang-btn"))) {
  button.disabled = false;
  button.addEventListener("click", () => {
    i18n.setLang(button.getAttribute("data-lang") ?? "en");
    try {
      localStorage.setItem(KEY, i18n.lang);
    } catch {
      // Storage is blocked: the choice lasts for this page.
    }
    apply();
  });
}
if (i18n.lang !== "en") {
  apply();
}
// The example statement on the home page: its seal is drawn from an example signature.
document.querySelector("[data-seal]")?.append(seal("example signature 7"));
