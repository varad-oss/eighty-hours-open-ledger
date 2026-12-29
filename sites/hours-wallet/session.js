// One wallet per page. The page (ui/app.js) and the assistant's site actions (site-actions.js) both import
// this module by the same URL, so they share one wallet, one vault and one change signal.

// First, so that every request of this page is recorded (the proof page shows the list).
import { netlog } from "./netlog.js";
import { buildConfig } from "./config.js";
import { I18n, loadDictionaries } from "./i18n.js";
import { IndexedDbBackend, MemoryBackend, Vault } from "./vault.js";
import { Wallet } from "./wallet.js";

/** The error codes the free-inference proxy answers with that the page explains. */
export const INFERENCE_ERRORS = Object.freeze(["prompt_too_large", "default_inference_capped", "client_daily_capped", "default_inference_daily_capped"]);

/**
 * The shared wallet, its words and a signal that fires after anything changed.
 *
 * @typedef {object} Session
 * @property {Wallet} wallet - The wallet.
 * @property {I18n} i18n - The words.
 * @property {EventTarget} events - Fires "change" (the wallet changed) and "inference-error" (detail: the proxy's error code).
 * @property {() => void} changed - Announce a change.
 * @property {{ verified: boolean, formShownGen: number }} flags - `verified` is false when the statements changed since the last check. `formShownGen` is the wallet generation of the form the page is showing (-1 when none).
 * @property {TypedCodes} typed - The IDs and coordinator codes the member typed on the page. In memory only, never saved.
 * @property {() => boolean} formVisible - True when the page is showing a form that is current for what the wallet holds.
 * @property {(detail: unknown) => void} showForm - Ask the page to show the form that was just made.
 * @property {boolean} [showsForm] - False on a page that has no place for the state's form (the home page).
 * @property {BroadcastChannel | null} channel - Tells other tabs of this site about changes and deletion.
 */

/** The volunteer IDs and coordinator codes a member typed on the page, kept in memory only. The vault never holds them. */
export class TypedCodes {
  /** @type {Map<string, { id: string, code: string }>} */
  #byNetwork = new Map();

  /** @param {string} network - An organization's network. @param {{ id: string, code: string }} value - What was typed. */
  set(network, value) {
    this.#byNetwork.set(network, { id: String(value.id), code: String(value.code) });
  }

  /** @param {string} network - An organization's network. @returns {{ id: string, code: string } | undefined} What was typed, if anything. */
  get(network) {
    const value = this.#byNetwork.get(network);
    return value === undefined ? undefined : { ...value };
  }

  /** @param {string} network - An organization's network. */
  clear(network) {
    this.#byNetwork.delete(network);
  }

  /** Forget everything typed. */
  clearAll() {
    this.#byNetwork.clear();
  }
}

/** @type {Session | null} */
let current = null;

/** @returns {Session | null} The session once it exists (null before). For code that cannot wait. */
export function peekSession() {
  return current;
}

/** @type {Promise<Session> | null} */
let booting = null;

/** @returns {string | null} The language chosen on the public pages, if any. */
function publicLang() {
  try {
    return globalThis.localStorage?.getItem("hours-wallet-lang") ?? null;
  } catch {
    return null;
  }
}

/** @returns {Promise<Vault>} A vault over IndexedDB, or over memory when the browser blocks it. */
async function openVault() {
  try {
    const backend = new IndexedDbBackend();
    await backend.load();
    return new Vault(backend);
  } catch {
    // The browser blocks storage (private mode, policy): the page says so, and nothing is kept after it closes.
    return new Vault(new MemoryBackend(), { persistent: false });
  }
}

/**
 * Watch the page's own requests for the free-inference proxy's limit errors, and for the proxy not answering at
 * all, so they can be shown clearly. Nothing is read from a successful answer, and the body of the error is read
 * from a clone.
 *
 * @param {EventTarget} events - Where to announce.
 * @param {string} freeRouter - The free assistant's base URL from this page's own manifest, or "" when it has none.
 *   Only a failure to reach THIS address is announced as the free assistant being unreachable, not a member's own provider.
 */
function watchInference(events, freeRouter) {
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    /** @type {Response} */
    let response;
    try {
      response = await original(input, init);
    } catch (error) {
      // A request the member's own "stop" cancelled is not a server that cannot be reached.
      if (freeRouter !== "" && String(url).startsWith(freeRouter.replace(/\/$/, "")) && init?.signal?.aborted !== true && /** @type {any} */ (error)?.name !== "AbortError") {
        events.dispatchEvent(new CustomEvent("inference-error", { detail: "unreachable" }));
      }
      throw error;
    }
    try {
      if (!response.ok && new URL(url, location.href).pathname.endsWith("/chat/completions")) {
        const body = await response.clone().json();
        if (INFERENCE_ERRORS.includes(body?.error)) {
          events.dispatchEvent(new CustomEvent("inference-error", { detail: body.error }));
        }
      }
    } catch {
      // Not the proxy's error shape: leave it to the runtime.
    }
    return response;
  };
}

/**
 * @returns {Promise<Session>} The page's session, made once.
 */
export function getSession() {
  booting ??= (async () => {
    const manifest = await (await fetch(new URL("./agent-manifest.json", import.meta.url))).json();
    const config = { ...buildConfig({ hostname: location.hostname, allowedPeers: manifest.allowed_peers }), stateCopy: new URL("./state/", import.meta.url).href };
    const vault = await openVault();
    const wallet = new Wallet({ config, vault, fetchImpl: globalThis.fetch.bind(globalThis) });
    await wallet.init();
    const dicts = await loadDictionaries();
    const saved = vault.get("lang") ?? publicLang();
    const i18n = new I18n(dicts, typeof saved === "string" ? saved : navigator.language?.toLowerCase().startsWith("es") ? "es" : "en");
    const events = new EventTarget();
    watchInference(events, manifest.llm_router?.keyless === true && typeof manifest.llm_router.base_url === "string" ? manifest.llm_router.base_url : "");
    // No other site is contacted before the member reads a notice here.
    await wallet.loadTrust({ ownCopy: wallet.noticeSummary() === null });
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("hours-wallet") : null;
    /** @type {Session} */
    const session = {
      wallet,
      i18n,
      events,
      flags: { verified: false, formShownGen: -1 },
      typed: new TypedCodes(),
      channel,
      changed: () => {
        events.dispatchEvent(new Event("change"));
        channel?.postMessage({ type: "changed" });
      },
      formVisible: () => session.flags.formShownGen === wallet.generation() && wallet.formCurrent(),
      showForm: (detail) => events.dispatchEvent(new CustomEvent("show-form", { detail })),
    };
    if (channel !== null) {
      channel.onmessage = async (message) => {
        if (message.data?.type === "wipe") {
          // Another tab deleted the data: stop here too, and start fresh.
          wallet.abortRequests();
          netlog().seal();
          netlog().clear();
          wallet.vault.close();
          session.typed.clearAll();
          events.dispatchEvent(new Event("wiped"));
        } else if (message.data?.type === "changed" && wallet.vault.persistent) {
          await wallet.syncFromVault();
          session.flags.verified = false;
          events.dispatchEvent(new Event("change"));
        }
      };
    }
    current = session;
    return session;
  })();
  return booting;
}

/**
 * Tests give the page's modules a session built over a test world.
 *
 * @param {Session} session - The session to use.
 */
export function useSession(session) {
  booting = Promise.resolve(session);
  current = session;
}
