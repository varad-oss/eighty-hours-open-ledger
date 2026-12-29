// Changed by agentic-web. See README.md in this folder for what changed.
// Changed by Open Ledger (patches/wallet/0001-0004, 0008, 0009): see patches/wallet/README.md.
// engine.js — top-level orchestration: load a published network from an origin,
// compile it (HOCON -> filter chain -> validate -> AgentNetwork), and run it. Owns
// the intrinsics (LLM client, sandbox, trace) and implements resolveRemote, the
// fetch-and-run-locally bridge that turns a peer URL into a runnable Session.

import { parseHocon } from "./hocon.js";
import { AgentNetwork, validateNetwork, parseExternalAgent, redactSlyData, ChatMessageType, filterSlyData, allowedUpstreamSly } from "./kernel.js";
import { LlmClient, sameHost } from "./llm.js";
import { ToolSandbox } from "./sandbox.js";
import { TraceBus } from "./trace.js";
import { fetchManifest, fetchText, resolveUrl, RemoteRegistry, timedFetch, DEFAULT_FETCH_TIMEOUT_MS } from "./remote.js";
import { DeadlineClock, runAgent, toolFailure } from "./runner.js";
import { McpClient } from "./mcp.js";
import { fallbackModel, normalizeModelName } from "./model.js";
import { interactionMessage } from "./cruse.js";
import { createTurnEventStream } from "./execution-stream.js";
import { TurnControl } from "./turn-control.js";
import { ActionRegistry, actionBindings, cloneData } from "./actions.js";
import { loadActionModule, registerRemoteActions } from "./action-transport.js";
import { randomUuid } from "./web-crypto.js";

// Open Ledger 0002. The longest a page may let any one request wait, whatever its manifest says.
export const MAX_FETCH_TIMEOUT_MS = 30_000;

// The limit for one request: the manifest's own value (at most the maximum), else the page's option, else 8 s.
// A value that is not a whole number of at least 1 is ignored.
export function resolveFetchTimeout(manifestValue, optionValue) {
  const usable = (v) => Number.isInteger(v) && v >= 1;
  const base = usable(optionValue) ? Math.min(optionValue, MAX_FETCH_TIMEOUT_MS) : DEFAULT_FETCH_TIMEOUT_MS;
  return usable(manifestValue) ? Math.min(manifestValue, MAX_FETCH_TIMEOUT_MS) : base;
}

// Open Ledger 0003. The most this runtime ever allows. A page's manifest may LOWER a bound, never raise it.
export const RUNTIME_MAXIMA = Object.freeze({
  maxRemoteCalls: 4, maxAgentCalls: 24, maxCallsPerPeer: 1, deadlineMs: 90_000, maxDepth: 5, fetchTimeoutMs: MAX_FETCH_TIMEOUT_MS,
});

// The bounds for this page, from ITS OWN manifest's `limits` and nothing else: a partner's manifest is never
// passed here. Each value must be a whole number of at least 1; it is cut down to the maximum. Anything else
// (negative, zero, NaN, a string, a fraction, null, an object) is ignored and the maximum stands.
export function resolveLimits(limits, { fetchTimeoutMs } = {}) {
  const declared = limits && typeof limits === "object" && !Array.isArray(limits) ? limits : {};
  const lower = (value, max) => (Number.isInteger(value) && value >= 1 ? Math.min(value, max) : max);
  return {
    maxRemoteCalls: lower(declared.max_remote_calls, RUNTIME_MAXIMA.maxRemoteCalls),
    maxAgentCalls: lower(declared.max_agent_calls, RUNTIME_MAXIMA.maxAgentCalls),
    maxCallsPerPeer: lower(declared.max_calls_per_peer, RUNTIME_MAXIMA.maxCallsPerPeer),
    deadlineMs: lower(declared.deadline_ms, RUNTIME_MAXIMA.deadlineMs),
    maxDepth: lower(declared.max_depth, RUNTIME_MAXIMA.maxDepth),
    fetchTimeoutMs: resolveFetchTimeout(declared.fetch_timeout_ms, fetchTimeoutMs),
  };
}

function normOrigin(url) {
  try { return new URL(url).origin; } catch { return String(url || ""); }
}

function sameRouter(left, right) {
  try {
    const normalize = (value) => {
      const url = new URL(value);
      const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
      const host = loopback ? "loopback" : url.hostname.toLowerCase();
      return `${url.protocol}//${host}:${url.port}${url.pathname.replace(/\/$/, "")}${url.search}`;
    };
    return normalize(left) === normalize(right);
  } catch {
    return String(left || "").replace(/\/$/, "") === String(right || "").replace(/\/$/, "");
  }
}

export async function isPublishedMockRouter(router, fetchImpl = fetch, options = {}) {
  try {
    const url = new URL(router);
    const manifest = await timedFetch(`${url.origin}/agent-manifest.json`, { cache: "no-store", credentials: "omit" }, { ms: options.ms, fetchImpl, read: async (response) => (response.ok ? response.json() : null) });
    if (!manifest) return false;
    const declared = manifest?.llm_router || {};
    return declared.mock === true && sameRouter(router, declared.base_url);
  } catch {
    return false;
  }
}

/**
 * True when `url` is the router this site's manifest says the site pays for
 * (`llm_router.publisher_funded`, spec §4). A visitor's key is never sent to it,
 * by the chat or by the settings panel.
 */
export function isPublisherFundedRouter(manifest, url) {
  const declared = manifest?.llm_router || {};
  return declared.publisher_funded === true && declared.mock !== true && !!url && !!declared.base_url
    && sameRouter(String(url).replace(/\/$/, ""), declared.base_url);
}

// Open Ledger 0004. A page may offer a router that needs no key, and only its OWN manifest can say so: it marks
// llm_router.keyless as exactly true, with a base_url, and not as a mock. A partner's manifest is never passed here.
//
//   no real key, and no router asked for or exactly the keyless one  -> that router, keyless
//   a real key, and no router asked for or one on the keyless router's origin
//                                                                    -> the page's BYOK router, never the free one
//   any other router the member chose                                -> that router, never keyless
//
// So a member's key can never be sent to the free router, and a router the member chose is never used without a key.
export function selectTopRouter(manifest, routerOverride, byokKey, modelOverride = "") {
  const declared = manifest?.llm_router || {};
  const hasRealKey = !!(byokKey && byokKey !== "demo");
  const hasExplicitModel = !!String(modelOverride || "").trim();
  let requested = String(routerOverride || "").replace(/\/$/, "");
  const keylessDeclared = declared.keyless === true && declared.mock !== true
    && typeof declared.base_url === "string" && declared.base_url.trim() !== "";
  if (keylessDeclared) {
    if (!hasRealKey && (!requested || sameRouter(requested, declared.base_url))) {
      return { baseUrl: declared.base_url, mock: false, publisherFunded: declared.publisher_funded === true, upgradedToByok: false, keyless: true };
    }
    // Open Ledger 0006: by host, so no scheme, port, case or trailing dot brings the member's key to the free server.
    if (hasRealKey && (!requested || sameHost(requested, declared.base_url))) {
      if (!declared.byok_router) {
        throw new Error("A real API key is configured, but this site publishes no AI provider route.");
      }
      return { baseUrl: declared.byok_router, mock: false, publisherFunded: false, upgradedToByok: true, keyless: false };
    }
  }
  const requestedMock = requested && declared.mock === true && sameRouter(requested, declared.base_url);
  // A publisher-funded default router is paid for by the site and takes no
  // visitor key (spec §4, "Default inference"). A visitor's own key never goes to it.
  const publisherFunded = declared.publisher_funded === true && declared.mock !== true;
  const requestedPublisherFunded = requested && publisherFunded && sameRouter(requested, declared.base_url);

  if ((hasRealKey || hasExplicitModel) && (!requested || requestedMock || requestedPublisherFunded)) {
    if (!declared.byok_router) {
      throw new Error("A real API key is configured, but this site publishes no AI provider route.");
    }
    requested = declared.byok_router;
    return { baseUrl: requested, mock: false, publisherFunded: false, upgradedToByok: true, keyless: false };
  }
  if (requested) {
    return { baseUrl: requested, mock: declared.mock === true && sameRouter(requested, declared.base_url), publisherFunded: !!requestedPublisherFunded, upgradedToByok: false, keyless: false };
  }
  return { baseUrl: declared.base_url || "", mock: declared.mock === true, publisherFunded, upgradedToByok: false, keyless: false };
}

export function manifestAllowsPeer(target, manifest, runtimeAllowedPeers = new Set()) {
  const targetOrigin = normOrigin(target);
  const policy = manifest?.peer_policy || manifest?.web_policy;
  if (policy?.mode === "open") {
    let parsed;
    try { parsed = new URL(target); } catch { return false; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const denied = (policy.deny_origins || policy.denied_origins || []).map(normOrigin);
    if (denied.includes(targetOrigin)) return false;
    return true;
  }
  const declared = (manifest?.allowed_peers || []).map(normOrigin);
  return declared.includes(targetOrigin) || runtimeAllowedPeers.has(targetOrigin);
}

export function selectPeerRouter(callerRouter) {
  if (!callerRouter?.baseUrl) {
    throw new Error("The caller has no active LLM router to use for this peer network.");
  }
  // keyless comes only from the top page's own selection above, never from the partner's manifest.
  return { baseUrl: callerRouter.baseUrl, mock: callerRouter.mock === true, publisherFunded: callerRouter.publisherFunded === true, keyless: callerRouter.keyless === true };
}

export class Engine {
  constructor({ originUrl, trace, sandboxWorkerUrl, byokKey, routerOverride, fetchTimeoutMs } = {}) {
    this.fetchTimeoutOption = fetchTimeoutMs;
    this.limits = resolveLimits(undefined, { fetchTimeoutMs });
    this.originUrl = (originUrl || (typeof location !== "undefined" ? location.origin : "")).replace(/\/$/, "");
    this.trace = trace || new TraceBus();
    this.sandboxWorkerUrl = sandboxWorkerUrl || "/runtime/sandbox-worker.js";
    this.byokKey = byokKey || "";
    this.routerOverride = routerOverride || "";
    this.modelOverride = normalizeModelName(arguments[0] && arguments[0].modelOverride);
    this.registry = new RemoteRegistry({ trace: this.trace });
    this.sandbox = new ToolSandbox({ workerUrl: this.sandboxWorkerUrl, trace: this.trace });
    this.top = null; // {network, base, bundleUrl, manifest, llm}
    this.agentRunner = null; // set by enableLangChain(); neuro-san-web owns the loop
    this.history = []; // top-level conversation turns ([{role,content}]) across runs
    // Private context kept for this chat: the keys the front agent's
    // allow.to_upstream.sly_data names. In memory only, never in history or storage.
    this.slyData = {};
    this.consent = new Map(); // peerOrigin -> "always" (remembered approvals)
    this.consentTail = Promise.resolve(); // one visitor dialog at a time (askVisitor)
    this.onConsent = null; // UI hook: async (info) => "allow"|"always"|"decline"; none means decline
    this.onNotice = null; // UI hook: ({kind, message}) => void, for timeouts, limits and unknown outcomes
    this.onLinkRequired = null; // UI hook: async ({reference,...}) => peer URL|null
    this.runtimeAllowedPeers = new Set(); // origins of links the publisher bound in links.json
    this.streamSequence = 0;
    this.actions = new ActionRegistry();
    this.actionPresentations = new Map();
    this.actionSubmissions = new Map();
    this.onActionConfirm = async () => false;
    this.chatSlyData = null; // Open Ledger 0009, page hook: () => object, the sly_data of one chat turn; none means none
    this.keylessLLM = false;
  }

  // Keep the fields the front agent sent up this turn for the next turns. As neuro-san's
  // client does, they are merged in and never removed, until a new chat. Returns the
  // fields that are new or changed, for the chat to show the visitor.
  keepSlyData(upstream) {
    const changes = [];
    for (const [key, value] of Object.entries(upstream)) {
      // "__proto__" would change the object's prototype instead of adding a field.
      if (key === "__proto__") continue;
      if (JSON.stringify(this.slyData[key]) === JSON.stringify(value)) continue;
      this.slyData[key] = cloneData(value);
      changes.push({ key, value: cloneData(value) });
    }
    return changes;
  }

  // Clear the multi-turn conversation history (start a new chat).
  resetHistory() {
    this.history = [];
    this.slyData = {};
    this.actionPresentations.clear();
    this.actionSubmissions.clear();
  }

  // Tell the page about something it must show, whatever the model says afterwards: a timeout, a limit,
  // an action whose outcome is unknown. Never throws.
  notify(kind, message) {
    this.trace.note("notice", { kind, message });
    try { this.onNotice?.({ kind, message }); } catch { /* a notice must never stop a turn */ }
  }

  // Ask the visitor something during a message: a consent card, the website-action
  // confirmation or the link prompt. The time one is open is the visitor's, not the
  // agents': it moves the message's deadline on by as long, and the deadline's clock
  // stops meanwhile, so a model call that runs during it is not stopped for it. They are
  // shown one at a time, in the order asked, so no time is counted twice.
  askVisitor(ask, composition = null) {
    const run = async () => {
      const shownAt = Date.now();
      composition?.clock?.pause();
      try {
        return await ask();
      } finally {
        if (Number.isFinite(composition?.deadline)) composition.deadline += Date.now() - shownAt;
        composition?.clock?.resume();
      }
    };
    const pending = this.consentTail.then(run, run);
    this.consentTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  // Ask the member first, for every action that is not a read. No hook, or any answer other than exactly
  // true, is a no.
  async confirmActions(items) {
    if (typeof this.onActionConfirm !== "function") return false;
    return (await this.onActionConfirm(items)) === true;
  }

  // Ask the user to approve contacting another hosted network or calling an MCP tool. No hook is a no.
  // Only a partner network may be remembered as "always", and never a write or an MCP call.
  async requestConsent(info, composition = null) {
    const rememberable = info?.kind === "network" && info.write !== true && info.noRemember !== true;
    return this.askVisitor(async () => {
      if (rememberable && this.consent.get(info.peerOrigin) === "always") return "allow";
      if (typeof this.onConsent !== "function") return "decline";
      const decision = await this.onConsent(info);
      if (decision === "always" && rememberable) { this.consent.set(info.peerOrigin, "always"); return "allow"; }
      if (decision === "allow" || decision === "always") return "allow";
      // An unknown hook answer must not open a cross-site call.
      if (decision !== "decline") console.warn(`onConsent answered ${JSON.stringify(decision)}; treated as "decline"`);
      return "decline";
    }, composition);
  }

  // How every request of this engine waits: the limit, and a notice naming the host when it is reached.
  netOptions() {
    return { ms: this.limits.fetchTimeoutMs, onTimeout: (error) => this.notify("timeout", error.message) };
  }

  // Load the prebuilt LangChain.js AgentRunner bundle and use it as the loop.
  async enableLangChain() {
    const mod = await import("./generated/agent-runner.bundle.js");
    this.agentRunner = mod.runAgentLangChain || mod.default;
    return this.agentRunner;
  }

  // Compile the origin's own published front network.
  async loadTop() {
    const span = this.trace.start("compile", { origin: hostOf(this.originUrl), what: "top network" });
    try {
      const { manifest, base } = await fetchManifest(this.originUrl, this.netOptions());
      const entry = manifest.networks[0];
      // Only this page's own manifest sets the bounds. A partner's manifest is never read for them.
      this.limits = resolveLimits(manifest.limits, { fetchTimeoutMs: this.fetchTimeoutOption });
      this.registry.maxDepth = this.limits.maxDepth;
      // Set manifest early so resolveRemote/resolveMcp policy checks have it.
      this.top = { manifest, base };
      const hasConfiguredModel = !!String(this.modelOverride || "").trim();
      const hasRealKey = !!(this.byokKey && this.byokKey !== "demo");
      if ((hasConfiguredModel || hasRealKey) && this.routerOverride
          && !sameRouter(this.routerOverride, manifest.llm_router?.base_url)
          && await isPublishedMockRouter(this.routerOverride, fetch, { ms: this.limits.fetchTimeoutMs })) {
        const oldRouter = this.routerOverride;
        this.routerOverride = manifest.llm_router?.byok_router || "";
        this.trace.note("router_correction", {
          origin: hostOf(base), from: oldRouter, to: this.routerOverride,
          reason: "saved router is another nsDeploy site's published mock endpoint",
        });
      }
      const { network, bundleUrl, integrity, llm, validation: v } = await this._compile(base, manifest, entry, { isTop: true });
      this.top = { network, base, bundleUrl, integrity, manifest, llm };
      const loadActions = typeof location !== "undefined" && new URL(base).origin !== location.origin
        ? registerRemoteActions : loadActionModule;
      await loadActions(this.actions, { base, network: network.name }, manifest);
      this.trace.note("action_catalog", { count: this.actions.catalog({ base, network: network.name }).length,
        issues: this.actions.discoveryIssues });
      this.mockLLM = llm.mock; // true when using the deterministic mock router
      this.publisherFundedLLM = llm.publisherFunded; // true when the site pays and no key is needed
      this.keylessLLM = llm.keyless === true; // true when calling the page's free router with no key
      this.byokRouter = manifest.llm_router?.byok_router || ""; // real-LLM proxy for BYOK keys
      this.trace.end(span, {
        network: network.name,
        frontMan: network.findFrontMan(),
        errors: v.errors,
        warnings: v.warnings,
        peers: v.externals || [],
      });
      return { network, manifest, validation: v };
    } catch (err) {
      this.trace.fail(span, err);
      throw err;
    }
  }

  async _compile(base, manifest, entry, { isTop = false } = {}) {
    const hoconUrl = resolveUrl(base, entry.hocon);
    const text = await fetchText(hoconUrl, this.netOptions());
    const config = parseHocon(text);
    const publishedLinks = await this._loadPublishedLinks(base, entry.name || entry.hocon, { isTop });
    config.links = { ...(config.links || {}), ...publishedLinks };
    const network = new AgentNetwork(config, entry.name || entry.hocon);
    // Validation gate: a network with structural errors must never run. (Warnings
    // are non-fatal and surfaced in the trace/UI.) This applies to the top network
    // AND to every fetched-and-run peer network compiled below.
    const validation = validateNetwork(network);
    if (validation.errors && validation.errors.length) {
      throw new Error(`Network '${network.name}' (${hostOf(base)}) failed validation: ${validation.errors.join("; ")}`);
    }
    // Open Ledger 0008: only this page's own code is ever loaded. A partner's bundle is never fetched or run.
    const bundleUrl = isTop && manifest.coded_tools?.bundle ? resolveUrl(base, manifest.coded_tools.bundle) : null;
    const integrity = (isTop && manifest.coded_tools?.integrity) || null; // optional SRI digest
    // LLM routing boundary. The top site chooses the active router. Peer manifests
    // contribute network definitions only and can never redirect execution or keys.
    let routerBase;
    let mock;
    let publisherFunded;
    let keyless = false;
    if (isTop) {
      const selected = selectTopRouter(manifest, this.routerOverride, this.byokKey, this.modelOverride);
      routerBase = selected.baseUrl;
      mock = selected.mock;
      publisherFunded = selected.publisherFunded === true;
      keyless = selected.keyless === true;
      this.routerOverride = selected.upgradedToByok ? routerBase : this.routerOverride;
      this.userRouter = { baseUrl: routerBase, mock, publisherFunded, keyless };
    } else {
      // A peer contributes its network definition, not its execution environment.
      // It always runs in this browser with the top caller's active router, even
      // for keyless/mock sessions. Never send execution or a BYOK key to the peer.
      const selected = selectPeerRouter(this.userRouter);
      routerBase = selected.baseUrl;
      mock = selected.mock;
      publisherFunded = selected.publisherFunded;
      keyless = selected.keyless === true;
    }
    const own = this.top?.manifest?.llm_router;
    // A publisher-funded or keyless router gets no visitor key, even when one is saved.
    const llm = new LlmClient({ baseUrl: routerBase, apiKey: publisherFunded || keyless ? "" : this.byokKey, trace: this.trace, mock, publisherFunded, keyless, freeRouter: own?.keyless === true ? own.base_url : "" });
    return { network, bundleUrl, integrity, llm, hoconUrl, validation };
  }

  // Every hop is constrained by the immediate caller's published manifest. The
  // user still approves each remote call, so a peer cannot silently expand access.
  _assertAllowedPeer(target, sourceManifest) {
    const manifest = sourceManifest || this.top?.manifest;
    if (!manifestAllowsPeer(target, manifest, this.runtimeAllowedPeers)) {
      const source = manifest?.networks?.[0]?.name || "calling network";
      throw new Error(`Policy: ${hostOf(target)} is not in ${source}'s allowed_peers; refusing to contact it.`);
    }
  }

  async _loadPublishedLinks(base, networkName, { isTop = false } = {}) {
    try {
      const doc = await timedFetch(resolveUrl(base, "/links.json"), { cache: "no-store", credentials: "omit" }, {
        ...this.netOptions(), read: async (resp) => (resp.ok ? resp.json() : null),
      });
      return doc?.networks?.[networkName] || {};
    } catch (error) {
      // A partner that does not answer is reported (it was already noticed). This page's own links are optional.
      if (error?.code === "FETCH_TIMEOUT" && !isTop) throw error;
      return {};
    }
  }

  _linkKey(base, networkName, reference) {
    return `nsdeploy-link-v1::${base}::${networkName}::${reference}`;
  }

  _storedLink(base, networkName, reference) {
    try { return localStorage.getItem(this._linkKey(base, networkName, reference)) || ""; }
    catch { return ""; }
  }

  _forgetLink(base, networkName, reference) {
    try { localStorage.removeItem(this._linkKey(base, networkName, reference)); } catch {}
  }

  async _persistLink(base, networkName, reference, target) {
    try { localStorage.setItem(this._linkKey(base, networkName, reference), target); } catch {}
    if (this.top?.manifest?.deployment?.mode === "static") return;
    try {
      await timedFetch(resolveUrl(base, "/_nsdeploy/links"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ network: networkName, reference, target }),
      }, { ms: this.limits.fetchTimeoutMs });
    } catch {
      // Static hosts have no mutable endpoint; browser-local persistence remains.
    }
  }

  async _normalizeLinkTarget(reference, rawTarget) {
    let parsed;
    try { parsed = new URL(String(rawTarget || "").trim()); }
    catch { throw new Error("Enter a complete http:// or https:// nsDeploy site URL."); }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Linked network URLs must use http or https.");
    }
    const requested = parsed.pathname.endsWith("/") ? "" : parsed.pathname.split("/").filter(Boolean).pop() || "";
    const origin = (requested ? new URL("./", parsed).href : `${parsed.origin}${parsed.pathname}`).replace(/\/$/, "");
    const { manifest } = await fetchManifest(origin, this.netOptions());
    const networks = manifest.networks || [];
    const norm = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    let entry = requested ? networks.find((item) => item.name === requested) : null;
    if (!entry) entry = networks.find((item) => norm(item.name) === norm(reference));
    if (!entry) {
      const matchedExport = (manifest.linking?.exports || []).find((item) =>
        (item.aliases || []).some((alias) => norm(alias) === norm(reference))
      );
      if (matchedExport) entry = networks.find((item) => item.name === matchedExport.network);
    }
    if (!entry && networks.length === 1) entry = networks[0];
    if (!entry) {
      const choices = networks.map((item) => item.name).join(", ") || "none";
      throw new Error(`No unique network matching '${reference}' at ${origin}. Published networks: ${choices}.`);
    }
    return `${origin}/${entry.name}`;
  }

  async resolveLink(reference, network, base, parentSpan, composition = null, manifest = null) {
    const published = network.config.links?.[reference] || null; // links.json as compiled; setLink() never changes it
    const known = network.getLink(reference);
    const stored = known ? "" : this._storedLink(base, network.name, reference);
    let target = known || stored;
    let needsValidation = false;
    if (!target) {
      if (typeof this.onLinkRequired !== "function") {
        throw new Error(`Agent-network link '${reference}' is unresolved. Supply a peer nsDeploy URL.`);
      }
      target = await this.askVisitor(() => this.onLinkRequired({
        reference,
        sourceNetwork: network.name,
        sourceOrigin: base,
        parentSpan,
      }), composition);
      if (!target) return null;
      needsValidation = true;
    }
    // A link the visitor typed or saved earlier must pass the asking network's policy before the site is contacted.
    let publishedOrigin = null;
    try { publishedOrigin = published && new URL(published, `${base}/`).origin; } catch {}
    const isPublished = !!publishedOrigin && publishedOrigin === normOrigin(String(target).trim());
    if (!isPublished) {
      let origin = null;
      try { origin = new URL(String(target).trim()).origin; } catch {}
      if (origin) {
        try {
          this._assertAllowedPeer(origin, manifest);
        } catch (err) {
          // A saved link the policy now refuses is dropped, so the next message asks for a link again.
          if (!needsValidation) this._forgetLink(base, network.name, reference);
          throw err;
        }
      }
    }
    let normalized = target;
    if (needsValidation) {
      // Entering a URL is the developer's explicit request to contact that site
      // for validation. Persisted links wait for the normal call-consent gate.
      normalized = await this._normalizeLinkTarget(reference, target);
    } else {
      let parsed;
      try { parsed = new URL(String(target)); } catch {}
      if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
        throw new Error(`Stored link '${reference}' is not a valid http(s) URL.`);
      }
    }
    // Open Ledger 0006: only this page's own files may widen the list of sites that may be contacted. A partner's
    // network or links file cannot, and nothing a partner lists is saved in this browser.
    const mine = needsValidation || !!stored || base === this.top?.base;
    if (isPublished && base === this.top?.base) this.runtimeAllowedPeers.add(new URL(normalized).origin);
    network.setLink(reference, normalized);
    if (mine) await this._persistLink(base, network.name, reference, normalized);
    this.trace.note("link", {
      origin: hostOf(base), network: network.name, reference, target: normalized,
    });
    return normalized;
  }

  _makeCtx({ network, base, bundleUrl, integrity, manifest, llm, slyData, chain, composition, isTop, history, turnControl }) {
    const self = this;
    const ctx = {
      network,
      manifest,
      actions: this.actions,
      baseOrigin: base,
      displayOrigin: hostOf(base),
      codedToolBundleUrl: bundleUrl,
      codedToolIntegrity: integrity || null,
      llm,
      sandbox: this.sandbox,
      trace: this.trace,
      slyData,
      composition,
      // Prior conversation turns ([{role,content}]), only for the top front-man.
      history: history || [],
      turnControl: turnControl || null,
      defaultModel: fallbackModel(network.config.llm_config?.model_name),
      isTop: !!isTop,
      frontMan: network.findFrontMan(),
      onAnswerDelta: isTop ? (t) => self.onAnswerDelta?.(t) : undefined,
      resolveRemote: (ref, callChain, parentSpan) => self.resolveRemote(ref, callChain || chain, parentSpan, manifest, base),
      resolveMcp: (ref, parentSpan) => self.resolveMcp(ref, parentSpan, slyData, manifest),
      resolveLink: (ref, parentSpan) => self.resolveLink(ref, network, base, parentSpan, composition, manifest),
      requestConsent: (info) => self.requestConsent(info, composition),
      checkPeer: (ref, callChain) => self.checkPeer(ref, callChain || chain, manifest, base),
      confirmWebsiteActions: (items) => self.askVisitor(() => self.confirmActions(items), composition),
      notify: (kind, message) => self.notify(kind, message),
      // LangChain.js AgentRunner intrinsic (neuro-san-web owns the loop)
      // The bundled LangChain runner expects an HTTP OpenAI-compatible endpoint.
      // Static bundles use the dependency-free manual loop for browser://mock.
      externalRunner: llm.baseUrl === "browser://mock" ? null : self.agentRunner,
      routerBaseUrl: llm.baseUrl,
      fetchTimeoutMs: self.limits.fetchTimeoutMs,
      mock: llm.mock,
      publisherFunded: llm.publisherFunded,
      apiKey: llm.publisherFunded || self.keylessLLM ? "" : self.byokKey,
      // A partner network runs on the visitor's model, or on this site's front-agent model
      // when the visitor picked none, and within this site's step limit. So a partner
      // network cannot choose how much the visitor pays.
      // On the free router the site's own model is the model: a leftover choice from another setup is not sent.
      modelOverride: self.keylessLLM ? (isTop ? "" : self.callerModel()) : isTop ? self.modelOverride : (self.modelOverride || self.callerModel()),
      maxSteps: isTop ? 0 : self.callerMaxSteps(),
    };
    return ctx;
  }

  // This site's front-agent spec. kernel.js copies the network's llm_config and max_steps
  // into each agent, so its values are the network's unless the agent sets its own.
  topFrontSpec() {
    const network = this.top?.network;
    return network ? network.getAgentSpec(network.findFrontMan()) : null;
  }

  // The model this site's front agent runs on, or "" when none is set.
  callerModel() {
    return normalizeModelName(this.topFrontSpec()?.llm_config?.model_name || "");
  }

  // The sly_data a network hands back when it is done: only the fields its front agent's
  // allow.to_upstream rule lets through, as in neuro-san. With no rule, nothing.
  upstreamSlyData(network, slyData) {
    return filterSlyData(slyData, allowedUpstreamSly(network.getAgentSpec(network.findFrontMan())));
  }

  // The step limit of this site's front agent, with the runner's default.
  callerMaxSteps() {
    return this.topFrontSpec()?.max_steps || 12;
  }

  // Open Ledger 0006: what would refuse this call, checked without contacting anyone, so that the member is never
  // asked about a call that will not be made. It throws the same errors resolveRemote would. A relative URL is read
  // against sourceBase, the folder of the network that lists it, the same way as runner.js's cycle check.
  checkPeer(ref, chain, sourceManifest, sourceBase = this.top.base) {
    const { folder: origin, name: lastSeg } = RemoteRegistry.peerOf(ref, sourceBase);
    this._assertAllowedPeer(origin, sourceManifest); // per-hop publish-time policy gate
    this.registry.checkCycle(chain, origin, lastSeg);
    return { origin, lastSeg };
  }

  // fetch-and-run-locally: turn a peer URL into a runnable Session.
  async resolveRemote(ref, chain, parentSpan, sourceManifest, sourceBase = this.top.base) {
    const { origin, lastSeg } = this.checkPeer(ref, chain, sourceManifest, sourceBase);

    const cached = this.registry.get(origin, lastSeg);
    if (cached) return cached;

    const fetchSpan = this.trace.start("remote_fetch", {
      parent: parentSpan,
      origin: hostOf(this.top.base),
      peerOrigin: hostOf(origin),
      url: ref,
    });
    let session;
    try {
      const { manifest, base } = await fetchManifest(origin, this.netOptions());
      // Fail closed: only run the exact published network that was requested —
      // never silently fall back to a different (e.g. networks[0]) network.
      const entry = manifest.networks.find((n) => n.name === lastSeg);
      if (!entry) {
        throw new Error(`No published network named '${lastSeg}' at ${hostOf(origin)}; refusing to run a different network.`);
      }
      const fetchedUrls = {
        manifest: `${base}/agent-manifest.json`,
        hocon: resolveUrl(base, entry.hocon),
        toolBundle: null, // Open Ledger 0008: a partner's code is not loaded
      };
      // Open Ledger 0006: a partner gives answers only. Its site actions are never looked for or run, so no bridge
      // frame or window is opened and nothing about them can hold up the answer.
      const { network, bundleUrl, integrity, llm } = await this._compile(base, manifest, entry);
      this.trace.end(fetchSpan, { network: network.name, fetchedUrls, peerOrigin: hostOf(origin), brand: manifest.brand });
      session = new Session(this, { network, base, bundleUrl, integrity, manifest, llm, fetchedUrls, brand: manifest.brand });
      this.registry.set(origin, lastSeg, session);
      return session;
    } catch (err) {
      this.trace.fail(fetchSpan, err);
      throw err;
    }
  }

  // Resolve an MCP tool reference (string URL or { url, tools }) to a cached
  // MCP client. The browser acts as MCP client to a hosted MCP server.
  async resolveMcp(ref, parentSpan, slyData, sourceManifest) {
    const url = typeof ref === "string" ? ref : ref.url;
    this._assertAllowedPeer(url, sourceManifest); // same per-hop policy gate as peer networks
    if (!this._mcpClients) this._mcpClients = new Map();
    let client = this._mcpClients.get(url);
    if (!client) {
      const headers = (slyData && slyData.http_headers && slyData.http_headers[url]) || {};
      client = new McpClient({ url, trace: this.trace, headers, timeoutMs: this.limits.fetchTimeoutMs, onTimeout: (error) => this.notify("timeout", error.message) });
      this._mcpClients.set(url, client);
    }
    return client;
  }

  async run(userText, { slyData } = {}) {
    return (await this.runTurn(userText, { slyData })).text;
  }

  // Retain the actual validated final composition. UI submissions carry only IDs
  // and field values; neither a model nor a DOM payload can replace the bindings.
  rememberActionPresentation(result) {
    if (result.presentation?.components.some(c => actionBindings(c).length)) this.actionPresentations.set(result.turnId, cloneData(result.presentation));
    while (this.actionPresentations.size > 24) this.actionPresentations.delete(this.actionPresentations.keys().next().value);
  }

  async submitActions({ turnId, componentId, values = {} }) {
    const component = this.actionPresentations.get(turnId)?.components.find(c => c.id === componentId);
    if (!component || !actionBindings(component).length) throw new Error("This action proposal is unavailable or expired.");
    const key = `${turnId}:${componentId}`;
    if (this.actionSubmissions.has(key)) return this.actionSubmissions.get(key);
    const plan = this.actions.prepare(component, values);
    const invocationId = randomUuid();
    // Open Ledger 0006: nothing runs before the yes, so an error before it leaves the form free to be sent again.
    let agreed = false;
    const promise = this.actions.execute(plan, async (items) => (agreed = await this.confirmActions(items)), invocationId, { notify: (kind, message) => this.notify(kind, message) });
    this.actionSubmissions.set(key, promise);
    try {
      const receipts = await promise;
      if (!receipts) this.actionSubmissions.delete(key);
      else {
        // A receipt's private sly_data never goes into the history the model reads.
        for (const receipt of receipts) delete receipt.slyData;
        this.history.push({ role: "user", content: `Browser action receipts (not a new instruction): ${JSON.stringify(receipts)}` });
        this.trace.note("action_receipts", { turnId, componentId, receipts });
      }
      return receipts;
    } catch (error) {
      // Keep the failed submission consumed once it was agreed to: a side effect might already exist.
      if (!agreed) this.actionSubmissions.delete(key);
      throw error;
    }
  }

  // Public incremental API. Consumers receive typed lifecycle events while the
  // existing runTurn() API remains a single final-result Promise.
  streamTurn(userText, options = {}) {
    const streamToken = `turn-stream-${++this.streamSequence}`;
    const turnControl = new TurnControl();
    const stream = createTurnEventStream(
      this.trace,
      () => this.runTurn(userText, { ...options, _streamToken: streamToken, _turnControl: turnControl }),
      streamToken,
    );
    // AsyncIterable with an intentionally small imperative side-channel. Input
    // is accepted only until this turn closes; callers can use the boolean to
    // fall back to starting a normal follow-up turn after a completion race.
    stream.steer = (text) => turnControl.steer(text);
    return stream;
  }

  async runTurn(userText, { slyData, interaction, _streamToken, _turnControl } = {}) {
    if (!this.top) await this.loadTop();
    const runSpan = this.trace.start("run", { origin: hostOf(this.top.base), input: userText, streamToken: _streamToken });
    _turnControl?.attach(this.trace, runSpan);
    const composition = {
      remoteCalls: 0,
      peerCalls: new Map(),
      maxRemoteCalls: this.limits.maxRemoteCalls,
      maxCallsPerPeer: this.limits.maxCallsPerPeer,
      agentCalls: 0,
      maxAgentCalls: this.limits.maxAgentCalls,
      deadline: Date.now() + this.limits.deadlineMs,
      deadlineMs: this.limits.deadlineMs,
      calls: new Map(), // what was already called for this question (see runner.js, onceThisQuestion)
    };
    // The message's model calls, here and in partner networks, stop at its deadline.
    composition.clock = new DeadlineClock(composition);
    try {
      const ctx = this._makeCtx({
        network: this.top.network,
        base: this.top.base,
        bundleUrl: this.top.bundleUrl,
        integrity: this.top.integrity,
        manifest: this.top.manifest,
        llm: this.top.llm,
        slyData: { ...this.slyData, ...(slyData || {}) },
        chain: [RemoteRegistry.keyOf(this.top.base, this.top.network.name)],
        isTop: true,
        history: this.history,
        turnControl: _turnControl,
        composition,
      });
      const message = interactionMessage(userText, interaction);
      const result = await runAgent(ctx, this.top.network.findFrontMan(), message, runSpan, ctx_chain(ctx, this.top));
      _turnControl?.close();
      result.turnId = runSpan;
      // The page is this network's client, so it gets the fields the front agent sends up.
      const upstream = this.upstreamSlyData(this.top.network, ctx.slyData);
      if (Object.keys(upstream).length) result.slyData = upstream;
      result.privateData = this.keepSlyData(upstream);
      this.rememberActionPresentation(result);
      // Persist this turn so the next turn has conversation context.
      this.history.push({ role: "user", content: message });
      for (const input of _turnControl?.accepted || []) {
        this.history.push({ role: "user", content: input.text });
      }
      this.history.push({ role: "assistant", content: result.text + (result.presentation ? `\n\nCRUSE presentation turn: ${runSpan}\n\`\`\`cruse-ui\n${JSON.stringify(result.presentation)}\n\`\`\`` : "") });
      if (this.history.length > 24) this.history = this.history.slice(-24); // bound tokens
      this.trace.end(runSpan, { answerPreview: result.text.slice(0, 300) });
      return result;
    } catch (err) {
      _turnControl?.close();
      this.trace.fail(runSpan, err);
      throw err;
    } finally {
      composition.clock.end();
    }
  }
}

function ctx_chain(ctx, top) {
  return [RemoteRegistry.keyOf(top.base, top.network.name)];
}

// A peer network made runnable locally, exposed through the uniform Session API.
class Session {
  constructor(engine, { network, base, bundleUrl, integrity, manifest, llm, fetchedUrls, brand }) {
    this.engine = engine;
    this.network = network;
    this.brand = brand;
    this.base = base;
    this.bundleUrl = bundleUrl;
    this.integrity = integrity || null;
    this.manifest = manifest;
    this.llm = llm;
    this.fetchedUrls = fetchedUrls;
  }

  async func() {
    const front = this.network.getAgentSpec(this.network.findFrontMan());
    return front?.function || { description: this.network.name };
  }

  async invoke(request, { parentSpan, chain = [], composition } = {}) {
    const trace = this.engine.trace;
    const span = trace.start("remote_call", {
      parent: parentSpan,
      origin: hostOf(this.engine.top.base),
      peerOrigin: hostOf(this.base),
      method: "fetch-and-run-locally",
      fetchedUrls: this.fetchedUrls,
      requestPayload: { ...request, sly_data: redactSlyData(request.sly_data) },
      network: this.network.name,
      brand: this.brand,
    });
    try {
      const invocationChain = [...chain, RemoteRegistry.keyOf(this.base, this.network.name)];
      const ctx = this.engine._makeCtx({
        network: this.network,
        base: this.base,
        bundleUrl: this.bundleUrl,
        integrity: this.integrity,
        manifest: this.manifest,
        llm: this.llm,
        slyData: { ...(request.sly_data || {}) },
        chain: invocationChain,
        composition,
        isTop: false,
      });
      const result = await runAgent(ctx, this.network.findFrontMan(), request.user_message.text, span, invocationChain);
      trace.end(span, { responsePreview: result.text.slice(0, 300), type: ChatMessageType.AGENT });
      // The sly_data goes back apart from the answer, because the caller turns the answer
      // into the text its model reads.
      return { result, slyData: this.engine.upstreamSlyData(this.network, ctx.slyData) };
    } catch (err) {
      trace.fail(span, err);
      // The calling agent's tool call fails too, so its events say tool.failed. The agent
      // still reads "Error from <host>: ...": the partner's network failed while it ran.
      throw toolFailure(`Error from ${hostOf(this.base)}: ${err.message}`, err);
    }
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
