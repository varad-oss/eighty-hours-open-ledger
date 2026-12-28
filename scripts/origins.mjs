// Where the demo is hosted: the one file `deploy/origins.json`, read and checked.
//
// Every hosted address comes from that file. `scripts/deploy.mjs build` writes it into each site, and
// signs for it when given hosting keys.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The committed config file. */
export const ORIGINS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "deploy", "origins.json");

/** The sites that are Cloudflare Pages projects, by folder name. */
export const HOSTED_SITES = Object.freeze(["hours-wallet", "juniper-coverage", "tri-river-food", "riverbend-health", "pca-vouchers", "helping-hands-hub"]);
/** The services that have an origin of their own. */
export const HOSTED_WORKERS = Object.freeze(["wallet-proxy", "juniper-state"]);

/** @typedef {{ sites: Record<string, string>, workers: Record<string, string> }} Origins */

/**
 * @param {unknown} value - A configured address.
 * @returns {boolean} True for a public https origin, written as an origin (no path, port is allowed), that is not this
 *   computer and not the repository's "not deployed yet" name.
 */
export function isHostedOrigin(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    const host = url.hostname;
    return url.protocol === "https:" && url.origin === value && host !== "localhost" && !host.endsWith(".localhost") && !/^(127\.|0\.|\[)/.test(host) && host !== "example.workers.dev" && !host.endsWith(".example.workers.dev");
  } catch {
    return false;
  }
}

/**
 * Check the parsed config.
 *
 * @param {any} data - The parsed file.
 * @returns {Origins} The sites and workers. Throws Error naming every problem.
 */
export function checkOrigins(data) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Origins} */
  const out = { sites: {}, workers: {} };
  for (const [group, names] of /** @type {const} */ ([["sites", HOSTED_SITES], ["workers", HOSTED_WORKERS]])) {
    for (const name of names) {
      const origin = data?.[group]?.[name];
      if (isHostedOrigin(origin)) {
        out[group][name] = origin;
      } else {
        problems.push(`${group}.${name} must be a public https origin such as "https://name.pages.dev" (found ${JSON.stringify(origin)})`);
      }
    }
    for (const name of Object.keys(data?.[group] ?? {})) {
      if (!names.includes(name)) {
        problems.push(`${group}.${name} is not a known name`);
      }
    }
  }
  const all = [...Object.values(out.sites), ...Object.values(out.workers)];
  if (new Set(all).size !== all.length) {
    problems.push("every site and worker needs its own origin");
  }
  if (problems.length > 0) {
    throw new Error(`deploy/origins.json: ${problems.join("; ")}`);
  }
  return out;
}

/**
 * @param {string} [file] - The config file.
 * @returns {Promise<Origins>} The checked config. Throws Error for a missing, unreadable or bad file.
 */
export async function loadOrigins(file = ORIGINS_FILE) {
  return checkOrigins(JSON.parse(await readFile(file, "utf8")));
}

/**
 * The hosted origins the two signing scripts need, keyed as they key them: the issuer instance folders (which are
 * named like their sites) and Juniper itself.
 *
 * @param {Origins} origins - The config.
 * @returns {Record<string, string>} Origin by name.
 */
export function signingOrigins(origins) {
  return {
    "tri-river-food": origins.sites["tri-river-food"],
    "riverbend-health": origins.sites["riverbend-health"],
    "juniper-coverage": origins.sites["juniper-coverage"],
  };
}
