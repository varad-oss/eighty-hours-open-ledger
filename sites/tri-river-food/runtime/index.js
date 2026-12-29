// index.js — public entry point for the neuro-san-web runtime.
// Changed by agentic-web. See README.md in this folder for what changed.
//
// A business's index.html imports `boot` and points it at its origin. boot loads
// the origin's published network, compiles it, mounts the themeable UI, and is
// ready to run — entirely in the browser, with no agent server.

export { Engine } from "./engine.js";
export { TraceBus } from "./trace.js";
export { mountApp } from "./ui.js";
export { AgentNetwork, validateNetwork, ChatMessageType } from "./kernel.js";
export { parseHocon } from "./hocon.js";
export { ActionRegistry } from "./actions.js";

import { Engine } from "./engine.js";
import { TraceBus } from "./trace.js";
import { mountApp } from "./ui.js";
import { getSelectedByokProfile, loadTabByokSetup } from "./byok.js";
import { OpenRouterConnect } from "./openrouter-connect.js";
import { OtariConnect } from "./otari-connect.js";

export async function boot(rootSelector = "#app", opts = {}) {
  // Finish an OpenRouter or Otari sign-in first. It takes the one-time code out of the
  // address and saves the new key, so the URL and the setup read below are the final ones.
  // Each finishes only a sign-in this tab started with it.
  const connect = (await OpenRouterConnect.finish()) || (await OtariConnect.finish());
  const root = typeof rootSelector === "string" ? document.querySelector(rootSelector) : rootSelector;
  if (!root) throw new Error("Agent widget mount not found.");
  root.setAttribute("data-nsdeploy-ui", "");
  const trace = new TraceBus();
  const params = new URLSearchParams(location.search);
  // Key, router and model come from the hosting page (opts), the setup applied in
  // this tab or the saved BYOK profile, never from the URL, so a link cannot choose
  // where the key is sent or which model it pays for. A key in the URL is removed
  // from the address bar so it does not stay in history. Router and model stay,
  // because a host page may use those names for its own parameters.
  const ignoredParams = [];
  // Note each setting found in the URL. Its value is never read or logged.
  for (const name of ["key", "router", "model"]) {
    if (params.has(name)) ignoredParams.push(name);
  }
  if (params.has("key")) {
    params.delete("key");
    const qs = params.toString();
    try { history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash); } catch {}
  }
  if (ignoredParams.length) {
    const names = ignoredParams.join(", ");
    console.warn(`Inference settings in the page URL are ignored (${names}). Set them in AI model settings.`);
  }
  const savedProfile = getSelectedByokProfile();
  const tabSetup = loadTabByokSetup(savedProfile);
  const siteBase = (opts.originUrl || location.origin).replace(/\/$/, "");
  const engine = new Engine({
    originUrl: siteBase,
    trace,
    sandboxWorkerUrl: opts.sandboxWorkerUrl || "/runtime/sandbox-worker.js",
    byokKey: opts.byokKey || tabSetup.key,
    routerOverride: opts.router || tabSetup.router,
    modelOverride: opts.model || tabSetup.model,
  });
  // Select the agent loop: ?runner=langchain drives the LLM via LangChain.js
  // (neuro-san-web owns the loop). 'langgraph' kept as an alias for older links.
  // A saved setup's runner flag is ignored, because the panel has no setting to turn it off.
  const runnerChoice = opts.runner || params.get("runner") || "";
  const { manifest } = await engine.loadTop();
  if (manifest?.deployment?.mode !== "static"
      && (runnerChoice === "langchain" || runnerChoice === "langgraph")) {
    await engine.enableLangChain();
  }
  mountApp(root, {
    engine,
    trace,
    manifest,
    connect,
  });
  {
    const status = document.createElement("details");
    status.className = "ns-action-status";
    status.style.cssText = "flex:none;padding:8px 12px;font-size:12px;max-height:140px;overflow:auto";
    const summary = document.createElement("summary");
    const detail = document.createElement("p");
    const list = document.createElement("p");
    list.className = "ns-action-list";
    // Changed by Open Ledger (patches/wallet/0001): every action that is not a read asks first (the website_* tools in
    // runner.js, and buttons and forms), so this panel says that, in the page's own language.
    const WORDS = {
      en: {
        direct: "You confirm each action that saves or sends something before it runs. Actions that only read run right away.",
        reviewed: "Actions run after you review and confirm them. Server responses appear as receipts.",
        empty: "This agent can collect information, but no website operations are connected.",
        none: "No website actions connected",
        connected: (count) => `${count} website actions connected`,
        list: "Actions",
        asks: "asks you first",
      },
      es: {
        direct: "Usted confirma cada acción que guarda o envía algo antes de que se ejecute. Las acciones que solo leen se ejecutan enseguida.",
        reviewed: "Las acciones se ejecutan después de que usted las revisa y confirma. Las respuestas del servidor aparecen como recibos.",
        empty: "Este agente puede recoger información, pero no hay operaciones del sitio conectadas.",
        none: "No hay acciones del sitio conectadas",
        connected: (count) => `${count} acciones del sitio conectadas`,
        list: "Acciones",
        asks: "le pregunta antes",
      },
    };
    const directTools = !!manifest?.actions?.agentTools?.length;
    const update = () => {
      const words = WORDS[String(document.documentElement?.lang || "").toLowerCase().startsWith("es") ? "es" : "en"];
      const actions = engine.actions.catalog({ base: engine.top.base, network: engine.top.network.name });
      const count = actions.length;
      summary.textContent = count ? words.connected(count) : words.none;
      detail.textContent = engine.actions.discoveryIssues.map(i => `${i.page}: ${i.reason}`).join(" ") || (count
        ? (directTools ? words.direct : words.reviewed)
        : words.empty);
      // Name each action, so the visitor sees what the assistant can do on this page, and mark those that ask first.
      const names = [];
      for (const action of actions) {
        const name = String(action.name).replace(/_/g, " ");
        names.push(directTools && action.effect !== "read" ? `${name} (${words.asks})` : name);
      }
      list.textContent = names.length ? `${words.list}: ${names.join(", ")}.` : "";
      list.hidden = !names.length;
    };
    // The page may change language at any time.
    if (typeof MutationObserver === "function" && document.documentElement) {
      new MutationObserver(update).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    }
    engine.actions.onChange = update;
    update();
    status.append(summary, detail, list); (root.querySelector(".ns-chat") || root).prepend(status);
  }
  // expose for debugging / e2e tests
  if (typeof window !== "undefined") window.__nsweb = { engine, trace };
  return { engine, trace, actions: {
    register: definition => {
      const ref = engine.actions.register({ base: engine.top.base, network: engine.top.network.name }, definition);
      engine.actions.onChange?.();
      return ref;
    },
    refreshHostForms: () => engine.actions.hostForms?.refresh(),
  } };
}
