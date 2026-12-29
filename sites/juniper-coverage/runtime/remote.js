// remote.js — the RemoteNetworkLoader intrinsic: fetch a peer origin's published
// Changed by agentic-web. See README.md in this folder for what changed.
// agent network (manifest + HOCON + coded-tool bundle) and make it runnable
// locally. This is the "fetch-and-run-locally" cross-origin composition model:
// there is no agent server — the caller's browser runs the peer's published files.

// Changed by Open Ledger (patches/wallet/0002): every request here stops at a limit.
export const DEFAULT_FETCH_TIMEOUT_MS = 8000;

// "<host> did not respond within N s". Told apart from every other failure by its code, never by an error name:
// WebKit reports a timeout as an AbortError.
export class FetchTimeoutError extends Error {
  constructor(host, ms) {
    super(`${host} did not respond within ${Number((ms / 1000).toFixed(2))} s`);
    this.name = "FetchTimeoutError";
    this.code = "FETCH_TIMEOUT";
    this.host = host;
    this.timeoutMs = ms;
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return String(url); }
}

// fetch with a limit that covers the answer AND the reading of its body (options.read). It combines with the
// caller's signal. A caller's abort is passed on as the caller made it and is never reported as a timeout.
// The limit also holds when a fetch ignores its signal, because the wait itself is raced against the timer.
//   options.ms         the limit, default 8 s
//   options.read       async (response) => value, run inside the limit
//   options.onTimeout  (error) => void, called once when the limit is reached
//   options.fetchImpl  the fetch to use, default the global one
export async function timedFetch(url, init = {}, options = {}) {
  const ms = Number.isFinite(options.ms) && options.ms > 0 ? options.ms : DEFAULT_FETCH_TIMEOUT_MS;
  const caller = init.signal;
  if (caller?.aborted) throw caller.reason ?? new DOMException("The operation was aborted.", "AbortError");
  const controller = new AbortController();
  const timeout = new FetchTimeoutError(hostOf(url), ms);
  let timedOut = false;
  let timer;
  let onCallerAbort;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(timeout);
      try { options.onTimeout?.(timeout); } catch { /* a notice must never hide the timeout */ }
      controller.abort(timeout);
    }, ms);
  });
  const callerAbort = new Promise((_, reject) => {
    if (!caller) return;
    onCallerAbort = () => {
      const reason = caller.reason ?? new DOMException("The operation was aborted.", "AbortError");
      reject(reason);
      controller.abort(reason);
    };
    caller.addEventListener("abort", onCallerAbort, { once: true });
  });
  limit.catch(() => {});
  callerAbort.catch(() => {});
  const work = (async () => {
    const resp = await (options.fetchImpl || fetch)(url, { ...init, signal: controller.signal });
    return options.read ? options.read(resp) : resp;
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, limit, callerAbort]);
  } catch (error) {
    throw timedOut ? timeout : error;
  } finally {
    clearTimeout(timer);
    if (onCallerAbort) caller.removeEventListener("abort", onCallerAbort);
  }
}

export async function fetchManifest(originUrl, options = {}) {
  const base = originUrl.replace(/\/$/, "");
  const url = `${base}/agent-manifest.json`;
  const manifest = await timedFetch(url, { credentials: "omit" }, { // public file: send no cookies
    ...options, read: async (resp) => {
    if (!resp.ok) throw new Error(`manifest fetch ${resp.status} for ${url}`);
    return resp.json();
  } });
  return { manifest, base, url };
}

export async function fetchText(url, options = {}) {
  return timedFetch(url, { credentials: "omit" }, { // public file: send no cookies
    ...options, read: async (resp) => {
    if (!resp.ok) throw new Error(`fetch ${resp.status} for ${url}`);
    return resp.text();
  } });
}

// Resolve a relative path against an origin base.
export function resolveUrl(base, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return base.replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
}

// Caches compiled peer sessions and enforces cycle + depth limits across hops.
export class RemoteRegistry {
  constructor({ maxDepth = 5, trace } = {}) {
    this.maxDepth = maxDepth;
    this.trace = trace;
    this.cache = new Map(); // key: `${origin}::${agentName}` -> Session
  }

  /**
   * Build the key for one network: the folder it is served from, then its name. The
   * cache, the cycle check and the engine's call chain all use this key.
   *
   * :param folder: The folder that holds the network's agent-manifest.json, with no "/"
   *     at the end.
   * :param name: The network name.
   * :return: The key.
   */
  static keyOf(folder, name) {
    return `${folder}::${name}`;
  }

  /**
   * Find the network that a partner address points to. A relative address, such as
   * "/other_network", is read the way a browser reads a link on the site of the network
   * that lists it. So in a partner network, it points to the partner's site.
   *
   * :param ref: The address, such as https://partner.example/tours/tours_network.
   * :param base: The folder of the network that lists ref, with no "/" at the end.
   * :return: The network's folder, its name (the last path segment, decoded) and its key.
   * :raises TypeError: When ref and base do not make a valid URL.
   */
  static peerOf(ref, base) {
    const target = new URL(ref, `${base}/`);
    const folder = new URL("./", target).href.replace(/\/$/, "");
    const name = RemoteRegistry.decodedSegment(target.pathname.split("/").filter(Boolean).pop());
    return {
      folder: folder,
      name: name,
      key: RemoteRegistry.keyOf(folder, name),
    };
  }

  /**
   * Undo the URL's percent-encoding of a path segment. The URL parser turns "my net" into
   * "my%20net", but the manifest lists the network as "my net".
   *
   * :param segment: The path segment, or undefined when the path has none.
   * :return: The decoded segment. A segment that is not valid encoding, such as "100%",
   *     and undefined come back unchanged.
   */
  static decodedSegment(segment) {
    if (segment === undefined) return segment;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  cacheKey(origin, agentName) {
    return RemoteRegistry.keyOf(origin, agentName);
  }

  get(origin, agentName) {
    return this.cache.get(this.cacheKey(origin, agentName));
  }

  set(origin, agentName, session) {
    this.cache.set(this.cacheKey(origin, agentName), session);
  }

  checkCycle(chain, origin, agentName) {
    const key = this.cacheKey(origin, agentName);
    if (chain.includes(key)) {
      const error = new Error(`composition cycle detected: ${[...chain, key].join(" -> ")}`);
      error.code = "COMPOSITION_CYCLE";
      throw error;
    }
    if (chain.length >= this.maxDepth) {
      const error = new Error(`composition depth limit (${this.maxDepth}) exceeded`);
      error.code = "COMPOSITION_DEPTH";
      throw error;
    }
  }
}
