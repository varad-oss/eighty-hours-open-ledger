// Cloudflare Worker entry for the wallet's default-inference proxy.
//
// The Worker runs the proxy (`handleProxy`), which asks a Cloudflare Workers AI model through the `AI` binding. The
// counters that must be shared by every request, the per-client rate limit, the per-client daily
// budget, everybody's day of neurons and the monthly token cap, live in one Durable Object, `ProxyState`, which the Worker reaches through `RemoteStore`.
// One object means one writer, so the cap cannot be overshot by requests that arrive together.
//
// Configuration (names only here; no value lives in this repository):
//   AI                   the Workers AI binding: the model, with no key
//   WORKERS_AI_MODEL     which Cloudflare model answers
//   OTARI_KEY            only without the AI binding: a secret, the publisher's Otari API key
//   MONTHLY_CAP_TOKENS   required: without it every request is answered 503
//   ALLOWED_ORIGINS, ALLOWED_MODELS, RATE_PER_MIN, MAX_TOKENS_CLAMP, UPSTREAM_BASE   see wrangler.toml
//   IP_DAILY_CAP_NEURONS, DAILY_CAP_NEURONS, IP_DAILY_CAP_TOKENS                      see wrangler.toml
//
// This file is written for Cloudflare Workers but imports nothing platform specific, so tests run
// it in Node with fakes.

import { handleProxy } from "./proxy.js";
import { DurableObjectStore, RemoteStore, STORE_OPS } from "./store.js";

/**
 * The bindings the Worker reads, on top of the proxy's own.
 *
 * @typedef {import("./proxy.js").ProxyEnv & { PROXY_STATE?: { idFromName: (name: string) => unknown, get: (id: unknown) => { fetch: (request: Request) => Promise<Response> } } }} Env
 */

/**
 * @param {number} status - The HTTP status.
 * @param {unknown} body - A JSON value.
 * @returns {Response} A JSON response.
 */
function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/**
 * The Durable Object that holds the proxy's counters. It is reachable only through the Worker's
 * binding; it answers small JSON calls to `POST /store` and nothing else.
 */
export class ProxyState {
  #store;

  /**
   * @param {{ storage: import("./store.js").DurableObjectStorageLike }} state - The Durable Object state.
   * @param {unknown} [env] - The bindings (unused).
   */
  constructor(state, env) {
    void env;
    this.#store = new DurableObjectStore(state);
  }

  /**
   * @param {Request} request - A call from `RemoteStore`.
   * @returns {Promise<Response>} `{ result }`, or an error status.
   */
  async fetch(request) {
    if (new URL(request.url).pathname !== "/store") {
      return json(404, { error: "not_found" });
    }
    if (request.method !== "POST") {
      return json(405, { error: "method_not_allowed" });
    }
    /** @type {any} */
    let call;
    try {
      call = await request.json();
    } catch {
      return json(400, { error: "bad_json" });
    }
    const op = /** @type {(typeof STORE_OPS)[number]} */ (call?.op);
    if (!STORE_OPS.includes(op) || !Array.isArray(call.args)) {
      return json(400, { error: "bad_request" });
    }
    try {
      const method = /** @type {(...args: any[]) => Promise<unknown>} */ (this.#store[op]);
      return json(200, { result: await method.apply(this.#store, call.args) });
    } catch (error) {
      return json(error instanceof TypeError ? 400 : 500, { error: error instanceof TypeError ? "bad_request" : "internal" });
    }
  }
}

/** The Worker: the proxy over a store held by the one `ProxyState` object. */
const worker = {
  /**
   * @param {Request} request - The incoming request.
   * @param {Env} env - The bindings.
   * @returns {Promise<Response>} The response.
   */
  async fetch(request, env) {
    const namespace = env.PROXY_STATE;
    const store = namespace ? new RemoteStore(namespace.get(namespace.idFromName("global"))) : undefined;
    return handleProxy(request, env, { store });
  },
};

export { worker };
export default worker;
