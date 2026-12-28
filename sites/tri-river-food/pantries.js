// The facts this site publishes about the Tri-River Food Network and its two member sites.
//
// Everything here is FICTIONAL demo data. The pages (index.html, northgate/index.html,
// riverside/index.html) show the same facts as plain HTML, so they work with no script; the
// tests check that the two agree. The assistant reads these facts through the one read action,
// get_pantry_info (site-actions.js). Nothing in this module changes anything.

/**
 * One volunteer shift.
 *
 * @typedef {object} Shift
 * @property {string} id - A stable id, such as "ng-sat-choice".
 * @property {string} day - The weekday, such as "Saturday". The shift repeats every week.
 * @property {string} start - Start time, 24-hour `HH:MM`.
 * @property {string} end - End time, 24-hour `HH:MM`.
 * @property {string} role - What volunteers do.
 * @property {number} volunteersNeeded - How many volunteers the shift can use.
 */

/**
 * One member site: a pantry or a kitchen.
 *
 * @typedef {object} Pantry
 * @property {string} id - "northgate" or "riverside"; also its folder on the site.
 * @property {string} name - The name shown on its page.
 * @property {string} networkName - The name of its agent network.
 * @property {string} kind - What kind of site it is.
 * @property {string} whatItDoes - One or two plain sentences.
 * @property {string} address - Its (invented) street address.
 * @property {string} ein - Its (invented) nonprofit EIN, `99-NNNNNNN`.
 * @property {{ name: string, phone: string }} contact - The volunteer coordinator.
 * @property {Record<string, number>} declaredCapacityHours - Volunteer hours per `YYYY-MM` the site declares it can use.
 * @property {Shift[]} shifts - The weekly volunteer shifts.
 * @property {string[]} volunteerRules - What volunteers need to know.
 */

/**
 * How volunteers get their hours confirmed. It is the same for every member site.
 *
 * @type {Readonly<{ steps: string[], limits: string[] }>}
 */
export const HOURS_CONFIRMATION = Object.freeze({
  steps: [
    "Sign in and out with the shift lead at every shift.",
    "After the month ends, your coordinator adds your hours to the site's roster.",
    "Your coordinator gives you your volunteer ID and a code.",
    "Open Hours Wallet, choose this site and the month, and enter your volunteer ID and code. Hours Wallet asks this site's issuing service for your signed statement.",
    "If the ID and code match and the roster has hours for that month, you get a signed statement: the site's name and EIN, the month, the hours on the roster and your coordinator's phone number. Asking again for the same month returns the same statement, so hours never count twice.",
    "Each statement is also written to the site's public log, so anyone holding it can check that the site really issued it.",
  ],
  limits: [
    "This website and its assistant cannot issue, look up, check or change anyone's hours or statements. Hours Wallet makes the request, using your coordinator's code.",
    "A code is private to one volunteer. Never give it to the assistant or to anyone else.",
    "If a code is refused, or no hours are found for a month, ask your coordinator. The issuing service pauses a volunteer ID for a while after several wrong codes.",
  ],
});

/**
 * The network's office, which has no shifts of its own.
 *
 * @type {Readonly<{ name: string, phone: string, whatItDoes: string }>}
 */
export const NETWORK = Object.freeze({
  name: "Tri-River Food Network",
  phone: "555-0100",
  whatItDoes: "A regional food bank network. It collects and shares donated food, recruits volunteers for its member sites and vouches for them, so that volunteer hours can be checked.",
});

/** @type {Readonly<Record<string, Pantry>>} */
export const PANTRIES = Object.freeze({
  northgate: {
    id: "northgate",
    name: "Northgate Community Pantry",
    networkName: "northgate_pantry",
    kind: "client-choice food pantry",
    whatItDoes: "Neighbours walk the shelves and choose their own groceries. Volunteers receive and sort donations, pack produce boxes, run the distribution and restock.",
    address: "214 Millrace Lane, Northgate",
    ein: "99-1000001",
    contact: { name: "Dana Whitcomb", phone: "555-0142" },
    declaredCapacityHours: { "2026-10": 400, "2026-11": 400 },
    shifts: [
      { id: "ng-tue-receiving", day: "Tuesday", start: "09:00", end: "12:00", role: "Receiving and sorting donations", volunteersNeeded: 8 },
      { id: "ng-thu-produce", day: "Thursday", start: "13:00", end: "16:00", role: "Packing produce boxes", volunteersNeeded: 6 },
      { id: "ng-sat-choice", day: "Saturday", start: "08:30", end: "12:30", role: "Client-choice distribution", volunteersNeeded: 12 },
      { id: "ng-sat-restock", day: "Saturday", start: "12:30", end: "14:30", role: "Restocking and cleanup", volunteersNeeded: 4 },
    ],
    volunteerRules: [
      "Anyone under 18 needs a signed guardian form, which your coordinator gives you.",
      "Wear closed-toe shoes. The pantry lends aprons and gloves.",
      "Arrive ten minutes early and sign in with the shift lead.",
      "Tell the shift lead if you cannot lift full produce boxes; there is always other work.",
      "If you cannot come, call your coordinator the day before.",
    ],
  },
  riverside: {
    id: "riverside",
    name: "Riverside Community Kitchen",
    networkName: "riverside_kitchen",
    kind: "community kitchen",
    whatItDoes: "A community kitchen that cooks and serves free hot meals in its dining room. Volunteers prepare and cook meals, work the serving line and dining room, and run the dish room.",
    address: "88 Quay Street, Riverside",
    ein: "99-1000002",
    contact: { name: "Luis Ferreira", phone: "555-0177" },
    declaredCapacityHours: { "2026-10": 300, "2026-11": 300 },
    shifts: [
      { id: "rk-mon-prep", day: "Monday", start: "15:00", end: "19:00", role: "Meal prep and cooking", volunteersNeeded: 6 },
      { id: "rk-wed-serve", day: "Wednesday", start: "16:00", end: "19:30", role: "Serving line and dining room", volunteersNeeded: 8 },
      { id: "rk-fri-prep", day: "Friday", start: "15:00", end: "19:00", role: "Meal prep and cooking", volunteersNeeded: 6 },
      { id: "rk-sun-dish", day: "Sunday", start: "10:00", end: "13:00", role: "Dish room and deep clean", volunteersNeeded: 4 },
    ],
    volunteerRules: [
      "Cooking shifts need volunteers aged 18 or older. Volunteers aged 16 and 17 may work the serving line with a signed guardian form.",
      "Anyone under 18 needs a signed guardian form, which your coordinator gives you.",
      "Wear closed-toe shoes and tie back or cover your hair. The kitchen lends aprons and hair nets.",
      "Wash your hands before every shift, and stay home if you are unwell.",
      "Arrive fifteen minutes early on your first shift for a short orientation, and sign in with the shift lead.",
      "If you cannot come, call your coordinator the day before.",
    ],
  },
});

/** The ids of the member sites, in the order the pages list them. */
export const PANTRY_IDS = Object.freeze(Object.keys(PANTRIES));

/**
 * What one member site's answer holds: its facts, absolute links and the shared hours rules.
 *
 * @param {Pantry} pantry - The site's record.
 * @param {string} baseUrl - The site root, ending in "/".
 * @returns {Record<string, unknown>} A fresh plain object.
 */
function describePantry(pantry, baseUrl) {
  return structuredClone({
    id: pantry.id,
    name: pantry.name,
    kind: pantry.kind,
    whatItDoes: pantry.whatItDoes,
    address: pantry.address,
    ein: pantry.ein,
    coordinator: pantry.contact,
    pageUrl: new URL(`${pantry.id}/`, baseUrl).href,
    networkName: pantry.networkName,
    declaredCapacityHours: pantry.declaredCapacityHours,
    shifts: pantry.shifts,
    volunteerRules: pantry.volunteerRules,
  });
}

/**
 * Read the facts the pages publish. Changes nothing.
 *
 * @param {{ pantry?: string }} [args] - `pantry` limits the answer to one member site.
 * @param {string} [baseUrl] - The site root, ending in "/", used to make absolute links.
 * @returns {Record<string, unknown> | { ok: false, reason: string, field: string }} The facts, as fresh plain data, or a refusal that names the field.
 */
export function getPantryInfo(args = {}, baseUrl = "http://localhost/") {
  const wanted = args.pantry;
  if (wanted !== undefined && (typeof wanted !== "string" || !Object.hasOwn(PANTRIES, wanted))) {
    return { ok: false, reason: `Unknown pantry. Use one of: ${PANTRY_IDS.join(", ")}, or leave it out for all of them.`, field: "pantry" };
  }
  const ids = wanted === undefined ? PANTRY_IDS : [wanted];
  return structuredClone({
    ok: true,
    fictional: "Tri-River Food Network, its pantry and kitchen are fictional. This is demo data.",
    network: { ...NETWORK, pageUrl: new URL("./", baseUrl).href, networkName: "tri_river_food" },
    pantries: ids.map((id) => describePantry(PANTRIES[id], baseUrl)),
    hoursConfirmation: HOURS_CONFIRMATION,
  });
}
