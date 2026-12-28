// A page's free assistant in a browser test: the real wallet-proxy handler, run in this process and put where the
// page's manifest says the free server is, in front of a script that stands in for the model. No real model is used.
import { WORLD } from "../../scripts/world-config.mjs";
import { handleProxy } from "../../workers/wallet-proxy/src/proxy.js";
import { InMemoryStore } from "../../workers/wallet-proxy/src/store.js";
import { NOW } from "./wallet-world.mjs";

export const PROXY_ORIGIN = "https://ohl-wallet-proxy.example.workers.dev";
export const UPSTREAM_CREDENTIAL = "stand-in-upstream-credential-not-real";
const PAGE = WORLD.wallet.origin;

/**
 * Put the real wallet-proxy handler where the page's manifest says the free assistant is, in front of a stand-in
 * for the model that follows `decide`.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {(body: any) => { content?: string, tool?: { name: string, arguments: Record<string, unknown> } }} decide - What the model says to a request.
 * @param {{ env?: Record<string, string>, down?: boolean, origin?: string }} [options] - The proxy's configuration, `down` for a server that cannot be reached, and the page's origin when it is not the wallet.
 * @returns {Promise<{ upstream: Array<{ authorization: string | null, body: any }>, fromBrowser: Array<{ method: string, authorization: string | undefined }> }>} What each side saw.
 */
export async function freeAssistant(page, decide, { env = {}, down = false, origin = PAGE } = {}) {
  const store = new InMemoryStore({ now: () => NOW.getTime() });
  const configuration = { OTARI_KEY: UPSTREAM_CREDENTIAL, ALLOWED_ORIGINS: origin, MONTHLY_CAP_TOKENS: "1000000", ...env };
  /** @type {Array<{ authorization: string | null, body: any }>} */
  const upstream = [];
  /** @type {Array<{ method: string, authorization: string | undefined }>} */
  const fromBrowser = [];
  await page.route(`${PROXY_ORIGIN}/**`, async (route) => {
    const incoming = route.request();
    fromBrowser.push({ method: incoming.method(), authorization: (await incoming.allHeaders()).authorization });
    if (down) {
      await route.abort("connectionrefused");
      return;
    }
    const body = incoming.postDataBuffer();
    const request = new Request(incoming.url(), { method: incoming.method(), headers: await incoming.allHeaders(), body: body ?? undefined });
    const reply = await handleProxy(request, configuration, {
      store,
      now: () => NOW,
      fetch: async (/** @type {string} */ _url, /** @type {any} */ init) => {
        const sent = JSON.parse(init.body);
        upstream.push({ authorization: new Headers(init.headers).get("authorization"), body: sent });
        return new Response(sseReply(decide(sent), sent.model), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
  return { upstream, fromBrowser };
}

/**
 * A model that asks for one of the page's actions on the first request, and says "Done." after it has the result.
 *
 * @param {string} name - The tool.
 * @param {Record<string, unknown>} args - Its arguments.
 * @returns {(body: any) => { content?: string, tool?: { name: string, arguments: Record<string, unknown> } }} The script.
 */
export function asksFor(name, args) {
  return (body) => (body.messages.at(-1)?.role === "tool" ? { content: "Done." } : { tool: { name, arguments: args } });
}

/**
 * A streamed model reply, as an OpenAI-compatible server sends it.
 *
 * @param {{ content?: string, tool?: { name: string, arguments: Record<string, unknown> } }} said - What the script says.
 * @param {string} model - The model name the request asked for.
 * @returns {string} The event stream.
 */
export function sseReply(said, model) {
  const chunks = [];
  if (said.content) {
    chunks.push({ model, choices: [{ delta: { content: said.content } }] });
  }
  if (said.tool) {
    chunks.push({ model, choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: said.tool.name, arguments: JSON.stringify(said.tool.arguments) } }] } }] });
  }
  chunks.push({ model, choices: [{ delta: {}, finish_reason: said.tool ? "tool_calls" : "stop" }] });
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

/**
 * The member's own AI provider, stood in for at the address the wallet's own-key route names. No real provider.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {(body: any) => { content?: string, tool?: { name: string, arguments: Record<string, unknown> } }} decide - What the model says.
 * @param {{ origin?: string }} [options] - The page's origin when it is not the wallet.
 * @returns {Promise<Array<{ method: string, url: string, authorization: string | undefined, body: any }>>} What the provider was sent (live).
 */
export async function ownProvider(page, decide, { origin = PAGE } = {}) {
  /** @type {Array<{ method: string, url: string, authorization: string | undefined, body: any }>} */
  const seen = [];
  const cors = { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };
  await page.route("https://api.otari.ai/**", async (route) => {
    const request = route.request();
    const body = request.method() === "POST" ? request.postDataJSON() : null;
    seen.push({ method: request.method(), url: request.url(), authorization: (await request.allHeaders()).authorization, body });
    if (request.method() !== "POST") {
      await route.fulfill({ status: request.method() === "OPTIONS" ? 204 : 404, headers: cors, body: "" });
      return;
    }
    await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: sseReply(decide(body), body.model) });
  });
  return seen;
}
