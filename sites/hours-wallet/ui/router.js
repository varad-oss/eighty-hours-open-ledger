// The wallet's destinations (docs/adr/0001). A route is what follows "#/": "today", or "statement/<id>" for one object.

/** Destinations and the navigation entry each belongs to. */
const VIEWS = Object.freeze({ today: "today", statements: "statements", statement: "statements", diary: "diary", exemptions: "exemptions", report: "report", letters: "letters", letter: "letters", ask: "ask", data: "data", more: "more" });

/** On a phone, these sit under More. */
const UNDER_MORE = Object.freeze(["exemptions", "letters", "ask", "data"]);

/**
 * @param {string} hash - The address bar's hash.
 * @returns {{ view: keyof typeof VIEWS, id: string }} The destination ("today" for anything unknown) and the object's id, if any.
 */
export function readRoute(hash) {
  const [name, ...rest] = hash.replace(/^#\/?/, "").split("/");
  if (!Object.hasOwn(VIEWS, name)) {
    return { view: "today", id: "" };
  }
  try {
    return { view: /** @type {keyof typeof VIEWS} */ (name), id: decodeURIComponent(rest.join("/")) };
  } catch {
    return { view: /** @type {keyof typeof VIEWS} */ (name), id: "" };
  }
}

/** @returns {{ view: keyof typeof VIEWS, id: string }} Where the member is now. */
export const here = () => readRoute(location.hash);

/**
 * Show one destination and mark it in the navigation.
 *
 * @param {{ view: keyof typeof VIEWS }} route - Where to go.
 */
export function showView({ view }) {
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-view]"))) {
    el.hidden = el.getAttribute("data-view") !== view;
  }
  const entry = VIEWS[view];
  for (const a of document.querySelectorAll("[data-route]")) {
    const target = a.getAttribute("data-route");
    const current = target === entry || (target === "more" && UNDER_MORE.includes(entry));
    if (current) {
      a.setAttribute("aria-current", "page");
    } else {
      a.removeAttribute("aria-current");
    }
  }
}

/** @param {string} route - Where to go, such as "report". */
export function go(route) {
  location.hash = `#/${route}`;
}
