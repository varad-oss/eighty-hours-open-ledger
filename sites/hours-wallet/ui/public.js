// The public pages' words, in the language the member chose in the wallet (or the browser's). Nothing else happens here.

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

/** Said again after the language changes; the home page sets it. */
let again = () => {};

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
    again();
  });
}
if (i18n.lang !== "en") {
  apply();
}
if (document.getElementById("stage")) {
  const { startHome } = await import("./home.js");
  const { startChat } = await import("./home-chat.js");
  const parts = [startHome(i18n), startChat(i18n)];
  again = () => parts.forEach((part) => part());
}
