// The words on the assistant's own controls, for the wallet and the home page.

/**
 * Put the member's language on the assistant's own controls. The runtime builds them in English and rewrites some while
 * it answers, so this runs again when they change; it writes only what differs, so it cannot set itself off.
 *
 * @param {HTMLElement} app - The assistant's place on the page.
 * @param {(key: string) => string} t - The page's words.
 */
export function labelAssistant(app, t) {
  const busy = app.querySelector(".ns-inputbar")?.getAttribute("data-turn-active") === "true";
  const words = /** @type {const} */ ([
    ["#ns-send", busy ? "chat.update" : "chat.send"],
    ["#ns-newchat", "chat.new"],
    [".ns-agents > h3", "chat.agents"],
  ]);
  for (const [selector, key] of words) {
    const el = app.querySelector(selector);
    if (el !== null && el.textContent !== t(key)) {
      el.textContent = t(key);
    }
  }
  // These two hold other words at times (the member's own model, a partner's role), so only the runtime's own are changed.
  for (const [selector, key, english] of /** @type {const} */ ([[".ns-llmbadge", "chat.free", "Free assistant"], [".ns-arole", "chat.role", "your concierge"]])) {
    const el = app.querySelector(selector);
    if (el !== null && (el.textContent === english || el.getAttribute("data-was") === english) && el.textContent !== t(key)) {
      el.setAttribute("data-was", english);
      el.removeAttribute("title");
      el.textContent = t(key);
    }
  }
  app.querySelector(".ns-agents > h3")?.setAttribute("aria-level", "2");
  app.querySelector("#ns-send")?.removeAttribute("title");
  app.querySelector("#ns-newchat")?.removeAttribute("title");
  const input = app.querySelector("#ns-input");
  input?.setAttribute("aria-label", t("chat.input"));
  input?.setAttribute("placeholder", t(busy ? "chat.placeholder.busy" : "chat.placeholder"));
  // The conversation scrolls, so the keyboard must be able to reach it.
  const messages = app.querySelector("#ns-msgs");
  if (messages !== null && messages.getAttribute("aria-label") !== t("chat.messages")) {
    messages.setAttribute("tabindex", "0");
    messages.setAttribute("aria-label", t("chat.messages"));
    if (!messages.hasAttribute("role")) {
      messages.setAttribute("role", "log");
    }
  }
}
