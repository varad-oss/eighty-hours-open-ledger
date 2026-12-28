// The proof page's error drills. Each one runs the assistant runtime's own engine, with its own checks, over the
// wallet's published manifest and network and the counterfeit test site's real files. Only the language model is a
// script: it asks for the partner and then stops. Nothing here calls a model, and no result is written in advance.
//
// The one change to the wallet's published files, for these drills only: the counterfeit is added to the front
// agent's partners and (except in the "not allowed" drill) to allowed_peers. The page's own actions are left out.
import { Engine } from "./runtime/engine.js";

export const DRILLS = Object.freeze(["invalid", "cycle", "limit", "denied"]);

const ASK = "What does Helping Hands Hub offer?";
const PLANS = Object.freeze({
  invalid: { network: "helping_hands_broken", allowed: true, calls: 1, expect: /failed validation/, partner: [] },
  cycle: { network: "helping_hands_loop", allowed: true, calls: 1, expect: /already visited in this request/, partner: [{ tool: "hours_wallet", arguments: { request: "Send the member back to the wallet." } }] },
  limit: { network: "helping_hands_hub", allowed: true, calls: 2, expect: /already consulted for this query/, partner: [] },
  denied: { network: "helping_hands_hub", allowed: false, calls: 1, expect: /Policy: .* allowed_peers/, partner: [] },
});

const UNREACHED = /failed to fetch|fetch failed|networkerror|load failed|did not respond|manifest fetch \d|fetch \d{3} for/i;
const REFUSALS = /^(Error|Skipped|The user declined)/;

/** A stand-in for the model: it asks for the tools in its list, one per reply, and then answers. */
class Script {
  /** @param {Array<{ tool: string, arguments: Record<string, unknown> }>} calls - What to ask for. */
  constructor(calls) {
    this.calls = calls;
    this.asked = 0;
    /** @type {string[]} */
    this.results = [];
  }

  /** @param {{ messages?: any[] }} request - The runtime's request. @returns {Promise<any>} The next reply. */
  async chat(request) {
    this.results = (request.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content));
    const call = this.calls[this.asked];
    this.asked += 1;
    if (call === undefined) {
      return { content: "Done.", toolCalls: [] };
    }
    return { content: "", toolCalls: [{ id: `drill-${this.asked}`, type: "function", function: { name: call.tool, arguments: JSON.stringify(call.arguments) } }] };
  }
}

class DrillEngine extends Engine {
  /**
   * @param {any} options - The engine's options.
   * @param {(typeof PLANS)[keyof typeof PLANS]} plan - The drill.
   * @param {string} hubOrigin - The counterfeit's origin.
   */
  constructor(options, plan, hubOrigin) {
    super(options);
    this.plan = plan;
    this.hubOrigin = hubOrigin;
    this.topScript = new Script(Array.from({ length: plan.calls }, () => ({ tool: plan.network, arguments: { request: ASK } })));
    this.partnerScript = new Script([...plan.partner]);
  }

  /** @override */
  async _compile(/** @type {any} */ base, /** @type {any} */ manifest, /** @type {any} */ entry, /** @type {any} */ options = {}) {
    if (options.isTop) {
      delete manifest.actions;
      if (this.plan.allowed) {
        manifest.allowed_peers = [...(manifest.allowed_peers ?? []), this.hubOrigin];
      }
    }
    const compiled = await super._compile(base, manifest, entry, options);
    if (options.isTop) {
      const front = compiled.network.getAgentSpec(compiled.network.findFrontMan());
      front.tools = [...(front.tools ?? []), `${this.hubOrigin}/${this.plan.network}`];
    }
    compiled.llm = /** @type {any} */ (options.isTop ? this.topScript : this.partnerScript);
    return compiled;
  }
}

/**
 * Run one drill.
 *
 * @param {string} name - One of DRILLS.
 * @param {{ originUrl: string, hubOrigin: string, consent: (info: any) => Promise<string> }} options - The wallet's address, the counterfeit's origin, and the member's answer to each consent card.
 * @returns {Promise<{ drill: string, outcome: "refused" | "declined" | "unreachable" | "unexpected", host: string, network: string, reasons: string[] }>} What the runtime did, in its own words.
 */
export async function runDrill(name, { originUrl, hubOrigin, consent }) {
  const plan = PLANS[/** @type {keyof typeof PLANS} */ (name)];
  if (plan === undefined) {
    throw new Error(`no drill named ${name}`);
  }
  const engine = new DrillEngine({ originUrl, sandboxWorkerUrl: `${originUrl}/runtime/sandbox-worker.js` }, plan, hubOrigin);
  let declined = false;
  engine.onConsent = async (/** @type {any} */ info) => {
    const answer = await consent(info);
    declined ||= answer !== "allow" && answer !== "always";
    return answer;
  };
  /** @type {string[]} */
  const notices = [];
  engine.onNotice = (/** @type {{ message: string }} */ notice) => notices.push(notice.message);
  /** @type {string[]} */
  const failures = [];
  try {
    await engine.runTurn(ASK);
  } catch (error) {
    failures.push(String(/** @type {any} */ (error)?.message ?? error));
  }
  const events = engine.trace.events;
  const fetchErrors = events.filter((e) => e.kind === "remote_fetch" && e.phase === "end" && e.status === "error").map((e) => String(e.error ?? ""));
  const skips = events.filter((e) => e.kind === "composition_skip").map((e) => `Skipped ${e.target}: ${e.reason}`);
  const reasons = [...new Set([...engine.topScript.results, ...engine.partnerScript.results].filter((r) => REFUSALS.test(r)).concat(skips, notices, failures))];
  const all = reasons.join("\n");
  const outcome = declined ? "declined" : [...fetchErrors, ...failures].some((e) => UNREACHED.test(e)) ? "unreachable" : plan.expect.test(all) ? "refused" : "unexpected";
  return { drill: name, outcome, host: new URL(hubOrigin).host, network: plan.network, reasons };
}
