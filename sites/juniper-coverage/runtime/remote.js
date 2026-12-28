// remote.js — the RemoteNetworkLoader intrinsic: fetch a peer origin's published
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
  const manifest = await timedFetch(url, {}, { ...options, read: async (resp) => {
    if (!resp.ok) throw new Error(`manifest fetch ${resp.status} for ${url}`);
    return resp.json();
  } });
  return { manifest, base, url };
}

export async function fetchText(url, options = {}) {
  return timedFetch(url, {}, { ...options, read: async (resp) => {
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

  cacheKey(origin, agentName) {
    return `${origin}::${agentName}`;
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
