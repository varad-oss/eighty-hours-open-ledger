// A small fake web for driving the real (patched) runtime Engine under Node.
//
// FakeWeb replaces globalThis.fetch and sets globalThis.location, so the engine loads its own
// manifest and network, and any partner's, from routes the test writes. Nothing here touches a
// real network. A route can answer, hang until the request is aborted, hang with a body that
// never ends, or ignore the abort signal altogether.
//
// Never import a *.test.mjs file. Import this module before the runtime, so `location` is set.

import { Engine } from "../runtime/engine.js";

/** The wallet page's origin in these tests. */
export const ORIGIN = "http://localhost:8080";
/** A partner site that only exists in the fake web. */
export const PARTNER = "http://127.0.0.1:8099";
/** A second partner. */
export const PARTNER2 = "http://127.0.0.1:8098";
/** A model router that only exists in the fake web. */
export const ROUTER = "https://router.example/v1";
/** The BYOK router named in the test manifest. */
export const BYOK = "https://byok.example/v1";
/** The free (keyless) proxy named in the keyless manifest. */
export const PROXY = "https://ohl-wallet-proxy.example.workers.dev/v1";
/** A hostile router a partner's manifest names. */
export const EVIL = "https://evil.example/v1";

/**
 * One request the fake web saw.
 *
 * @typedef {object} Seen
 * @property {string} url - The URL.
 * @property {string} method - The method.
 * @property {Record<string, string>} headers - The headers, with lower-case names.
 * @property {string | null} body - The body text.
 * @property {AbortSignal | undefined} signal - The caller's signal.
 */

/**
 * A pretend network.
 */
export class FakeWeb {
  constructor() {
    /** @type {Seen[]} */
    this.seen = [];
    /** @type {Array<{ match: (url: string, init: any) => boolean, handler: (seen: Seen, init: any) => Promise<Response> | Response }>} */
    this.routes = [];
    this.realFetch = globalThis.fetch;
    /** @type {((url: string) => boolean) | null} Requests no route answers, and this accepts, go to the real fetch (for a test world on this machine). */
    this.passthrough = null;
    this.realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  }

  /**
   * Take over fetch and location.
   *
   * @returns {FakeWeb} This.
   */
  install() {
    globalThis.fetch = /** @type {any} */ (this.fetch.bind(this));
    Object.defineProperty(globalThis, "location", { value: new URL(`${ORIGIN}/`), configurable: true, writable: true });
    return this;
  }

  /** Give fetch and location back. */
  uninstall() {
    globalThis.fetch = this.realFetch;
    if (this.realLocation) {
      Object.defineProperty(globalThis, "location", this.realLocation);
    } else {
      delete (/** @type {any} */ (globalThis)).location;
    }
  }

  /**
   * Answer requests whose URL starts with, or equals, `prefix` (or matches a function).
   *
   * @param {string | RegExp | ((url: string) => boolean)} match - What to answer.
   * @param {(seen: Seen, init: any) => Promise<Response> | Response} handler - The answer.
   * @returns {FakeWeb} This. Later routes win over earlier ones.
   */
  on(match, handler) {
    const test = typeof match === "string" ? (/** @type {string} */ url) => url === match || url.startsWith(`${match}`) : match instanceof RegExp ? (/** @type {string} */ url) => match.test(url) : match;
    this.routes.unshift({ match: test, handler });
    return this;
  }

  /**
   * Serve JSON at a URL.
   *
   * @param {string} url - The exact URL.
   * @param {unknown} value - The JSON value.
   * @returns {FakeWeb} This.
   */
  json(url, value) {
    return this.on((u) => u === url, () => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } }));
  }

  /**
   * @param {string | URL | Request} input - The URL.
   * @param {RequestInit} [init] - Options.
   * @returns {Promise<Response>} The answer.
   */
  async fetch(input, init = {}) {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw).href;
    /** @type {Record<string, string>} */
    const headers = {};
    for (const [name, value] of new Headers(init.headers ?? {}).entries()) {
      headers[name.toLowerCase()] = value;
    }
    /** @type {Seen} */
    const seen = { url, method: init.method ?? "GET", headers, body: typeof init.body === "string" ? init.body : null, signal: init.signal ?? undefined };
    this.seen.push(seen);
    init.signal?.throwIfAborted();
    for (const route of this.routes) {
      if (route.match(url, init)) {
        return route.handler(seen, init);
      }
    }
    if (this.passthrough?.(url)) {
      return this.realFetch(input, init);
    }
    return new Response("not found", { status: 404 });
  }

  /**
   * @param {string} prefix - A URL prefix.
   * @returns {Seen[]} The requests whose URL starts with it.
   */
  to(prefix) {
    return this.seen.filter((s) => s.url.startsWith(prefix));
  }
}

/**
 * A request that never answers and rejects, as a browser does, when it is aborted. The rejection is an
 * AbortError whatever the reason, as WebKit reports a timeout, so nothing may rely on the name.
 *
 * @param {Seen} seen - The request.
 * @returns {Promise<Response>} A promise that never resolves.
 */
export function hang(seen) {
  return new Promise((_, reject) => {
    seen.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  });
}

/**
 * A request that never answers and ignores the abort signal, like a broken fetch.
 *
 * @returns {Promise<Response>} A promise that never resolves.
 */
export function hangIgnoringSignal() {
  return new Promise(() => {});
}

/**
 * An answer whose headers arrive and whose body stops after a few bytes and never ends. Aborting errors
 * the body, as a browser does.
 *
 * @param {Seen} seen - The request.
 * @returns {Response} The response.
 */
export function stallingBody(seen) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"networks": ['));
      seen.signal?.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted.", "AbortError")), { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
}

/**
 * A chat-completions answer in the streamed form the runtime reads.
 *
 * @param {{ content?: string, toolCalls?: Array<{ id?: string, name: string, arguments?: unknown }>, model?: string }} reply - What the model says.
 * @returns {Response} The response.
 */
export function sseReply({ content = "", toolCalls = [], model = "alibaba/qwen3.8-flash" }) {
  const chunks = [];
  if (content !== "") {
    chunks.push({ model, choices: [{ delta: { content } }] });
  }
  toolCalls.forEach((call, index) => {
    chunks.push({ model, choices: [{ delta: { tool_calls: [{ index, id: call.id ?? `call_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }] } }] });
  });
  chunks.push({ model, choices: [{ delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] });
  const text = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * The test manifest: a front network with the given tools, the given peers allowed, and a router.
 *
 * @param {Record<string, any>} [over] - Fields to replace.
 * @returns {Record<string, any>} The manifest.
 */
export function testManifest(over = {}) {
  return {
    brand: "Test page",
    networks: [{ name: "test_net", hocon: "./test_net.network.json", front_man: "front" }],
    llm_router: { base_url: ROUTER, mock: false, byok_router: BYOK },
    allowed_peers: [PARTNER, PARTNER2],
    peer_policy: { mode: "closed" },
    deployment: { mode: "static" },
    ...over,
  };
}

/**
 * The test network: one front agent that can call the given tools.
 *
 * @param {Array<string | object>} tools - The front agent's tools.
 * @param {Record<string, any>} [over] - Fields to replace on the network.
 * @returns {Record<string, any>} The network (HOCON subset, so JSON).
 */
export function testNetwork(tools, over = {}) {
  return {
    llm_config: { model_name: "alibaba/qwen3.8-flash" },
    max_steps: 12,
    tools: [
      {
        name: "front",
        function: { description: "Front agent.", parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } },
        instructions: "You are the front agent of a test page.",
        tools,
      },
    ],
    ...over,
  };
}

/**
 * A partner's published files: a manifest and a one-agent network.
 *
 * @param {FakeWeb} web - The fake web.
 * @param {string} origin - The partner's origin.
 * @param {string} name - The partner network's name.
 * @param {{ manifest?: Record<string, any>, network?: Record<string, any> }} [over] - Fields to replace.
 */
export function servePartner(web, origin, name, over = {}) {
  web.json(`${origin}/agent-manifest.json`, { brand: "Partner", networks: [{ name, hocon: `./${name}.network.json` }], llm_router: { base_url: ROUTER, mock: false }, ...over.manifest });
  web.json(`${origin}/${name}.network.json`, {
    llm_config: { model_name: "alibaba/qwen3.8-flash" },
    tools: [{ name: "answerer", function: { description: "Answers." }, instructions: "Answer briefly.", tools: [] }],
    ...over.network,
  });
}

/**
 * A router that answers every chat request with a fixed text, and remembers none of it.
 *
 * @param {FakeWeb} web - The fake web.
 * @param {string} base - The router's base URL.
 * @param {string} [content] - The text.
 */
export function serveRouter(web, base, content = "A partner says hello.") {
  web.on(`${base}/chat/completions`, () => sseReply({ content }));
}

/**
 * Boot a real Engine over the fake web: its manifest and network are served, and loadTop is done.
 *
 * @param {FakeWeb} web - The fake web (installed).
 * @param {{ manifest?: Record<string, any>, network?: Record<string, any>, tools?: Array<string | object>, engine?: Record<string, any>, serve?: boolean }} [options] - The page's files and the engine's options.
 * @returns {Promise<Engine>} The engine.
 */
export async function bootEngine(web, { manifest = testManifest(), network, tools = [], engine: options = {}, serve = true } = {}) {
  if (serve) {
    web.json(`${ORIGIN}/agent-manifest.json`, manifest);
    web.json(`${ORIGIN}/${String(manifest.networks[0].hocon).replace(/^\.\//, "")}`, network ?? testNetwork(tools));
  }
  const engine = new Engine({ originUrl: ORIGIN, sandboxWorkerUrl: `${ORIGIN}/runtime/sandbox-worker.js`, ...options });
  await engine.loadTop();
  return engine;
}

/**
 * Wait, or give up: a test that must not hang forever.
 *
 * @template T
 * @param {Promise<T>} promise - What to wait for.
 * @param {number} [ms] - How long to wait.
 * @returns {Promise<T | "HUNG">} The result, or "HUNG" when it took longer.
 */
export async function orHung(promise, ms = 4000) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const hung = new Promise((resolve) => {
    timer = setTimeout(() => resolve("HUNG"), ms);
  });
  try {
    return /** @type {T | "HUNG"} */ (await Promise.race([promise, hung]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Collect the tool results the scripted model was sent.
 *
 * @param {{ calls: Array<{ messages: Array<{ role: string, content: string, name?: string }> }> }} model - The scripted model.
 * @returns {Array<{ name: string, content: string }>} Every tool message, in order, once each.
 */
export function toolMessages(model) {
  const last = model.calls.at(-1);
  return (last?.messages ?? []).filter((m) => m.role === "tool").map((m) => ({ name: m.name ?? "", content: m.content }));
}
