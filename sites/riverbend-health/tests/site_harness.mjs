// Shared setup for the site's tests: the DOM stand-in, the networks and the action registry.
//
// Import this module before anything that touches `document`. Each test file runs in its own
// process, so each gets its own page. Never import a *.test.mjs file: its tests would run again.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { ActionRegistry } from "../runtime/actions.js";
import { AgentNetwork } from "../runtime/kernel.js";
import { buildToolTable } from "../runtime/runner.js";
import { TraceBus } from "../runtime/trace.js";
import { StubDocument } from "./stub_document.mjs";
import { StubOption } from "./stub_option.mjs";

/** The site folder, with a trailing slash. */
export const SITE_DIR = fileURLToPath(new URL("../", import.meta.url));

/**
 * The folder with this site's issuer config. It lives outside the site folder, so the roster and
 * its private notes are never published with the site: `workers/issuer/instances/<site>/<issuer>.config.json`.
 */
export const ISSUER_DIR = fileURLToPath(new URL("../../../workers/issuer/instances/riverbend-health/", import.meta.url));

/** The Medicaid rules bundle the state publishes: its `exemption_categories` are the only categories the clinic may use. */
export const BUNDLE_PATH = fileURLToPath(new URL("../../../packages/ledger/test/fixtures/medicaid-ce-bundle.json", import.meta.url));

/** The page's address in the tests. site.js gives its own dialog only to actions from this origin. */
export const BASE = "http://localhost:8080";

/** The one network published from this site, and its front agent. */
export const FRONT = Object.freeze({ riverbend_health: "front_desk" });

/** The network the site's own page runs (the manifest's first and only network). */
export const TOP = "riverbend_health";

/** The site's one action. */
export const READ_ACTION = "get_clinic_info";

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

/** The path of the clinic's committed issuer config. */
export const ISSUER_CONFIG_PATH = `${ISSUER_DIR}riverbend.config.json`;

/**
 * @returns {Promise<any>} The clinic's committed issuer config, parsed.
 */
export async function readIssuerConfig() {
  return JSON.parse(await readFile(ISSUER_CONFIG_PATH, "utf8"));
}

/**
 * @returns {Promise<string[]>} The `exemption_categories` of the state's Medicaid rules bundle.
 */
export async function bundleCategories() {
  return JSON.parse(await readFile(BUNDLE_PATH, "utf8")).exemption_categories;
}

/**
 * Give page scripts a DOM stand-in built from index.html, with the page's address set to BASE.
 *
 * @returns {Promise<any>} The stand-in document.
 */
export async function installDocument() {
  globalThis.document = StubDocument.fromHtml(await readText("index.html"), `${BASE}/`);
  globalThis.Option = StubOption;
  return globalThis.document;
}

/**
 * Read a published network and the manifest.
 *
 * @param {string} [name] - The network name (default the site's own).
 * @returns {Promise<{ config: any, manifest: any, network: AgentNetwork, name: string }>} The loaded network.
 */
export async function loadNetwork(name = TOP) {
  const config = await readJson(`${name}.network.json`);
  const manifest = await readJson("agent-manifest.json");
  return { config, manifest, network: new AgentNetwork(config, name), name };
}

/**
 * @param {string} [name] - The network name.
 * @returns {{ base: string, network: string }} The scope the site's actions are registered under.
 */
export function scope(name = TOP) {
  return { base: BASE, network: name };
}

/**
 * Create a registry with the site's actions registered, as the runtime does.
 *
 * @param {string} [name] - The network the actions belong to.
 * @returns {Promise<ActionRegistry>} The registry.
 */
export async function makeRegistry(name = TOP) {
  await installDocument();
  const { registerActions } = await import("../site-actions.js");
  const registry = new ActionRegistry();
  await registerActions({ register: registry.register.bind(registry, scope(name)) });
  return registry;
}

/**
 * @param {ActionRegistry} registry - The registry.
 * @param {string} name - An action name.
 * @returns {string} Its reference. Throws Error when it is not registered.
 */
export function actionRef(registry, name) {
  for (const entry of registry.catalog(scope())) {
    if (entry.name === name) {
      return entry.ref;
    }
  }
  throw new Error(`Action ${name} is not registered.`);
}

/**
 * Approve every confirmation.
 *
 * @returns {Promise<boolean>} True.
 */
export async function approve() {
  return true;
}

/**
 * Run an action through the registry, as the runtime does, and return the receipt's result.
 *
 * @param {ActionRegistry} registry - The registry.
 * @param {string} name - The action name.
 * @param {Record<string, unknown>} args - The arguments.
 * @returns {Promise<any>} The first receipt.
 */
export async function runAction(registry, name, args) {
  const plan = registry.prepare({ kind: "action", action: actionRef(registry, name), arguments: args });
  return (await registry.execute(plan, approve, "test"))[0];
}

/**
 * Build the context the engine would pass to runAgent.
 *
 * @param {{ network: AgentNetwork, manifest: any }} loaded - The loaded network.
 * @param {ActionRegistry} registry - The registry.
 * @param {any} model - A scripted model.
 * @param {(items: any[]) => Promise<boolean>} [confirm] - The confirmation callback, or none.
 * @returns {any} The runner context.
 */
export function runnerContext(loaded, registry, model, confirm) {
  return {
    network: loaded.network,
    manifest: loaded.manifest,
    actions: registry,
    baseOrigin: BASE,
    displayOrigin: new URL(BASE).host,
    trace: new TraceBus(),
    isTop: true,
    frontMan: loaded.network.findFrontMan(),
    history: [],
    llm: model,
    confirmWebsiteActions: confirm,
  };
}

/**
 * Find the front agent's tool for a website action.
 *
 * @param {{ network: AgentNetwork }} loaded - The loaded network.
 * @param {any} ctx - The runner context.
 * @param {string} name - The action name, without "website_".
 * @returns {Promise<any>} The tool entry, or undefined when the front agent is not offered it.
 */
export async function websiteTool(loaded, ctx, name) {
  const spec = loaded.network.getAgentSpec(loaded.network.findFrontMan());
  const table = await buildToolTable(ctx, spec, [], null);
  return table.toolByName.get(`website_${name}`);
}
