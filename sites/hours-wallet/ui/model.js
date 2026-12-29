// Constants the page uses. Demo values are for the fictional volunteer Maria and match the local demo world's
// fixed coordinator codes (scripts/world-config.mjs); they open nothing real.

/** The tags the state's form may use when it is shown on the page. Everything else is dropped. */
export const FORM_TAGS = Object.freeze(["p", "h1", "h2", "h3", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "ul", "ol", "li", "strong", "em", "br", "span", "div"]);

/** Fictional demo values the "fill in" buttons use. */
export const DEMO = Object.freeze({
  name: "Maria Alvarez",
  // The day the sample notice's story happens. The page says so wherever it counts days.
  today: "2026-11-05",
  // Shifts from the two sites' published tables. Northgate signed 52 hours; these notes say 55, so one shift is missing.
  shifts: Object.freeze([
    ["northgate_pantry", ["06", "13", "20", "27"], "09:00", "12:00"],
    ["northgate_pantry", ["01", "08", "15", "22", "29"], "13:00", "16:00"],
    ["northgate_pantry", ["03", "10", "17", "24", "31"], "08:30", "12:30"],
    ["northgate_pantry", ["03", "10", "17", "24"], "12:30", "14:30"],
    ["riverside_kitchen", ["05", "12", "19", "26"], "15:00", "19:00"],
    ["riverside_kitchen", ["02", "09", "16", "23"], "15:00", "19:00"],
  ]),
  clinic: Object.freeze({ id: "maria-alvarez-rb", code: "5139" }),
  pantries: Object.freeze({
    northgate_pantry: Object.freeze({ id: "maria-alvarez-ng", code: "4821" }),
    riverside_kitchen: Object.freeze({ id: "maria-alvarez-rk", code: "7305" }),
  }),
});
