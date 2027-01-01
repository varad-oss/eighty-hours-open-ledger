// llm.js — the LlmClient intrinsic: an OpenAI-compatible chat-completions client.
// Changed by agentic-web. See README.md in this folder for what changed.
// Changed by Open Ledger (patches/wallet/0004, 0009): a keyless client, which never sends a key.

import { assertModelForRouter, normalizeModelName } from "./model.js";
import { ProviderError } from "./provider-error.js";
import { ProviderHttpError } from "./provider-http-error.js";

function hostOf(url) {
  try { return new URL(url).host; } catch { return url || "?"; }
}

export function isMockResponse(configuredMock, routeKind, model) {
  return !!configuredMock || routeKind === "mock" || /neuro-san-mock/.test(model || "");
}

export function browserMockCompletion(messages = [], tools = []) {
  const called = new Set(messages.filter((m) => m?.role === "tool" && m.name).map((m) => m.name));
  const available = (tools || []).map((tool) => tool?.function).filter((fn) => fn?.name);
  const next = available.find((fn) => !called.has(fn.name));
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const request = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content || "");
  if (next) {
    const args = {};
    const schema = next.parameters || {};
    for (const name of schema.required || []) args[name] = request;
    for (const name of ["request", "inquiry", "search_terms", "query", "input"]) {
      if (schema.properties?.[name] || (schema.required || []).includes(name)) args[name] ??= request;
    }
    return {
      content: "",
      toolCalls: [{
        id: `call_${next.name}`,
        type: "function",
        function: { name: next.name, arguments: JSON.stringify(args) },
      }],
      finishReason: "tool_calls",
      usage: null,
      model: "neuro-san-mock-browser",
    };
  }
  const results = messages.filter((m) => m?.role === "tool").map((m) => String(m.content || ""));
  const content = results.length
    ? `(mock summary) Based on the tools I consulted: ${results.join(" ").slice(0, 1200)}`
    : "(mock) I have no grounded tool output to summarize for this request.";
  return { content, toolCalls: [], finishReason: "stop", usage: null, model: "neuro-san-mock-browser" };
}

//
// In production this is @langchain/openai's ChatOpenAI pointed at a router base
// URL. Here it is a direct fetch to any OpenAI-compatible endpoint (LiteLLM,
// OpenRouter, vLLM, Ollama, Docker Model Runner, or the demo mock router). The
// BYOK key is never put in the URL and is sent only to the chosen router as
// Authorization.

// Open Ledger 0004. What the free assistant's server (workers/wallet-proxy) says, in words for the member.
// Not every refusal is the member's to fix, so each message also says what to do next.
export function keylessProblem(status, body, retryAfter, host) {
  let code = "";
  try {
    const parsed = JSON.parse(body);
    code = String(parsed?.error?.code ?? parsed?.error ?? "");
  } catch { /* not JSON */ }
  const own = "Add your own AI key in AI model settings to keep going.";
  switch (code) {
    case "default_inference_capped":
      return `The free assistant has reached its monthly limit. ${own}`;
    // Open Ledger 0009: the proxy's daily limit for one connection (one IP address).
    case "client_daily_capped":
      return `The free assistant has reached today's limit for your connection. It starts again at midnight UTC. ${own}`;
    // Open Ledger 0010: the model's free daily allowance, which every visitor of every site shares.
    case "default_inference_daily_capped":
      return `The free assistant has used up today's free allowance, which all visitors share. It starts again at midnight UTC. ${own}`;
    case "rate_limited": {
      const seconds = Number.parseInt(retryAfter, 10);
      return `Too many requests to the free assistant. ${Number.isFinite(seconds) && seconds > 0 ? `Try again in ${seconds} seconds.` : "Wait a minute and try again."}`;
    }
    case "prompt_too_large":
    case "payload_too_large":
      return `This conversation is too long for the free assistant. Start a new chat, or add your own AI key in AI model settings.`;
    case "default_inference_unconfigured":
      return `The free assistant is not switched on right now. ${own}`;
    case "origin_not_allowed":
      return `The free assistant does not accept requests from this page. ${own}`;
    case "model_not_allowed":
      return `The free assistant does not offer the model this page asked for. ${own}`;
    default:
      return `The free assistant (${host}) could not answer (HTTP ${status}). Try again, or add your own AI key in AI model settings.`;
  }
}

// Changed by Open Ledger (patches/wallet/0006): where a member's own key may be sent.
function hostName(url) {
  try { return new URL(url, globalThis.location?.href).hostname.toLowerCase().replace(/\.+$/, ""); } catch { return ""; }
}

export function sameHost(left, right) {
  const host = hostName(left);
  return host !== "" && host === hostName(right);
}

/** @returns {string} Why a real key must not be sent to this address, or "" when it may. */
export function keyRefusal(url, freeRouter = "") {
  let parsed;
  try { parsed = new URL(url, globalThis.location?.href); } catch { return "Your key was not sent: the provider address is not a web address."; }
  if (freeRouter && sameHost(url, freeRouter)) return "Your key was not sent: that address is the free assistant's server. Choose your own provider's address.";
  const host = hostName(url);
  const thisComputer = host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (parsed.protocol === "http:" && !thisComputer) return "Your key was not sent: plain http would show it to the network. Use an https address.";
  return "";
}

export class LlmClient {
  // keyless: the page's own manifest marks this router as free to call with no key (engine.js, selectTopRouter).
  // A keyless client never sends a key, even when it is handed one.
  constructor({ baseUrl, apiKey, trace, mock, publisherFunded, keyless, freeRouter }) {
    this.freeRouter = freeRouter || "";
    this.baseUrl = (baseUrl || "").replace(/\/$/, "");
    this.keyless = keyless === true && !mock;
    this.trace = trace;
    this.mock = !!mock;
    // A publisher-funded router is paid for by the site. It needs no key and
    // never receives the visitor's.
    this.publisherFunded = !!publisherFunded;
    this.apiKey = this.publisherFunded || this.keyless ? "" : apiKey || "";
  }

  // messages: [{role, content, tool_calls?, tool_call_id?, name?}]
  // tools: [{type:'function', function:{name, description, parameters}}]
  // onContentDelta: (text) => void  — streamed natural-language tokens
  async chat({ model, messages, tools, toolChoice, origin, parentSpan, onContentDelta, signal }) {
    model = normalizeModelName(model);
    // A real (non-mock) router with no API key: refuse rather than forward the
    // placeholder "demo" to a live provider (which returns a confusing 401). This
    // happens e.g. when a shared/reloaded URL keeps the proxy router but no saved
    // BYOK profile/key is available in this browser.
    if (!this.mock && !this.publisherFunded && !this.keyless && (!this.apiKey || this.apiKey === "demo")) {
      throw new Error(`An AI provider key is required for ${hostOf(this.baseUrl) || "the configured provider"}. Open ⚙ AI model settings, paste your key, then select Save and start. Your key stays in this browser and is sent only to the configured provider.`);
    }
    if (!this.mock && !this.keyless && this.apiKey && this.apiKey !== "demo") {
      const refusal = keyRefusal(this.baseUrl, this.freeRouter);
      if (refusal) throw new Error(refusal);
    }
    assertModelForRouter(model, this.mock, hostOf(this.baseUrl));
    const span = this.trace?.start("model_call", {
      parent: parentSpan,
      origin,
      model,
      mock: this.mock,
      routerHost: hostOf(this.baseUrl),
      endpoint: `${this.baseUrl}/chat/completions`,
      keySource: this.keyless ? "none (free assistant)" : this.publisherFunded ? "none: paid for by this site" : this.apiKey ? "local BYOK (not shown)" : "none",
      toolNames: (tools || []).map((t) => t.function.name),
    });

    const body = {
      model,
      messages,
      stream: true,
    };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = toolChoice || "auto"; // Open Ledger 0011: a helper with one partner must ask it first
    }

    try {
      if (this.baseUrl === "browser://mock") {
        signal?.throwIfAborted?.();
        const result = browserMockCompletion(messages, tools);
        if (result.content) {
          onContentDelta?.(result.content);
          this.trace?.update(span, { streamChunk: result.content });
        }
        this.trace?.end(span, {
          finishReason: result.finishReason,
          contentChars: result.content.length,
          toolCalls: result.toolCalls.map((t) => t.function.name),
          usage: null,
          mock: true,
          verifiedReal: false,
          respModel: result.model,
          routeKind: "browser-mock",
        });
        return result;
      }
      const headers = {
        "Content-Type": "application/json",
        ...(this.apiKey && !this.keyless ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      };
      if (hostOf(this.baseUrl) === "api.anthropic.com") {
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      }
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        if (this.keyless) throw new Error(keylessProblem(resp.status, txt, resp.headers.get("Retry-After"), hostOf(this.baseUrl)));
        // A publisher-funded router's plain-text refusal (its free allowance is used
        // up, say) is written for the visitor, so show it as it is. The trace keeps the
        // status, and an empty body falls back to the usual message.
        if (this.publisherFunded && txt.trim() && (resp.headers.get("Content-Type") || "").startsWith("text/plain")) {
          this.trace?.update(span, { httpStatus: resp.status });
          throw new Error(txt.slice(0, 300));
        }
        // The visitor gets a short message that says what to do. The trace keeps the
        // provider's reply, without the visitor's key if the provider repeats it.
        const httpError = ProviderHttpError.fromReply(resp.status, txt, this.baseUrl, this.apiKey);
        this.trace?.update(span, {
          httpStatus: resp.status,
          responseText: httpError.body,
        });
        throw httpError;
      }

      const routeKind = resp.headers.get("X-Nsdeploy-LLM-Route") || "";
      const result = await this._readSse(resp, onContentDelta, span, signal);
      const respMock = isMockResponse(this.mock, routeKind, result.model);
      this.trace?.end(span, {
        finishReason: result.finishReason,
        contentChars: result.content.length,
        toolCalls: result.toolCalls.map((t) => t.function.name),
        usage: result.usage,
        mock: respMock,
        verifiedReal: !respMock && !!result.model,
        respModel: result.model,
        routeKind,
      });
      return result;
    } catch (err) {
      const friendlyError = this.keyless && err?.name !== "AbortError" && ProviderError.isNetworkFailure(err)
        ? new ProviderError(`The free assistant could not be reached (${hostOf(this.baseUrl)}). Check your connection and try again, or add your own AI key in AI model settings.`, err)
        : ProviderError.friendly(err, this.baseUrl);
      // Trace a stopped call by why its signal stopped it, whatever error the client gave:
      // steering stops it with an AbortError, the message's deadline with a TimeoutError.
      if (signal?.aborted && signal.reason?.name === "AbortError") {
        this.trace?.end(span, { status: "steered", interrupted: true });
      } else {
        this.trace?.fail(span, signal?.aborted ? signal.reason : friendlyError);
      }
      throw friendlyError;
    }
  }

  async _readSse(resp, onContentDelta, span, signal) {
    const reader = resp.body.getReader();
    const cancel = () => reader.cancel(signal?.reason).catch(() => {});
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) {
      await cancel();
      signal.throwIfAborted();
    }
    const dec = new TextDecoder();
    let buf = "";
    let content = "";
    const toolCalls = []; // one slot per call: its index when free, otherwise the next one
    // byIndex: each index (null for none) -> the slot its latest piece went to.
    // byId: each call id -> its slot.
    const slots = { byIndex: new Map(), byId: new Map() };
    let finishReason = null;
    let usage = null;
    let model = null;

    const handleChunk = (json) => {
      if (json.model) model = json.model;
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || {};
      if (delta.content) {
        content += delta.content;
        if (!signal?.aborted) {
          onContentDelta?.(delta.content);
          this.trace?.update(span, { streamChunk: delta.content });
        }
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = LlmClient.toolCallSlot(toolCalls, tc, slots);
          if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id, type: "function", function: { name: "", arguments: "" } };
          if (tc.id) toolCalls[idx].id = tc.id;
          if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
          // Gemini 3 puts a thought signature here. It rejects the next request unless
          // the signature comes back on the same call, so keep the field as received.
          if (tc.extra_content) toolCalls[idx].extra_content = tc.extra_content;
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line || !line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            handleChunk(JSON.parse(payload));
          } catch {
            /* ignore malformed keep-alive lines */
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
    }

    // A call with no arguments can arrive as ""; send it back as valid JSON.
    for (const t of toolCalls) if (t && !t.function.arguments.trim()) t.function.arguments = "{}";

    return { content, toolCalls: toolCalls.filter(Boolean), finishReason, usage, model };
  }

  /**
   * Return the slot in toolCalls that one streamed tool-call piece belongs to.
   *
   * A piece with the id of a call already started continues that call, even when pieces
   * of two calls interleave. Otherwise the piece goes to the current call at its index.
   * Most routers number each call and send its id on the first piece. Some routers
   * (LiteLLM, MLflow, older Ollama) number every call 0, so a new id starts a new call.
   * Gemini sends no index (or index null), sometimes with an empty id, so with no index a
   * second function name starts a new call too. A new call takes the slot its index names
   * when that slot is free, so calls keep the router's order even if they start out of order.
   *
   * :param toolCalls: The calls put together so far, one per slot.
   * :param piece: One entry of a chunk's delta.tool_calls.
   * :param slots: This stream's lookups, updated here. byIndex maps each index (null for
   *     pieces with no index) to the slot its latest piece went to, and byId maps each call
   *     id to its slot, so no lookup scans toolCalls.
   * :return: The slot number.
   */
  static toolCallSlot(toolCalls, piece, slots) {
    const index = Number.isInteger(piece.index) ? piece.index : null;
    let slot = piece.id ? slots.byId.get(piece.id) : undefined;
    if (slot === undefined) {
      slot = slots.byIndex.get(index);
      const call = slot === undefined ? undefined : toolCalls[slot];
      // A new id starts a new call. With no index, so does a second name: numbered pieces
      // may split a name, but a call with no index sends its name once.
      const secondName = index === null && piece.function?.name && call?.function?.name;
      if (!call || (piece.id && call.id) || secondName) {
        // A reused index, or no index, puts the new call at the end.
        slot = index !== null && !toolCalls[index] ? index : toolCalls.length;
      }
    }
    slots.byIndex.set(index, slot);
    // The caller gives the call this id, so later pieces with it find the call here.
    if (piece.id) slots.byId.set(piece.id, slot);
    return slot;
  }
}
