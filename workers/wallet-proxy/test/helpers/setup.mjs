// Shared fixtures for the wallet-proxy tests: a fake upstream (an injected fetch that records its
// calls), request builders and a movable clock. Nothing here is a real key.

import { InMemoryStore } from "../../src/store.js";

export const KEY = "test-otari-key-DO-NOT-LEAK-7f3a9c";
export const WALLET = "https://wallet.example";
export const MODEL = "alibaba/qwen3.8-flash";
export const MID_NOVEMBER = new Date("2026-11-19T12:00:30Z");

/** @returns {Record<string, string>} A fully configured env. */
export function baseEnv(over = {}) {
  return {
    OTARI_KEY: KEY,
    ALLOWED_ORIGINS: `${WALLET},https://juniper.example`,
    MONTHLY_CAP_TOKENS: "1000000",
    ...over,
  };
}

/**
 * A fake upstream: records each call and answers with `respond`.
 *
 * @param {(url: string, init: any) => Promise<Response> | Response} [respond] - The answer.
 * @returns {{ fetch: (url: string, init: any) => Promise<Response>, calls: { url: string, init: any, headers: Headers, body: any }[] }} The fake and its calls.
 */
export function fakeUpstream(
  respond = () =>
    new Response(JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "hi" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
) {
  const calls = [];
  return {
    calls,
    async fetch(url, init) {
      calls.push({ url: String(url), init, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(init.body) : undefined });
      return respond(String(url), init);
    },
  };
}

/** @returns {{ t: Date }} A movable clock. */
export function clock(t = MID_NOVEMBER) {
  return { t };
}

/**
 * Build everything one test needs.
 *
 * @param {{ env?: Record<string, any>, respond?: any, clk?: { t: Date }, store?: any, extra?: Record<string, any> }} [opts] - Options.
 * @returns {{ env: any, deps: any, upstream: ReturnType<typeof fakeUpstream>, clk: { t: Date }, store: any }} The pieces.
 */
export function rig({ env = {}, respond, clk = clock(), store, extra = {} } = {}) {
  const upstream = fakeUpstream(respond);
  const s = store ?? new InMemoryStore({ now: () => clk.t.getTime() });
  return { env: baseEnv(env), upstream, clk, store: s, deps: { store: s, fetch: upstream.fetch, now: () => clk.t, ...extra } };
}

/**
 * A chat request body that passes validation.
 *
 * @param {Record<string, unknown>} [over] - Fields to replace.
 * @returns {Record<string, unknown>} The body.
 */
export function chatBody(over = {}) {
  return { model: MODEL, messages: [{ role: "user", content: "Hello" }], ...over };
}

/**
 * Build a POST /v1/chat/completions request.
 *
 * @param {unknown} body - A value sent as JSON, or a string sent as is.
 * @param {{ origin?: string | null, ip?: string | null, headers?: Record<string, string>, path?: string, method?: string }} [opts] - Options.
 * @returns {Request} The request.
 */
export function chatRequest(body = chatBody(), { origin = WALLET, ip = "203.0.113.7", headers = {}, path = "/v1/chat/completions", method = "POST" } = {}) {
  /** @type {Record<string, string>} */
  const h = { "content-type": "application/json", ...headers };
  if (origin !== null) {
    h.origin = origin;
  }
  if (ip !== null) {
    h["cf-connecting-ip"] = ip;
  }
  return new Request(`https://proxy.example${path}`, { method, headers: h, body: typeof body === "string" ? body : JSON.stringify(body) });
}
