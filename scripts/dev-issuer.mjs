// Turn a committed issuer configuration into one the local world can run.
//
// A committed `workers/issuer/instances/<site>/<name>.config.json` holds only non-secret fields. For local runs this
// module adds what a deploy supplies as secrets or per-environment settings: the signing key
// (from `.dev-keys/`), codes, the local origin, the wallet's origin as the only
// allowed browser origin, and `debug: true`. Nothing it adds is ever written to a file.

import { readFile } from "node:fs/promises";
import { randomInt } from "node:crypto";

import { withDemoCommitments } from "./demo-identity.mjs";
import { getDevKeys } from "./dev-keys.mjs";

/** @typedef {import("@ohl/issuer-worker/src/handler.js").IssuerConfig} IssuerConfig */

/** Fields a committed config must not contain: they are secrets, supplied at run time. */
const SECRET_FIELDS = ["privateJwk", "codes"];

/**
 * Give every roster member a code: the fixed code when there is one, else a random
 * four-digit code. Fixed codes for people who are not on the roster are ignored.
 *
 * @param {string[]} rosterIds - The roster ids.
 * @param {Record<string, string>} [fixed] - Fixed codes by roster id (the demo codes for the fictional Maria).
 * @returns {Record<string, string>} The code for each roster id.
 */
export function makeDevCodes(rosterIds, fixed = {}) {
  /** @type {Record<string, string>} */
  const codes = {};
  for (const id of rosterIds) {
    codes[id] = Object.hasOwn(fixed, id) ? fixed[id] : String(randomInt(1000, 10000));
  }
  return codes;
}

/**
 * Build the full local issuer configuration from a committed file.
 *
 * @param {object} options - What to read and how to fill it in.
 * @param {string} options.file - The committed config file (JSON, no secrets).
 * @param {string} options.keysName - The name of the development key pair to sign with.
 * @param {string} [options.keysDir] - Where development keys are stored (default `.dev-keys/`).
 * @param {string} options.origin - The origin the site is served on, which replaces the deploy placeholder.
 * @param {string} options.walletOrigin - The browser origin allowed to call the issuer.
 * @param {boolean} [options.allowSelfOrigin] - Also allow the site's own origin to call the issuer, for a site whose own page calls its issuer (the counterfeit's "get my certificate" form). Default false.
 * @param {Record<string, string>} [options.fixedCodes] - Fixed codes by roster id. They are public (the demo codes), so their
 *   holders are signed for the demo's commitment only (demo-identity.mjs), as when hosted.
 * @returns {Promise<{ issuer: IssuerConfig, codes: Record<string, string> }>} The configuration the handler takes, and the codes it holds. Throws Error when the file holds a secret.
 */
export async function devIssuer({ file, keysName, keysDir, origin, walletOrigin, allowSelfOrigin = false, fixedCodes = {} }) {
  const committed = JSON.parse(await readFile(file, "utf8"));
  for (const field of SECRET_FIELDS) {
    if (Object.hasOwn(committed, field)) {
      throw new Error(`${file} must not contain ${field}: keys and codes are secrets and never go in a committed file`);
    }
  }
  const keys = await getDevKeys(keysName, keysDir === undefined ? undefined : { dir: keysDir });
  const codes = makeDevCodes(Object.keys(committed.roster ?? {}), fixedCodes);
  const config = {
    ...committed,
    origin,
    publicJwk: keys.publicJwk,
    privateJwk: keys.privateJwk,
    allowedOrigins: allowSelfOrigin ? [walletOrigin, origin] : [walletOrigin],
    debug: true,
    codes,
  };
  const issuer = await withDemoCommitments(config, Object.keys(fixedCodes));
  return { issuer, codes };
}

/**
 * The text the dev server prints at start-up. Codes are included only when asked for,
 * because anyone who can see the console could otherwise collect volunteers' hours.
 *
 * @param {{ origin: string, issuers: Array<{ basePath?: string, codes: Record<string, string> }>, showCodes: boolean }} options - The site's origin, its issuers and whether to print codes.
 * @returns {string} The lines to print.
 */
export function describeStartup({ origin, issuers, showCodes }) {
  const lines = [`Serving ${origin}/`];
  for (const issuer of issuers) {
    lines.push(`  issuer at ${origin}${issuer.basePath ?? ""}  (POST /issue, GET /.well-known/attest-keys.json, attest-log.json)`);
    if (showCodes) {
      for (const [rosterId, code] of Object.entries(issuer.codes)) {
        lines.push(`    code  ${rosterId}  ${code}`);
      }
    }
  }
  if (!showCodes) {
    lines.push("Codes are hidden. Start with DEV_SHOW_CODES=1 to print them.");
  }
  return lines.join("\n");
}
