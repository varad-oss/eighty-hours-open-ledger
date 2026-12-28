// The list behind the proof page: what this tab asked of which server, and every consent or confirmation it showed.
//
// It is recorded where requests are really made: one wrapper around this page's `fetch`, installed before the wallet
// or the assistant runtime make a request, plus the other ways a page can reach another site (a link, a window, a
// navigation). The wallet's code, its checks and the whole assistant runtime go through `fetch`.
//
// It holds names and destinations, not values: the address without its query or fragment, the NAMES of the fields and
// of unusual headers, whether an Authorization header went, and for a signed-statement request the month and the
// one-way fingerprint. It never holds a code, an ID, a name, a case number, a salt, a secret, a key, or any notice or
// chat text. It lives in this tab's sessionStorage, so it carries over to the proof page, is bounded, and is checked
// when read back. A failure here never changes or stops a request.

export const LOG_KEY = "hw-netlog-v1";
/** The most entries kept. Older ones are dropped and counted. */
export const MAX_ENTRIES = 250;
const MAX_STORED_CHARS = 400_000;
const MAX_NAMES = 30;

/** What a request was for, worked out from the request itself. */
export const PURPOSES = Object.freeze(["chat", "models", "state_lookup", "receipt", "mcp", "issue", "echo", "manifest", "network", "keys", "log", "anchors", "rules", "form", "page", "other"]);
/** The kinds of question a member is asked. */
export const ASK_KINDS = Object.freeze(["state", "exemption", "issuer", "receipt", "vault", "partner", "mcp", "action", "rules", "delete"]);
const WHO = Object.freeze(["page", "assistant", "drill"]);
const ANSWERS = Object.freeze(["open", "yes", "always", "no"]);
const BY = Object.freeze(["wallet", "proof", "drill"]);
const OUTCOMES = Object.freeze(["sent", "answered", "failed"]);
const OPENINGS = Object.freeze(["link", "window", "navigation"]);

// A name is a short lower-case word. Anything else (a number, a case reference, a sentence) could be a value dressed
// up as a name, so it is written as "(other)".
const NAME = /^\??[a-z][a-z0-9_]{0,39}$/;
const HEADER = /^[a-z][a-z0-9-]{0,39}$/;
const PATH = /^\/[A-Za-z0-9._~%/-]{0,160}$/;
const HOST = /^[A-Za-z0-9.[\]:-]{1,100}$/;
const PERIOD = /^\d{4}-\d{2}-\d{2} \/ \d{4}-\d{2}-\d{2}$/;
const COMMITMENT = /^[0-9a-f]{64}$/;
/** Field names that are not snake_case but are ours to name. */
const NOTES = Object.freeze(["(other)", "(unreadable)"]);
/** Headers every browser request may carry; they say nothing about what was sent. */
const PLAIN_HEADERS = Object.freeze(["accept", "content-type"]);

const nameOf = (/** @type {unknown} */ value) => (typeof value === "string" && NAME.test(value) ? value : "(other)");
const isName = (/** @type {unknown} */ value) => typeof value === "string" && (NAME.test(value) || NOTES.includes(value));
const isRecord = (/** @type {unknown} */ value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {unknown} origin - A value. @returns {boolean} True for an http(s) origin, written as an origin. */
function isOrigin(origin) {
  if (typeof origin !== "string" || origin.length > 200) {
    return false;
  }
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin;
  } catch {
    return false;
  }
}

/**
 * Check one entry read from storage, keeping only the properties an entry of its type has.
 *
 * @param {any} e - Whatever was stored.
 * @returns {Record<string, any> | null} The entry, or null when it is not one.
 */
function checked(e) {
  if (!isRecord(e) || !Number.isSafeInteger(e.id) || !Number.isSafeInteger(e.at)) {
    return null;
  }
  if (e.type === "ask") {
    const ok = ASK_KINDS.includes(e.kind) && WHO.includes(e.who) && ANSWERS.includes(e.answer) && (e.to === "" || (typeof e.to === "string" && HOST.test(e.to))) && (e.tool === undefined || isName(e.tool));
    return ok ? { id: e.id, type: "ask", at: e.at, kind: e.kind, who: e.who, to: e.to, answer: e.answer, ...(e.tool === undefined ? {} : { tool: e.tool }) } : null;
  }
  if (!isOrigin(e.origin) || typeof e.path !== "string" || (e.path !== "" && !PATH.test(e.path)) || !BY.includes(e.by)) {
    return null;
  }
  if (OPENINGS.includes(e.type)) {
    return { id: e.id, type: e.type, at: e.at, origin: e.origin, path: e.path, by: e.by };
  }
  if (e.type !== "request" || !/^[A-Z]{3,7}$/.test(e.method) || !PURPOSES.includes(e.why) || !OUTCOMES.includes(e.outcome) || typeof e.auth !== "boolean") {
    return null;
  }
  if (!(e.status === null || Number.isInteger(e.status)) || !Array.isArray(e.fields) || e.fields.length > MAX_NAMES || !e.fields.every(isName)) {
    return null;
  }
  if (!Array.isArray(e.headers) || e.headers.length > MAX_NAMES || !e.headers.every((h) => typeof h === "string" && HEADER.test(h)) || (e.tool !== undefined && !isName(e.tool))) {
    return null;
  }
  if (e.shown !== undefined && !(isRecord(e.shown) && Object.entries(e.shown).every(([k, v]) => (k === "period" && PERIOD.test(String(v))) || (k === "commitment" && COMMITMENT.test(String(v)))))) {
    return null;
  }
  return {
    id: e.id, type: "request", at: e.at, origin: e.origin, path: e.path, method: e.method, why: e.why, fields: [...e.fields], headers: [...e.headers], auth: e.auth, status: e.status, outcome: e.outcome, by: e.by,
    ...(e.tool === undefined ? {} : { tool: e.tool }),
    ...(e.shown === undefined ? {} : { shown: { ...e.shown } }),
  };
}

/**
 * @param {URL} url - The address.
 * @param {string} method - The method.
 * @param {any} rpc - The parsed body when it is JSON-RPC, else null.
 * @param {string} pageOrigin - This page's own origin.
 * @returns {string} One of PURPOSES.
 */
function purposeOf(url, method, rpc, pageOrigin) {
  const path = url.pathname;
  if (rpc !== null) {
    const tool = rpc.method === "tools/call" ? rpc.params?.name : "";
    return tool === "state_records_lookup" ? "state_lookup" : tool === "submit_verification" ? "receipt" : "mcp";
  }
  if (path.endsWith("/chat/completions")) return "chat";
  if (path.endsWith("/models")) return "models";
  if (method === "POST" && path.endsWith("/issue")) return "issue";
  if (path.endsWith("/debug/last-request")) return "echo";
  if (path.endsWith("/agent-manifest.json")) return "manifest";
  if (path.endsWith(".network.json") || path.endsWith(".hocon") || path.endsWith("/links.json")) return "network";
  if (/-keys\.json$/.test(path)) return "keys";
  if (/attest-(log|entries)\.json$|\/proof$|\/attest-vouchers\.json$/.test(path)) return "log";
  if (path.includes("/trust/")) return "anchors";
  if (path.includes("/rules/")) return "rules";
  if (path.includes("/forms/")) return "form";
  return url.origin === pageOrigin ? "page" : "other";
}

/**
 * Read the names (never the values) of what a request carries.
 *
 * @param {URL} url - The address.
 * @param {any} init - The fetch options.
 * @param {any} request - The Request object, when fetch was given one.
 * @returns {{ fields: string[], rpc: any, parsed: any }} The names, the JSON-RPC body if it is one, and the parsed body.
 */
function namesOf(url, init, request) {
  const fields = [...new Set([...url.searchParams.keys()].map((k) => (NAME.test(k) ? `?${k}` : "(other)")))];
  const body = init?.body;
  let rpc = null;
  let parsed = null;
  if (typeof body === "string" && body !== "") {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) {
      if (typeof parsed.jsonrpc === "string") {
        rpc = parsed;
        const inside = parsed.method === "tools/call" ? parsed.params?.arguments : parsed.params;
        fields.push(...Object.keys(isRecord(inside) ? inside : {}).map(nameOf));
      } else {
        fields.push(...Object.keys(parsed).map(nameOf));
      }
    } else {
      fields.push("(unreadable)");
    }
  } else if (body instanceof URLSearchParams || (typeof FormData === "function" && body instanceof FormData)) {
    fields.push(...[...new Set([...body.keys()])].map(nameOf));
  } else if ((body !== undefined && body !== null && body !== "") || (body === undefined && request?.body)) {
    fields.push("(unreadable)");
  }
  return { fields: [...new Set(fields)].slice(0, MAX_NAMES), rpc, parsed };
}

/** The log of one page, kept in the tab's session storage. */
export class NetLog {
  #storage;

  #now;

  #sealed = false;

  /** Used when the browser blocks session storage: kept for this page only. */
  #memory = null;

  /** Who is making requests on this page: "wallet", "proof" or "drill". */
  by = "wallet";

  /** Called after every change, for a page that is showing the log. */
  onChange = () => {};

  /**
   * @param {{ storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">, now?: () => number }} [options] - Where to keep it, and the clock.
   */
  constructor({ storage, now = () => Date.now() } = {}) {
    this.#storage = storage ?? NetLog.#tabStorage();
    this.#now = now;
  }

  /** @returns {Pick<Storage, "getItem" | "setItem" | "removeItem"> | null} The tab's storage, or null. */
  static #tabStorage() {
    try {
      return globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  }

  /** @returns {{ dropped: number, entries: Array<Record<string, any>> }} What is kept, checked. Never throws. */
  #read() {
    try {
      const raw = this.#memory ?? this.#storage?.getItem(LOG_KEY);
      if (typeof raw !== "string" || raw.length > MAX_STORED_CHARS) {
        return { dropped: 0, entries: [] };
      }
      const data = JSON.parse(raw);
      if (data?.v !== 1 || !Array.isArray(data.entries)) {
        return { dropped: 0, entries: [] };
      }
      const entries = data.entries.slice(-MAX_ENTRIES).map(checked).filter((e) => e !== null);
      return { dropped: Number.isSafeInteger(data.dropped) && data.dropped > 0 ? data.dropped : 0, entries };
    } catch {
      return { dropped: 0, entries: [] };
    }
  }

  /** @param {(data: { dropped: number, entries: Array<Record<string, any>> }) => void} change - Changes what is kept. Never throws. */
  #write(change) {
    try {
      if (this.#sealed) {
        return;
      }
      const data = this.#read();
      change(data);
      while (data.entries.length > MAX_ENTRIES) {
        data.entries.shift();
        data.dropped += 1;
      }
      const raw = JSON.stringify({ v: 1, ...data });
      try {
        this.#storage.setItem(LOG_KEY, raw);
        this.#memory = null;
      } catch {
        this.#memory = raw;
      }
      this.onChange();
    } catch {
      // The log must never break what it records.
    }
  }

  /** @param {Record<string, any>} entry - A new entry without id and time. @returns {number} Its id. */
  #add(entry) {
    let id = 0;
    this.#write((data) => {
      id = data.entries.reduce((max, e) => Math.max(max, e.id), 0) + 1;
      data.entries.push({ id, at: this.#now(), ...entry });
    });
    return id;
  }

  /** @param {number} id - An entry. @param {Record<string, any>} patch - What changed. */
  #update(id, patch) {
    if (id === 0) {
      return;
    }
    this.#write((data) => {
      const entry = data.entries.find((e) => e.id === id);
      if (entry !== undefined) {
        Object.assign(entry, patch);
      }
    });
  }

  /** @returns {Array<Record<string, any>>} The entries, oldest first. */
  entries() {
    return this.#read().entries;
  }

  /** @returns {number} How many older entries were dropped to stay within the limit. */
  dropped() {
    return this.#read().dropped;
  }

  /**
   * Record a request about to be made.
   *
   * @param {any} input - fetch's first argument.
   * @param {any} init - fetch's options.
   * @param {string} pageUrl - The page's address, for relative URLs.
   * @returns {{ answered: (response: any) => void, failed: () => void } | null} To record what came of it.
   */
  begin(input, init, pageUrl) {
    const request = typeof input === "string" || input instanceof URL ? null : input;
    const url = new URL(request === null ? String(input) : request.url, pageUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    const method = String(init?.method ?? request?.method ?? "GET").toUpperCase();
    const { fields, rpc, parsed } = namesOf(url, init, request);
    let headers = [];
    try {
      headers = [...new Headers(init?.headers ?? request?.headers ?? {}).keys()].filter((h) => HEADER.test(h) && !PLAIN_HEADERS.includes(h)).slice(0, MAX_NAMES);
    } catch {
      headers = [];
    }
    const why = purposeOf(url, method, rpc, new URL(pageUrl).origin);
    /** @type {Record<string, string>} */
    const shown = {};
    if (why === "issue" && isRecord(parsed)) {
      const period = `${parsed.period?.start} / ${parsed.period?.end}`;
      if (PERIOD.test(period)) shown.period = period;
      if (COMMITMENT.test(String(parsed.subject_commitment))) shown.commitment = parsed.subject_commitment;
    }
    const tool = rpc?.method === "tools/call" ? nameOf(rpc.params?.name) : undefined;
    const path = PATH.test(url.pathname) ? url.pathname : "";
    const id = this.#add({
      type: "request", origin: url.origin, path, method: /^[A-Z]{3,7}$/.test(method) ? method : "GET", why, fields, headers, auth: headers.includes("authorization"), status: null, outcome: "sent", by: this.by,
      ...(tool === undefined ? {} : { tool }),
      ...(Object.keys(shown).length === 0 ? {} : { shown }),
    });
    return {
      answered: (response) => {
        this.#update(id, { outcome: "answered", status: Number.isInteger(response?.status) ? response.status : null });
        // A redirect that was followed reached a second address.
        const end = response?.redirected === true && response.url ? new URL(response.url) : null;
        if (end !== null && end.origin !== url.origin) {
          this.#add({ type: "request", origin: end.origin, path: PATH.test(end.pathname) ? end.pathname : "", method: "GET", why: "other", fields: [], headers: [], auth: false, status: response.status, outcome: "answered", by: this.by });
        }
      },
      failed: () => this.#update(id, { outcome: "failed" }),
    };
  }

  /**
   * Record a consent card or confirmation dialog as it is shown.
   *
   * @param {{ kind: string, who: "page" | "assistant" | "drill", to?: string, tool?: string }} question - What is asked, by whom, and where it would go.
   * @returns {(answer: "yes" | "no" | "always") => void} Records the member's answer.
   */
  ask({ kind, who, to = "", tool }) {
    const id = this.#add({ type: "ask", kind, who, to: HOST.test(to) ? to : "", answer: "open", ...(tool === undefined || tool === "" ? {} : { tool: nameOf(tool) }) });
    return (answer) => this.#update(id, { answer });
  }

  /**
   * Record that another site was opened from this page (the browser then contacts it).
   *
   * @param {"link" | "window" | "navigation"} type - How.
   * @param {unknown} address - The address.
   * @param {string} pageUrl - The page's address.
   */
  opened(type, address, pageUrl) {
    try {
      const url = new URL(String(address), pageUrl);
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === new URL(pageUrl).origin) {
        return;
      }
      const last = this.entries().at(-1);
      if (type === "navigation" && last?.type === "link" && last.origin === url.origin && this.#now() - last.at < 1000) {
        return;
      }
      this.#add({ type, origin: url.origin, path: PATH.test(url.pathname) ? url.pathname : "", by: this.by });
    } catch {
      // Not an address: nothing was opened.
    }
  }

  /** Remove everything kept. */
  clear() {
    this.#memory = null;
    try {
      this.#storage?.removeItem(LOG_KEY);
    } catch {
      // Blocked storage holds nothing.
    }
    try {
      this.onChange();
    } catch {
      // The page's own redraw.
    }
  }

  /** Write nothing more from this page: the member deleted their data, and work that started earlier may still finish. */
  seal() {
    this.#sealed = true;
  }
}

/** @type {NetLog | null} */
let pageLog = null;

/** @returns {NetLog} This page's log. */
export function netlog() {
  pageLog ??= new NetLog();
  return pageLog;
}

const INSTALLED = Symbol.for("hours-wallet.netlog");

/**
 * Record every way this window can reach a server.
 *
 * @param {any} win - The window.
 * @param {NetLog} [log] - Where to record.
 */
export function installNetLog(win, log = netlog()) {
  if (win[INSTALLED] === true) {
    return;
  }
  win[INSTALLED] = true;
  const here = () => String(win.location.href);
  const send = win.fetch;
  if (typeof send === "function") {
    win.fetch = async function loggedFetch(/** @type {any} */ input, /** @type {any} */ init) {
      let record = null;
      try {
        record = log.begin(input, init, here());
      } catch {
        record = null;
      }
      let response;
      try {
        response = await send.call(win, input, init);
      } catch (error) {
        try {
          record?.failed();
        } catch {
          // Keep the request's own error.
        }
        throw error;
      }
      try {
        record?.answered(response);
      } catch {
        // Keep the request's own answer.
      }
      return response;
    };
  }
  const openWindow = win.open;
  if (typeof openWindow === "function") {
    win.open = function loggedOpen(/** @type {any[]} */ ...args) {
      log.opened("window", args[0], here());
      return openWindow.apply(win, args);
    };
  }
  const onLink = (/** @type {any} */ event) => {
    const href = event.target?.closest?.("a[href]")?.href;
    if (typeof href === "string") {
      log.opened("link", href, here());
    }
  };
  win.document?.addEventListener("click", onLink, true);
  win.document?.addEventListener("auxclick", onLink, true);
  // Where the browser can tell: a script sending this tab to another site.
  win.navigation?.addEventListener?.("navigate", (/** @type {any} */ event) => log.opened("navigation", event.destination?.url, here()));
}

// In a browser, importing this module starts the record. The page loads it before anything else.
if (typeof window !== "undefined" && typeof window.document?.addEventListener === "function" && typeof window.fetch === "function") {
  installNetLog(window);
}
