// The assistant on the home page: the wallet's own network, vault and actions, so what it knows here it knows in the wallet.
// It is loaded when a visitor comes near it or once the page has been still for a moment, so the first screen never waits.

import { labelAssistant } from "./assistant-words.js";

/** @param {string} id @returns {any} The element. */
const $ = (id) => document.getElementById(id);

/** @param {import("../i18n.js").I18n} i18n - The page's words. @returns {() => void} Say its words again, in the current language. */
export function startChat(i18n) {
  const app = $("agent-app");
  /** @type {import("../session.js").Session | null} */
  let session = null;
  let asked = false;

  function say() {
    session?.i18n.setLang(i18n.lang);
    for (const button of document.querySelectorAll("[data-ask]")) button.textContent = i18n.t(button.getAttribute("data-ask") ?? "");
    if (session !== null) labelAssistant(app, (key) => i18n.t(key));
  }
  async function load() {
    if (asked) return;
    asked = true;
    // The session first: it records this page's requests and gives the assistant's actions the member's wallet.
    const { getSession } = await import("../session.js");
    session = await getSession();
    session.i18n.setLang(i18n.lang);
    // The state's form is drawn in the wallet, not here.
    session.showsForm = false;
    await import("../site.js");
    new MutationObserver(say).observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-turn-active"] });
    say();
    $("asks").hidden = document.getElementById("ns-input") === null;
  }
  const begin = () => load().catch((error) => {
    console.error("The assistant could not load", error);
    $("assistant-status").setAttribute("data-i18n", "chat.status.failed");
    $("assistant-status").textContent = i18n.t("chat.status.failed");
  });

  for (const button of document.querySelectorAll("[data-ask]")) {
    button.addEventListener("click", () => {
      const input = /** @type {HTMLInputElement | null} */ (document.getElementById("ns-input"));
      // One question at a time: while an answer is on its way, a second press does nothing.
      if (input === null || app.querySelector(".ns-inputbar")?.getAttribute("data-turn-active") === "true") return;
      input.value = button.textContent ?? "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      $("ns-send").click();
      app.querySelector('[data-ns-slot="chat"]')?.scrollIntoView({ block: "nearest" });
    });
  }
  new IntersectionObserver((entries, watcher) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    watcher.disconnect();
    void begin();
  }, { rootMargin: "100% 0px" }).observe(app);
  setTimeout(begin, 4000);
  say();
  return say;
}
