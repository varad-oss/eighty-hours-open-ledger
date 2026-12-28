// The local topology of the demo world: which site runs where.
//
// Every site gets its own origin, so browser storage and CORS behave as they will when the
// sites are hosted on separate domains. The wallet uses the host name `localhost` and every
// other site `127.0.0.1`: the skill's runtime copies saved AI-provider setups, keys included,
// into a cookie that every page on the same host name can read, whatever its port. Keeping the
// wallet on its own host name stops the other sites from receiving that cookie. The five
// non-wallet sites share the host name `127.0.0.1`, so enter a key only on the wallet.
//
// Used by `scripts/dev-world.mjs`, the end-to-end tests and the per-site READMEs.

/**
 * One site in the local world.
 *
 * @typedef {object} WorldSite
 * @property {string} host - The host name browsers use: "localhost" or "127.0.0.1".
 * @property {number} port - The port the site is served on.
 * @property {string} origin - The site's origin, `http://<host>:<port>`.
 */

/**
 * @param {string} host - The host name.
 * @param {number} port - The port.
 * @returns {Readonly<WorldSite>} A frozen site entry.
 */
function site(host, port) {
  return Object.freeze({ host, port, origin: `http://${host}:${port}` });
}

/**
 * The local sites by short name.
 *
 * @type {Readonly<{ wallet: Readonly<WorldSite>, juniper: Readonly<WorldSite>, "tri-river": Readonly<WorldSite>, riverbend: Readonly<WorldSite>, "pca-vouchers": Readonly<WorldSite>, "helping-hands": Readonly<WorldSite> }>}
 */
export const WORLD = Object.freeze({
  wallet: site("localhost", 8080),
  juniper: site("127.0.0.1", 8081),
  "tri-river": site("127.0.0.1", 8082),
  riverbend: site("127.0.0.1", 8083),
  "pca-vouchers": site("127.0.0.1", 8084),
  "helping-hands": site("127.0.0.1", 8085),
});

/** The short names of the local sites. */
export const SITE_NAMES = Object.freeze(/** @type {Array<keyof typeof WORLD>} */ (Object.keys(WORLD)));

/**
 * The fixed one-time codes the local harness gives the fictional volunteer Maria (at the pantries, and at
 * the counterfeit Helping Hands Hub, whose code is for a test fixture) and, at the
 * clinic, one fictional patient with an exemption on file, for the alternate path), so the
 * walkthrough is repeatable. Every other roster member gets a random code at start-up.
 * These are demo values for fictional people; real deployments provision codes as a secret.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const DEMO_CODES = Object.freeze({
  "maria-alvarez-ng": "4821",
  "maria-alvarez-rk": "7305",
  "maria-alvarez-rb": "5139",
  "devon-okoro-rb": "6402",
  "maria-alvarez-hh": "9917",
});

/**
 * @param {string} name - A site's short name.
 * @returns {Readonly<WorldSite>} The site's entry. Throws Error for an unknown name.
 */
function entry(name) {
  if (!Object.hasOwn(WORLD, name)) {
    throw new Error(`unknown site "${name}"; the local sites are ${SITE_NAMES.join(", ")}`);
  }
  return WORLD[/** @type {keyof typeof WORLD} */ (name)];
}

/**
 * @param {string} name - A site's short name.
 * @returns {string} The site's origin, such as "http://127.0.0.1:8082".
 */
export function originOf(name) {
  return entry(name).origin;
}

/**
 * @param {string} name - A site's short name.
 * @returns {number} The port the site is served on.
 */
export function portOf(name) {
  return entry(name).port;
}
