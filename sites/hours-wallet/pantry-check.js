// Step 4's question "is this month ready?", asked of the organization's own published assistant.
//
// The page downloads the organization's agent network and runs it in this browser (fetch and run locally), one fixed
// question, one month. That assistant may then ask its own organization's records over MCP. The member says yes once,
// on the page, to exactly that; anything else the assistant tries to contact is refused here without a card.
//
// The AI explains, code decides: the verdict is read from what the records service answered, never from the
// assistant's sentence. When the assistant answers without asking the records, there is no verdict.

import { visible } from "./runtime/visible.js";

/** The one tool the member's yes covers. */
export const TOOL = "statement_readiness";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_WORDS = 600;

/**
 * What the organization's records said.
 *
 * @typedef {object} Records
 * @property {boolean} posted - The month's roster is posted, so a statement can be asked for.
 * @property {string} from - The first day a statement for the month can be asked for, or "".
 * @property {{ month: string, posted: boolean } | null} next - The month after it.
 * @property {{ name: string, phone: string }} coordinator - Whom to call.
 */

/**
 * One line of the trail, in the order things happened.
 *
 * @typedef {{ step: "agreed" | "downloaded" | "asked_records" | "records_answered" | "refused" | "answered", host?: string, agent?: string, tool?: string, month?: string, calls?: number, ms: number }} TrailStep
 */

/**
 * @param {string} month - `YYYY-MM`.
 * @param {string} lang - "en" or "es".
 * @returns {string} The fixed question. It names a month and nobody.
 */
export function question(month, lang) {
  return `Can volunteers request signed statements of hours for ${month} yet? Check your records. Use plain sentences, no Markdown.${lang === "es" ? " Answer in Spanish." : ""}`;
}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** @param {unknown} v @param {number} max @returns {string} Text from the organization, made safe to show and bounded. */
const words = (v, max) => (typeof v === "string" ? visible(v).trim().slice(0, max) : "");

/**
 * @param {string} text - What the records service answered.
 * @param {string} month - The month that was asked about.
 * @returns {Records | null} The facts, or null when it is not an answer about that month.
 */
export function readRecords(text, month) {
  /** @type {unknown} */
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(answer) || answer.period !== month || typeof answer.roster_closed !== "boolean") {
    return null;
  }
  const next = answer.next_month;
  const from = answer.statements_from;
  return {
    posted: answer.roster_closed,
    from: typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : "",
    next: isRecord(next) && typeof next.period === "string" && MONTH.test(next.period) && typeof next.roster_closed === "boolean" ? { month: next.period, posted: next.roster_closed } : null,
    coordinator: { name: words(answer.coordinator?.name, 60), phone: words(answer.coordinator?.phone, 30) },
  };
}

/**
 * Whether the member's one yes covers a request the assistant wants to make: this organization's own site, this tool,
 * this month and no other argument.
 *
 * @param {any} info - What the runtime would put on a consent card.
 * @param {string} origin - The organization's origin.
 * @param {string} month - The month agreed to.
 * @returns {boolean} True only for exactly that call.
 */
export function covered(info, origin, month) {
  try {
    const args = JSON.parse(info.argsText);
    return info.kind === "mcp" && info.phase === "call" && info.tool === TOOL && new URL(info.url).origin === origin && isRecord(args) && Object.keys(args).join() === "period" && args.period === month;
  } catch {
    return false;
  }
}

/**
 * Ask an organization's assistant whether a month is ready. Call it only after the member said yes.
 *
 * @param {object} options
 * @param {any} options.engine - A runtime engine of its own (not the chat's), with the page's network loaded.
 * @param {{ origin: string, network: string }} options.org - The organization, from the state's list.
 * @param {string} options.month - `YYYY-MM`.
 * @param {string} [options.lang] - The language to answer in.
 * @param {(trail: TrailStep[]) => void} [options.onStep] - Called as the trail grows.
 * @param {() => number} [options.now] - The clock, in milliseconds.
 * @returns {Promise<{ ok: boolean, records: Records | null, words: string, trail: TrailStep[] }>} `ok` is false when the assistant gave no answer. `records` is null when the records service was not asked or did not answer.
 */
export async function askReadiness({ engine, org, month, lang = "en", onStep = () => undefined, now = () => performance.now() }) {
  const began = now();
  /** @type {TrailStep[]} */
  const trail = [];
  /** @param {Omit<TrailStep, "ms">} step */
  const add = (step) => {
    trail.push({ ...step, ms: Math.max(0, Math.round(now() - began)) });
    onStep([...trail]);
  };
  const host = new URL(org.origin).host;
  let calls = 0;
  /** @type {Records | null} */
  let records = null;
  add({ step: "agreed", host });

  engine.onActionConfirm = async () => false;
  engine.onConsent = async (/** @type {any} */ info) => {
    if (covered(info, org.origin, month)) {
      return "allow";
    }
    add({ step: "refused", host: hostName(info?.url ?? info?.peerOrigin), tool: words(info?.tool, 60) });
    return "decline";
  };
  engine.trace.addEventListener("event", (/** @type {any} */ event) => {
    if (event.detail?.kind === "model_call" && event.detail.phase === "start") {
      calls += 1;
    }
  });
  const resolveMcp = engine.resolveMcp.bind(engine);
  engine.resolveMcp = async (/** @type {any[]} */ ...args) => {
    const client = await resolveMcp(...args);
    return {
      url: client.url,
      listTools: (/** @type {any} */ span) => client.listTools(span),
      callTool: async (/** @type {string} */ name, /** @type {any} */ given, /** @type {any} */ span) => {
        add({ step: "asked_records", host, tool: name, month });
        const text = await client.callTool(name, given, span);
        records = readRecords(text, month) ?? records;
        add({ step: "records_answered", host });
        return text;
      },
    };
  };

  const top = engine.top;
  const chain = [`${top.base}::${top.network.name}`];
  const limits = engine.limits;
  let said = "";
  try {
    const session = await engine.resolveRemote(`${org.origin}/${org.network}`, chain, null, top.manifest);
    add({ step: "downloaded", host, agent: words(session.network.findFrontMan(), 60) });
    const { result } = await session.invoke(
      { user_message: { type: "HUMAN", text: question(month, lang) }, sly_data: {} },
      { chain, composition: { remoteCalls: 1, peerCalls: new Map(), maxRemoteCalls: limits.maxRemoteCalls, maxCallsPerPeer: limits.maxCallsPerPeer, agentCalls: 0, maxAgentCalls: limits.maxAgentCalls, deadline: Date.now() + limits.deadlineMs, deadlineMs: limits.deadlineMs, calls: new Map() } },
    );
    // A failure inside the network comes back as a sentence, not as a result.
    said = isRecord(result) ? words(result.text, MAX_WORDS) : "";
  } catch (error) {
    console.error("Hours Wallet: the organization's assistant could not be asked", error);
  }
  if (said !== "") {
    add({ step: "answered", host, calls });
  }
  return { ok: said !== "" || records !== null, records, words: said, trail };
}

/** @param {unknown} url @returns {string} Its host, or "". */
function hostName(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return "";
  }
}

/**
 * An engine for one question: the page's own network and limits, and the AI settings the chat has now.
 *
 * @param {any} chat - The chat's engine, or null when the assistant has not loaded.
 * @param {string} siteBase - This page's folder.
 * @returns {Promise<any>} The engine, ready.
 */
export async function questionEngine(chat, siteBase) {
  const { Engine } = await import("./runtime/engine.js");
  const engine = new Engine({ originUrl: siteBase, sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href, byokKey: chat?.byokKey ?? "", routerOverride: chat?.routerOverride ?? "", modelOverride: chat?.modelOverride ?? "" });
  await engine.loadTop();
  return engine;
}
