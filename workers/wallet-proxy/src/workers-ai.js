// The free assistant's model on Cloudflare Workers AI, reached through the Worker's own `AI` binding: no API key
// exists, so none can leak. The proxy (proxy.js) has already checked and counted the request.
//
// The model is always asked for a whole answer. Cloudflare documents the shape of a whole answer that calls tools
// (an OpenAI-style `choices` object) but not of a streamed one, and a whole answer carries its real token count. A
// caller that asked for a stream gets that answer as OpenAI-style events.

/** @typedef {{ run: (model: string, input: Record<string, any>) => Promise<unknown> }} AiBinding */

export const DEFAULT_WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

/**
 * The model answers at once instead of writing out its thinking first. Measured on the wallet's own requests (28 Dec 2026):
 * 1 to 4 seconds a call instead of 6 to 18, with the same choice of tools. `reasoning_effort: "none"` had no effect.
 */
const NO_THINKING = { chat_template_kwargs: { enable_thinking: false } };

/**
 * How long a run may stall before one second try starts. Most calls answer in 1 to 5 seconds, a long text in about 10,
 * and now and then one waits 20 to 50 in Cloudflare's queue (measured 28 Dec 2026).
 */
const HEDGE_MS = 12_000;

/** The default model's price in neurons per million tokens (Cloudflare's pricing page, read 28 Dec 2026). */
const INPUT_RATE = 9_091;
const OUTPUT_RATE = 27_273;

/**
 * @param {number} input - Input tokens.
 * @param {number} output - Output tokens.
 * @returns {number} The neurons they cost on the default model, rounded up.
 */
export function neuronsFor(input, output) {
  return Math.ceil((input * INPUT_RATE + output * OUTPUT_RATE) / 1_000_000);
}

/**
 * @param {any} usage - An answer's `usage`.
 * @returns {number | undefined} Its neurons: Cloudflare's own figure, else priced from its tokens. Undefined when it says neither.
 */
function usedNeurons(usage) {
  const { neurons, prompt_tokens: input, completion_tokens: output } = usage ?? {};
  if (Number.isFinite(neurons) && neurons >= 0) {
    return neurons;
  }
  return Number.isSafeInteger(input) && Number.isSafeInteger(output) && input >= 0 && output >= 0 ? neuronsFor(input, output) : undefined;
}

/** Thrown when the account's free daily allowance (10,000 neurons on the free plan, reset at 00:00 UTC) is used up. */
export class DailyAllowanceError extends Error {}

/**
 * Run one checked chat request.
 *
 * @param {AiBinding} ai - The Worker's AI binding.
 * @param {string} model - A Cloudflare model id.
 * @param {Record<string, any>} forward - The checked request (OpenAI-style). Its `model` is the name the page asked for, not a Cloudflare one.
 * @param {{ signal: AbortSignal, hedgeMs?: number }} options - `hedgeMs` is when the second try starts. `signal` ends the wait, by rejecting. The model run itself cannot be cancelled.
 * @returns {Promise<{ response: Response, tokens: unknown, neurons?: number }>} The answer, as JSON or as events, its reported
 *   token count and its cost in whole neurons (both doubled when a second try ran; undefined when the answer says neither). A
 *   failure is an empty response with the status that fits it; none of Cloudflare's words are kept.
 * @throws {DailyAllowanceError} When the day's free allowance is used up.
 */
export async function runWorkersAi(ai, model, forward, { signal, hedgeMs = HEDGE_MS }) {
  const { model: _asked, stream, ...asked } = forward;
  const input = { ...asked, ...NO_THINKING };
  /** @type {any} */
  let answer;
  let runs = 0;
  const run = async () => {
    runs += 1;
    return ai.run(model, input);
  };
  try {
    answer = await Promise.race([hedged(run, hedgeMs), aborted(signal)]);
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    return { response: new Response(null, { status: failureStatus(error) }), tokens: undefined };
  }
  const message = answer?.choices?.[0]?.message;
  if (typeof message !== "object" || message === null) {
    return { response: new Response(null, { status: 502 }), tokens: undefined };
  }
  const response = stream === true
    ? new Response(asEvents(answer), { headers: { "Content-Type": "text/event-stream" } })
    : new Response(JSON.stringify(answer), { headers: { "Content-Type": "application/json" } });
  const used = answer.usage?.total_tokens;
  const cost = usedNeurons(answer.usage);
  return { response, tokens: typeof used === "number" ? used * runs : undefined, neurons: cost === undefined ? undefined : Math.max(1, Math.ceil(cost * runs)) };
}

/**
 * @param {() => Promise<unknown>} run - Starts one run.
 * @param {number} afterMs - When to start the second, if the first has neither answered nor failed.
 * @returns {Promise<unknown>} The first answer. Rejects with the first failure when no run is left.
 */
function hedged(run, afterMs) {
  return new Promise((resolve, reject) => {
    let open = 1;
    /** @type {unknown} */
    let first;
    const failed = (/** @type {unknown} */ error) => {
      clearTimeout(timer);
      first ??= error;
      open -= 1;
      if (open === 0) {
        reject(first);
      }
    };
    const done = (/** @type {unknown} */ value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      open += 1;
      run().then(done, failed);
    }, afterMs);
    run().then(done, failed);
  });
}

/**
 * @param {AbortSignal} signal - A signal.
 * @returns {Promise<never>} Rejects when the signal aborts.
 */
function aborted(signal) {
  return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

/**
 * Cloudflare's pages do not list the codes a binding throws, so both the likely codes and the words are read. Not yet
 * checked against a real exhausted account.
 *
 * @param {unknown} error - What the binding threw.
 * @returns {number} 429 for a busy model, else 502.
 * @throws {DailyAllowanceError} When the error says the day's allowance is used up.
 */
function failureStatus(error) {
  const text = error instanceof Error ? error.message : String(error);
  // This closes the day for everybody, so digits inside an id ("...-4006-...") do not count.
  if (/(?<![\w-])(4006|3036)(?![\w-])|daily free allocation/i.test(text)) {
    throw new DailyAllowanceError();
  }
  return /\b(3040|429)\b|capacity|rate.?limit/i.test(text) ? 429 : 502;
}

/**
 * @param {any} answer - A whole OpenAI-style answer.
 * @returns {string} The same answer as the body of an event stream: the message, then the finish reason and usage.
 */
function asEvents(answer) {
  const { message, finish_reason } = answer.choices[0];
  const head = { id: answer.id, object: "chat.completion.chunk", created: answer.created, model: answer.model };
  const calls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
    ? { tool_calls: message.tool_calls.map((/** @type {any} */ call, /** @type {number} */ index) => ({ index, ...call })) }
    : {};
  const chunks = [
    { ...head, choices: [{ index: 0, delta: { role: "assistant", content: message.content ?? "", ...calls }, finish_reason: null }] },
    { ...head, choices: [{ index: 0, delta: {}, finish_reason: finish_reason ?? "stop" }], usage: answer.usage },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}
