// The demo's default-inference proxy, used by every site with an assistant: a same-origin-style endpoint that answers
// OpenAI-compatible chat requests, so a member or judge needs no key of their own. The model runs on Cloudflare Workers
// AI through the Worker's `AI` binding, with no key at all (workers-ai.js). Without that binding the proxy forwards to
// an OpenAI-compatible provider (Otari by default) with the publisher's key.
//
// It is built to be hard to abuse and to fail in a way the wallet can explain:
//   - only listed origins, only listed models, a small body, a fixed set of forwarded fields;
//   - a per-client rate limit, a per-client daily budget (neurons on Workers AI, else tokens), a shared day
//     of neurons and a monthly token cap, all checked BEFORE any upstream call;
//   - the client is the connection (CF-Connecting-IP; a whole IPv6 /64). The Origin header is only a
//     filter: a script can set it to anything, so no limit depends on it;
//   - a key, when one is used, lives in `env.OTARI_KEY` and appears only in the one upstream request header, never in
//     a response body, a log line or an error message (this file never logs).
//
// Everything platform specific comes in through `env` and `deps`, so tests run it in Node with fakes.
//
// Spend accounting. Before each upstream call the proxy reserves against the connection's day (UTC days), then against
// the month's token cap. The token estimate of the prompt is ceil(promptBytes / 2), where promptBytes is the UTF-8 size
// of the JSON of messages, tools, tool_choice and response_format.
//
// The month, in tokens: ceil(promptBytes / 2) + clamped max_tokens. A token is never less than one byte of text, so on
// the densest adversarial text the reservation is at most twice the real prompt cost: real spend can exceed the cap by
// up to 2x. OPERATOR NOTE: set MONTHLY_CAP_TOKENS to at most 50% of the true monthly budget. The month adds any
// `usage.total_tokens` above the reservation and never refunds.
//
// The connection's day, on Workers AI: neurons (IP_DAILY_CAP_NEURONS), priced from the same estimate and max_tokens,
// then settled up or down to what the answer says it cost (kept as reserved when it says nothing). Every answer's
// settled neurons are also added to one count for everybody's day. When that reaches DAILY_CAP_NEURONS, or Cloudflare
// says the free allowance is used up, the model is not asked again until 00:00 UTC.
//
// The connection's day, with an OpenAI-compatible provider: tokens (IP_DAILY_CAP_TOKENS), topped up like the month.
// A provider's streamed answers stay reservation-only.
//
// Only text content is accepted (images, audio and files are refused), and the prompt is capped at 48,000 bytes, so
// the estimate cannot be dodged with a token-heavy non-text part. A reservation the month refuses is given back to
// the connection's day.

/**
 * The bindings the proxy reads. Only `OTARI_KEY` is a secret.
 *
 * @typedef {object} ProxyEnv
 * @property {import("./workers-ai.js").AiBinding} [AI] - The Workers AI binding. When set, it answers and no key is used.
 * @property {string} [WORKERS_AI_MODEL] - The Cloudflare model that answers, whatever listed name the page asked for. Default `@cf/google/gemma-4-26b-a4b-it`.
 * @property {string} [OTARI_KEY] - The publisher's Otari API key (secret).
 * @property {string} [UPSTREAM_BASE] - Default `https://api.otari.ai/api/v1`. Must be an https URL, else the proxy is disabled.
 * @property {string} [ALLOWED_ORIGINS] - Comma-separated exact origins allowed to call the proxy. Empty: none.
 * @property {string} [ALLOWED_MODELS] - Comma-separated model ids. Default `alibaba/qwen3.8-flash`.
 * @property {string | number} [RATE_PER_MIN] - Requests per client per minute. Default 20.
 * @property {string | number} [MONTHLY_CAP_TOKENS] - Required positive integer. Without it the proxy is disabled. Set it to at most 50% of the true monthly token budget: reservations are estimates that can understate real spend by up to 2x.
 * @property {string | number} [MAX_TOKENS_CLAMP] - Ceiling for `max_tokens`. Default 2048.
 * @property {string | number} [IP_DAILY_CAP_TOKENS] - Without the AI binding: tokens one connection may reserve per UTC day. Default 200,000.
 * @property {string | number} [IP_DAILY_CAP_NEURONS] - With the AI binding: neurons one connection may use per UTC day. Default 2,500.
 * @property {string | number} [DAILY_CAP_NEURONS] - With the AI binding: neurons everybody may use per UTC day. Default 10,000 (the free plan's allowance).
 */

/**
 * What a test (or the Worker entry) injects.
 *
 * @typedef {object} ProxyDeps
 * @property {import("./store.js").ProxyStore} [store] - The counters. Without it the proxy fails closed (503).
 * @property {typeof fetch} [fetch] - The upstream fetch. Default `globalThis.fetch`.
 * @property {() => Date} [now] - The clock. Default `() => new Date()`.
 * @property {number} [timeoutMs] - Upstream timeout. Default 60000.
 * @property {number} [hedgeMs] - When a stalled Workers AI run gets a second try. Default 12000.
 */

import { clientKey } from "./client.js";
import { DailyAllowanceError, DEFAULT_WORKERS_AI_MODEL, neuronsFor, runWorkersAi } from "./workers-ai.js";

const DEFAULT_UPSTREAM = "https://api.otari.ai/api/v1";
const DEFAULT_MODEL = "alibaba/qwen3.8-flash";
const DEFAULT_RATE = 20;
const DEFAULT_CLAMP = 2048;
/** About four questions that use the page's tools, or twenty short ones. */
const DEFAULT_DAILY_CAP = 200_000;
/** About eleven questions that ask a pantry, at about 220 neurons each (measured). */
const DEFAULT_CLIENT_NEURONS = 2_500;
/** The free plan's allowance, for all visitors together. */
const DEFAULT_SHARED_NEURONS = 10_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const BODY_CAP_BYTES = 65_536;
const MAX_MESSAGES = 100;
const PROMPT_CAP_BYTES = 48_000;
const SMALL_FIELD_CAP_BYTES = 16 * 1024;
const RECONCILE_BODY_CAP_BYTES = 256 * 1024;
const RATE_WINDOW_SECONDS = 60;
const CHAT_PATH = "/v1/chat/completions";

/** The only fields forwarded upstream. Anything else (`user`, `metadata`, `n`, `store`, ...) is dropped silently. */
const FIELD_ALLOWLIST = ["model", "messages", "stream", "temperature", "top_p", "max_tokens", "tools", "tool_choice", "response_format", "stop", "seed"];

const ENCODER = new TextEncoder();

const CAPPED_MESSAGE = "The free model has reached its monthly limit. Add your own key in AI model settings to continue.";
const SHARED_DAILY_MESSAGE = "The free model has used up today's free allowance, which all visitors share. Add your own key in AI model settings to continue.";
const DAILY_MESSAGE = "The free model has reached today's limit for your connection. Add your own key in AI model settings to continue.";

/**
 * @param {unknown} value - A configuration value.
 * @returns {string[]} Its comma-separated, trimmed, non-empty parts.
 */
function list(value) {
  return typeof value === "string" ? value.split(",").map((part) => part.trim()).filter((part) => part !== "") : [];
}

/**
 * @param {unknown} value - A configuration value (a string or a number).
 * @returns {number | null} A positive safe integer written in plain digits, else null.
 */
function positiveInt(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value).trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    return null;
  }
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * @param {ProxyEnv} env - The bindings.
 * @returns {{ origins: Set<string>, models: string[], rate: number, clamp: number, daily: number, sharedNeurons: number, cap: number | null, ready: boolean, ai: { binding: import("./workers-ai.js").AiBinding, model: string } | null, key: string | null, upstream: string | null }} The parsed configuration (`ready` is false when nothing can answer; `upstream` is null when UPSTREAM_BASE is not a plain https URL).
 */
function readConfig(env) {
  const models = list(env.ALLOWED_MODELS);
  const configured = typeof env.UPSTREAM_BASE === "string" && env.UPSTREAM_BASE.trim() !== "" ? env.UPSTREAM_BASE.trim() : DEFAULT_UPSTREAM;
  const key = typeof env.OTARI_KEY === "string" && env.OTARI_KEY !== "" ? env.OTARI_KEY : null;
  const upstream = httpsBase(configured);
  const cap = positiveInt(env.MONTHLY_CAP_TOKENS);
  const served = typeof env.WORKERS_AI_MODEL === "string" && env.WORKERS_AI_MODEL.trim() !== "" ? env.WORKERS_AI_MODEL.trim() : DEFAULT_WORKERS_AI_MODEL;
  const ai = env.AI ? { binding: env.AI, model: served } : null;
  return {
    ready: cap !== null && (ai ? /^@cf\/[\w.-]+\/[\w.-]+$/.test(ai.model) : key !== null && upstream !== null),
    ai,
    origins: new Set(list(env.ALLOWED_ORIGINS)),
    models: models.length > 0 ? models : [DEFAULT_MODEL],
    rate: positiveInt(env.RATE_PER_MIN) ?? DEFAULT_RATE,
    clamp: positiveInt(env.MAX_TOKENS_CLAMP) ?? DEFAULT_CLAMP,
    // One connection's day, counted in neurons when Cloudflare answers and in tokens otherwise.
    daily: ai ? (positiveInt(env.IP_DAILY_CAP_NEURONS) ?? DEFAULT_CLIENT_NEURONS) : (positiveInt(env.IP_DAILY_CAP_TOKENS) ?? DEFAULT_DAILY_CAP),
    sharedNeurons: positiveInt(env.DAILY_CAP_NEURONS) ?? DEFAULT_SHARED_NEURONS,
    cap,
    key,
    upstream,
  };
}

/**
 * @param {string} text - A configured base URL.
 * @returns {string | null} The URL without trailing slashes when it is an https URL with no credentials, query or fragment, else null.
 */
function httpsBase(text) {
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      return null;
    }
    return text.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * @param {string | null} allowedOrigin - The request's Origin when it is allowed, else null.
 * @returns {Headers} The headers every response carries.
 */
function baseHeaders(allowedOrigin) {
  const headers = new Headers({
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "600",
    "Access-Control-Expose-Headers": "Retry-After",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (allowedOrigin !== null) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
  }
  return headers;
}

/**
 * @param {string | null} allowedOrigin - The request's Origin when allowed, else null.
 * @param {number} status - The HTTP status.
 * @param {unknown} body - A JSON value.
 * @param {Record<string, string>} [extra] - More headers.
 * @returns {Response} A JSON response with the common headers.
 */
function jsonResponse(allowedOrigin, status, body, extra = {}) {
  const headers = baseHeaders(allowedOrigin);
  headers.set("Content-Type", "application/json");
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Read a body, stopping as soon as more than `cap` bytes have arrived.
 *
 * @param {{ headers: Headers, body: ReadableStream<Uint8Array> | null }} req - A request or response.
 * @param {number} cap - The most bytes accepted.
 * @returns {Promise<Uint8Array | null>} The bytes, or null when the body is over the cap (the rest is not read).
 */
async function readCapped(req, cap) {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > cap) {
    req.body?.cancel().catch(() => undefined);
    return null;
  }
  if (req.body === null) {
    return new Uint8Array(0);
  }
  const reader = req.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > cap) {
      // Not awaited: cancelling one branch of a tee'd body settles only when the other branch is done.
      reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * @param {unknown} value - A JSON value.
 * @returns {number} The UTF-8 size of its JSON.
 */
function jsonBytes(value) {
  return ENCODER.encode(JSON.stringify(value)).length;
}

/**
 * @param {unknown} content - A message's `content`.
 * @param {unknown} role - The message's `role`.
 * @returns {boolean} True for text only: a string, an array of `{ type: "text", text: string }` parts, or (for an assistant message) null/absent.
 */
function textOnly(content, role) {
  if (typeof content === "string") {
    return true;
  }
  if (content === null || content === undefined) {
    return role === "assistant";
  }
  return Array.isArray(content) && content.every((part) => isObject(part) && part.type === "text" && typeof part.text === "string");
}

/**
 * @param {unknown} value - Any value.
 * @returns {value is Record<string, any>} True for a plain JSON object (not null, not an array).
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a parsed chat body and build what is forwarded.
 *
 * @param {Record<string, any>} body - The parsed request body.
 * @param {{ models: string[], clamp: number }} config - The limits.
 * @returns {{ ok: true, forward: Record<string, any>, input: number, estimate: number } | { ok: false, response: { status: number, body: unknown } }} The result.
 */
function sanitize(body, config) {
  if (typeof body.model !== "string" || !config.models.includes(body.model)) {
    return { ok: false, response: { status: 400, body: { error: "model_not_allowed", allowed: config.models } } };
  }
  const { messages } = body;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES || !messages.every(isObject)) {
    return { ok: false, response: { status: 400, body: { error: "bad_request", field: "messages" } } };
  }
  if (!messages.every((m) => textOnly(m.content, m.role))) {
    return { ok: false, response: { status: 400, body: { error: "unsupported_content" } } };
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return { ok: false, response: { status: 400, body: { error: "bad_request", field: "stream" } } };
  }
  const requested = body.max_tokens ?? body.max_completion_tokens;
  if (requested !== undefined && requested !== null && (!Number.isInteger(requested) || requested <= 0)) {
    return { ok: false, response: { status: 400, body: { error: "bad_request", field: "max_tokens" } } };
  }
  /** @type {Record<string, any>} */
  const forward = {};
  for (const field of FIELD_ALLOWLIST) {
    if (Object.hasOwn(body, field) && body[field] !== undefined) {
      forward[field] = body[field];
    }
  }
  for (const field of ["tools", "tool_choice", "response_format"]) {
    if (forward[field] !== undefined && jsonBytes(forward[field]) > SMALL_FIELD_CAP_BYTES) {
      return { ok: false, response: { status: 400, body: { error: "bad_request", field } } };
    }
  }
  const promptBytes = jsonBytes(messages) + (forward.tools === undefined ? 0 : jsonBytes(forward.tools));
  if (promptBytes > PROMPT_CAP_BYTES) {
    return { ok: false, response: { status: 413, body: { error: "prompt_too_large" } } };
  }
  forward.max_tokens = Math.min(requested ?? config.clamp, config.clamp);
  const extraBytes = (forward.tool_choice === undefined ? 0 : jsonBytes(forward.tool_choice)) + (forward.response_format === undefined ? 0 : jsonBytes(forward.response_format));
  const input = Math.ceil((promptBytes + extraBytes) / 2);
  return { ok: true, forward, input, estimate: input + forward.max_tokens };
}

/**
 * Handle one request to the proxy.
 *
 * @param {Request} req - The incoming request.
 * @param {ProxyEnv} env - The bindings.
 * @param {ProxyDeps} [deps] - Injected store, fetch, clock and timeout.
 * @returns {Promise<Response>} The response. Never throws.
 */
export async function handleProxy(req, env, deps = {}) {
  const config = readConfig(env ?? {});
  const origin = req.headers.get("origin");
  const allowedOrigin = origin !== null && config.origins.has(origin) ? origin : null;
  /** @type {(status: number, body: unknown, extra?: Record<string, string>) => Response} */
  const reply = (status, body, extra) => jsonResponse(allowedOrigin, status, body, extra);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: baseHeaders(allowedOrigin) });
  }

  const path = new URL(req.url).pathname;
  const now = deps.now ?? (() => new Date());
  try {
    if (req.method === "GET" && path === "/status") {
      return await status(config, deps, now(), reply);
    }
    if (req.method === "POST" && path === CHAT_PATH) {
      return await chat(req, config, deps, now(), allowedOrigin, reply);
    }
    return reply(404, { error: "not_found" });
  } catch {
    // A store or runtime failure: fail closed. The log line is fixed text: no body, header or value.
    console.error("proxy: store unavailable");
    return reply(503, { error: "unavailable" });
  }
}

const DAY_MS = 86_400_000;

/**
 * @param {number} t - Epoch milliseconds.
 * @returns {string} The UTC day, `YYYY-MM-DD`.
 */
function dayKey(t) {
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * @param {number} t - Epoch milliseconds.
 * @returns {string} The UTC month, `YYYY-MM`.
 */
function monthKey(t) {
  return new Date(t).toISOString().slice(0, 7);
}

/**
 * @param {number} t - Epoch milliseconds.
 * @returns {string} Whole seconds until the next UTC day, for `Retry-After`.
 */
function untilMidnight(t) {
  return String(Math.ceil((DAY_MS - (t % DAY_MS)) / 1000));
}

/**
 * The store key of everybody's neurons for one day, kept beside the monthly counts.
 *
 * @param {number} t - Epoch milliseconds.
 * @returns {string} `neurons:YYYY-MM-DD`.
 */
function sharedKey(t) {
  return `neurons:${dayKey(t)}`;
}

/**
 * @param {ReturnType<typeof readConfig>} config - The configuration.
 * @param {import("./store.js").ProxyStore} store - The counters.
 * @param {number} t - Epoch milliseconds.
 * @returns {Promise<boolean>} Whether everybody's allowance for the day is used up (never for a provider with a key).
 */
async function daySpent(config, store, t) {
  return config.ai !== null && (await store.getSpend(sharedKey(t))) >= config.sharedNeurons;
}

/**
 * GET /status: can the default model be used right now? Shows no spend numbers.
 *
 * @param {ReturnType<typeof readConfig>} config - The configuration.
 * @param {ProxyDeps} deps - The injected pieces.
 * @param {Date} when - The current time.
 * @param {(status: number, body: unknown, extra?: Record<string, string>) => Response} reply - The response builder.
 * @returns {Promise<Response>} The response.
 */
async function status(config, deps, when, reply) {
  const model = config.models[0];
  const served = config.ai ? { served_by: config.ai.model } : {};
  if (!config.ready || config.cap === null) {
    return reply(200, { available: false, reason: "unconfigured", model });
  }
  if (!deps.store) {
    throw new Error("no store");
  }
  const t = when.getTime();
  if ((await deps.store.getSpend(monthKey(t))) >= config.cap) {
    return reply(200, { available: false, reason: "capped", model, ...served });
  }
  return (await daySpent(config, deps.store, t)) ? reply(200, { available: false, reason: "daily_capped", model, ...served }) : reply(200, { available: true, model, ...served });
}

/**
 * POST /v1/chat/completions. Every refusal happens before the upstream call.
 *
 * @param {Request} req - The request.
 * @param {ReturnType<typeof readConfig>} config - The configuration.
 * @param {ProxyDeps} deps - The injected pieces.
 * @param {Date} when - The current time.
 * @param {string | null} allowedOrigin - The request's Origin when allowed.
 * @param {(status: number, body: unknown, extra?: Record<string, string>) => Response} reply - The response builder.
 * @returns {Promise<Response>} The response.
 */
async function chat(req, config, deps, when, allowedOrigin, reply) {
  if (allowedOrigin === null) {
    return reply(403, { error: "origin_not_allowed" });
  }
  if (!config.ready || config.cap === null) {
    return reply(503, { error: "default_inference_unconfigured" });
  }
  const { store } = deps;
  if (!store) {
    throw new Error("no store");
  }
  const t = when.getTime();
  const client = clientKey(req.headers.get("cf-connecting-ip"));

  const windowMs = RATE_WINDOW_SECONDS * 1000;
  const count = await store.incrRate(client, RATE_WINDOW_SECONDS);
  if (count > config.rate) {
    const retryAfter = RATE_WINDOW_SECONDS - Math.floor((t % windowMs) / 1000);
    return reply(429, { error: "rate_limited" }, { "Retry-After": String(retryAfter) });
  }

  const bytes = await readCapped(req, BODY_CAP_BYTES);
  if (bytes === null) {
    return reply(413, { error: "payload_too_large" });
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return reply(400, { error: "bad_json" });
  }
  if (!isObject(parsed)) {
    return reply(400, { error: "bad_request", field: "body" });
  }
  const checked = sanitize(parsed, config);
  if (!checked.ok) {
    return reply(checked.response.status, checked.response.body);
  }

  const sharedDailyCapped = () => reply(429, { error: "default_inference_daily_capped", message: SHARED_DAILY_MESSAGE }, { "Retry-After": untilMidnight(t) });
  if (await daySpent(config, store, t)) {
    return sharedDailyCapped();
  }

  // Both caps are enforced here, before the upstream call, and a refused reservation never forwards. The
  // connection's day comes first, so that one connection that is over its budget cannot use up the month.
  const day = dayKey(t);
  const share = config.ai ? neuronsFor(checked.input, checked.forward.max_tokens) : checked.estimate;
  if (!(await store.reserveClient(day, client, share, config.daily))) {
    // A used-up month is the thing to say: coming back tomorrow would not help.
    if ((await store.getSpend(monthKey(t))) + checked.estimate > config.cap) {
      return reply(429, { error: "default_inference_capped", message: CAPPED_MESSAGE });
    }
    return reply(429, { error: "client_daily_capped", message: DAILY_MESSAGE }, { "Retry-After": untilMidnight(t) });
  }
  if (!(await store.reserveSpend(monthKey(t), checked.estimate, config.cap))) {
    await store.releaseClient(day, client, share);
    return reply(429, { error: "default_inference_capped", message: CAPPED_MESSAGE });
  }

  const doFetch = deps.fetch ?? globalThis.fetch;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  /** @type {Response} */
  let upstream;
  /** @type {unknown} */
  let tokens;
  /** @type {number | undefined} */
  let neurons;
  try {
    if (config.ai) {
      ({ response: upstream, tokens, neurons } = await runWorkersAi(config.ai.binding, config.ai.model, checked.forward, { signal, hedgeMs: deps.hedgeMs }));
    } else {
      upstream = await doFetch(`${config.upstream}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.key}`,
          "Content-Type": "application/json",
          Accept: checked.forward.stream === true ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(checked.forward),
        signal,
        redirect: "manual",
      });
    }
  } catch (error) {
    if (error instanceof DailyAllowanceError) {
      // Count the day as full, so that nobody's next request reaches the model.
      await store.addSpend(sharedKey(t), config.sharedNeurons).catch(() => console.error("proxy: spend reconcile failed"));
      return sharedDailyCapped();
    }
    const timedOut = signal.aborted || (error instanceof Error && error.name === "TimeoutError");
    return timedOut ? reply(504, { error: "upstream_timeout" }) : reply(502, { error: "upstream_unreachable" });
  }

  // Only a 2xx answer is passed through. An upstream error body is discarded unread (it could carry
  // our key, our account state or a stack trace) and replaced by a fixed error.
  if (upstream.status < 200 || upstream.status >= 300) {
    await upstream.body?.cancel().catch(() => undefined);
    const code = upstream.status;
    if (code === 401 || code === 403) {
      return reply(502, { error: "upstream_auth" });
    }
    if (code === 429) {
      return reply(503, { error: "upstream_busy" });
    }
    if (code >= 500) {
      return reply(502, { error: "upstream_error", status: code });
    }
    if (code >= 400) {
      return reply(code, { error: "upstream_error", status: code });
    }
    return reply(502, { error: "upstream_unreachable" });
  }

  if (!config.ai && checked.forward.stream !== true) {
    tokens = await reportedTokens(upstream.clone());
  }
  await reconcile(store, { month: monthKey(t), day, client, shared: config.ai ? sharedKey(t) : null }, { estimate: checked.estimate, share }, { tokens, neurons });

  // Pass the status, the Content-Type and the body through. No other upstream header is copied, so
  // a Set-Cookie or an authorization-like header never reaches the browser.
  const headers = baseHeaders(allowedOrigin);
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) {
    headers.set("Content-Type", contentType);
  }
  const bodyless = upstream.status === 204 || upstream.status === 205;
  return new Response(bodyless ? null : upstream.body, { status: upstream.status, headers });
}

/**
 * @param {Response} copy - A clone of a provider's whole answer (the client gets the original).
 * @returns {Promise<unknown>} Its `usage.total_tokens`, or undefined for a body over 256 KB or one that is not JSON.
 */
async function reportedTokens(copy) {
  try {
    const bytes = await readCapped(copy, RECONCILE_BODY_CAP_BYTES);
    return bytes === null ? undefined : JSON.parse(new TextDecoder().decode(bytes))?.usage?.total_tokens;
  } catch {
    return undefined;
  }
}

/**
 * Settle an answered request. Best effort: a store failure leaves the reservations as they are. The month only ever
 * gains the tokens above its reservation. On Workers AI the connection's day moves up or down to the answer's neurons,
 * and everybody's day gains them; an answer that says nothing about its cost is counted as reserved.
 *
 * @param {import("./store.js").ProxyStore} store - The counters.
 * @param {{ month: string, day: string, client: string, shared: string | null }} where - What the reservations were made under (`shared` is null for a provider with a key).
 * @param {{ estimate: number, share: number }} reserved - The month's tokens and the connection's share.
 * @param {{ tokens: unknown, neurons: number | undefined }} used - What the answer reported.
 * @returns {Promise<void>}
 */
async function reconcile(store, { month, day, client, shared }, { estimate, share }, { tokens, neurons }) {
  const excess = typeof tokens === "number" && Number.isSafeInteger(tokens) ? Math.max(0, tokens - estimate) : 0;
  const settled = shared === null ? share + excess : (neurons ?? share);
  try {
    if (excess > 0) {
      await store.addSpend(month, excess);
    }
    if (settled > share) {
      await store.addClient(day, client, settled - share);
    } else if (settled < share) {
      await store.releaseClient(day, client, share - settled);
    }
    if (shared !== null) {
      await store.addSpend(shared, settled);
    }
  } catch {
    console.error("proxy: spend reconcile failed");
  }
}
