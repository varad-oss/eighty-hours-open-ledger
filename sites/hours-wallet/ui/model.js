// Constants the page uses. Demo values are for the fictional volunteer Maria and match the local demo world's
// fixed coordinator codes (scripts/world-config.mjs); they open nothing real.

/** How many steps the page has. */
export const STEP_COUNT = 5;

/** The tags the state's form may use when it is shown on the page. Everything else is dropped. */
export const FORM_TAGS = Object.freeze(["p", "h1", "h2", "h3", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "ul", "ol", "li", "strong", "em", "br", "span", "div"]);

/** Fictional demo values the "fill in" buttons use. */
export const DEMO = Object.freeze({
  name: "Maria Alvarez",
  clinic: Object.freeze({ id: "maria-alvarez-rb", code: "5139" }),
  pantries: Object.freeze({
    northgate_pantry: Object.freeze({ id: "maria-alvarez-ng", code: "4821" }),
    riverside_kitchen: Object.freeze({ id: "maria-alvarez-rk", code: "7305" }),
  }),
});
