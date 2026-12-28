// Shared setup for the counterfeit site's tests. Import it before anything that touches `document`.
// Never import a *.test.mjs file: its tests would run again.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { StubDocument } from "./stub_document.mjs";

/** The site folder, with a trailing slash. */
export const SITE_DIR = fileURLToPath(new URL("../", import.meta.url));

/** The repository root, with a trailing slash. */
export const REPO_DIR = fileURLToPath(new URL("../../../", import.meta.url));

/** The folder with the counterfeit's committed issuer config (kept out of the served site folder). */
export const ISSUER_DIR = `${REPO_DIR}workers/issuer/instances/helping-hands-hub/`;

/** The label every page and document of this site carries. */
export const LABEL = "Test counterfeit: fictional";

/** The local origins of the world, as in scripts/world-config.mjs. */
export const HUB_ORIGIN = "http://127.0.0.1:8085";
export const WALLET_ORIGIN = "http://localhost:8080";

/** The networks this site publishes, valid first. */
export const NETWORKS = Object.freeze({ valid: "helping_hands_hub", broken: "helping_hands_broken", loop: "helping_hands_loop" });

/**
 * @param {string} relative - A path inside the site folder.
 * @returns {Promise<string>} The file's text.
 */
export function readText(relative) {
  return readFile(new URL(`../${relative}`, import.meta.url), "utf8");
}

/**
 * @param {string} relative - A path inside the site folder.
 * @returns {Promise<any>} The parsed JSON.
 */
export async function readJson(relative) {
  return JSON.parse(await readText(relative));
}

/**
 * @returns {Promise<any>} The committed issuer config, parsed.
 */
export async function readIssuerConfig() {
  return JSON.parse(await readFile(`${ISSUER_DIR}helping-hands.config.json`, "utf8"));
}

/**
 * Give page scripts a DOM stand-in built from index.html, with the page's address set to the hub's origin.
 *
 * @returns {Promise<any>} The stand-in document.
 */
export async function installDocument() {
  globalThis.document = StubDocument.fromHtml(await readText("index.html"), `${HUB_ORIGIN}/`);
  return globalThis.document;
}
