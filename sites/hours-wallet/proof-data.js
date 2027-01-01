// What the proof page shows, worked out from the wallet's real configuration and its real request log. No page, no
// network: proof.js draws it.
import { selectTopRouter } from "./runtime/engine.js";
import { AgentNetwork, allowedDownstreamSly, filterSlyData, isExternalAgent, isMcpTool } from "./runtime/kernel.js";
import { CHAT_SLY_FIELDS } from "./sly.js";

/**
 * The fields the assistant runtime's own chat puts in `sly_data` by itself (runtime/ui.js): none since patch 0007.
 * What this page's chat adds is sly.js. A test fails if the runtime starts to add one of its own.
 */
export const RUNTIME_SLY_FIELDS = Object.freeze(/** @type {string[]} */ ([]));

/** The four things an organisation is sent for a signed statement. */
export const ISSUE_FIELDS = Object.freeze(["roster_id", "code", "period", "subject_commitment"]);

const PERIOD = /^\d{4}-\d{2}-\d{2} \/ \d{4}-\d{2}-\d{2}$/;
const COMMITMENT = /^[0-9a-f]{64}$/;

/**
 * Which model server the assistant would call now, chosen by the runtime's own function. Only whether a key is set
 * is returned, never any part of it.
 *
 * @param {any} manifest - The wallet's published manifest.
 * @param {{ key: string, router: string | null, model: string }} setup - The setup this tab uses (runtime/byok.js).
 * @returns {{ host: string, free: boolean, keySet: boolean, placeholder: boolean, error?: true }} The route.
 */
export function routeInfo(manifest, setup) {
  const keySet = !!setup.key && setup.key !== "demo";
  try {
    const route = selectTopRouter(manifest, setup.router || "", setup.key, setup.model);
    const host = new URL(route.baseUrl).host;
    return { host, free: route.keyless === true, keySet, placeholder: /\.example(\.workers\.dev)?$/.test(host) };
  } catch {
    return { host: "", free: false, keySet, placeholder: false, error: true };
  }
}

/**
 * What `sly_data` may carry to a partner, from the network's own `allow` block and the runtime's own filter.
 *
 * @param {any} config - The wallet's published network.
 * @param {readonly string[]} vaultFields - Everything the wallet keeps.
 * @returns {{ allowed: string[], passes: string[], withheld: string[], partners: string[], mcp: string[] }} The facts.
 */
export function slyFacts(config, vaultFields) {
  const network = new AgentNetwork(structuredClone(config), "hours_wallet");
  // The runtime applies the rule of the agent that makes the call, so these are the rules of the agents with partners.
  const callers = (config.tools ?? []).filter((/** @type {any} */ agent) => (agent.tools ?? []).some((/** @type {any} */ t) => isExternalAgent(t) && !isMcpTool(t)));
  const allowed = [...new Set(callers.flatMap((/** @type {any} */ agent) => allowedDownstreamSly(network.getAgentSpec(agent.name)) ?? []))];
  const known = [...vaultFields, ...RUNTIME_SLY_FIELDS, ...CHAT_SLY_FIELDS, "http_headers"];
  const passes = Object.keys(filterSlyData(Object.fromEntries(known.map((k) => [k, true])), allowed));
  const tools = (config.tools ?? []).flatMap((/** @type {any} */ agent) => agent.tools ?? []);
  return {
    allowed,
    passes,
    withheld: known.filter((k) => !passes.includes(k)),
    partners: [...new Set(tools.filter((/** @type {any} */ t) => isExternalAgent(t) && !isMcpTool(t)))],
    mcp: [...new Set(tools.filter((/** @type {any} */ t) => isMcpTool(t)).map((/** @type {any} */ t) => (typeof t === "string" ? t : t.url)))],
  };
}

/**
 * @param {Array<Record<string, any>>} entries - The log.
 * @returns {Array<Record<string, any>>} The requests for a signed statement the wallet made.
 */
export function organisationRequests(entries) {
  return entries.filter((e) => e.type === "request" && e.why === "issue" && e.by === "wallet");
}

/**
 * Where an organisation would repeat back the last request it received. Only the local demo world's issuers do; a
 * hosted one keeps that off, because it holds one request for everyone.
 *
 * @param {Record<string, any>} entry - A logged request for a signed statement.
 * @param {{ profile: string, allowedPeers: readonly string[] }} config - The wallet's configuration.
 * @returns {string | null} The address, or null.
 */
export function echoAddress(entry, { profile, allowedPeers }) {
  if (profile !== "local" || !allowedPeers.includes(entry.origin) || !entry.path.endsWith("/issue")) {
    return null;
  }
  return `${entry.origin}${entry.path.slice(0, -"/issue".length)}/debug/last-request`;
}

/**
 * @param {unknown} body - What the organisation echoed.
 * @returns {{ fields: string[], period: string | null, commitment: string | null } | null} Field names, the month and the fingerprint. No other value is kept.
 */
export function readEcho(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const echo = /** @type {Record<string, any>} */ (body);
  const period = `${echo.period?.start} / ${echo.period?.end}`;
  return {
    fields: Object.keys(echo).filter((k) => /^[a-z][a-z0-9_]{0,39}$/.test(k)).slice(0, 20),
    period: PERIOD.test(period) ? period : null,
    commitment: typeof echo.subject_commitment === "string" && COMMITMENT.test(echo.subject_commitment) ? echo.subject_commitment : null,
  };
}

/**
 * @param {Array<Record<string, any>>} entries - The log.
 * @returns {Array<{ origin: string, why: string[], count: number, last: number }>} One row per origin contacted, in the order first contacted.
 */
export function originSummary(entries) {
  /** @type {Map<string, { origin: string, why: string[], count: number, last: number }>} */
  const rows = new Map();
  for (const e of entries) {
    if (e.type === "ask") {
      continue;
    }
    const row = rows.get(e.origin) ?? { origin: e.origin, why: [], count: 0, last: 0 };
    const why = e.type === "request" ? e.why : e.type;
    if (!row.why.includes(why)) row.why.push(why);
    row.count += 1;
    row.last = Math.max(row.last, e.at);
    rows.set(e.origin, row);
  }
  return [...rows.values()];
}
