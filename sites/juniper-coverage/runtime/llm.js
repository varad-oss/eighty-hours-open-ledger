// llm.js — the LlmClient intrinsic: an OpenAI-compatible chat-completions client.
// Changed by agentic-web. See README.md in this folder for what changed.
// Changed by Open Ledger (patches/wallet/0004, 0009): a keyless client, which never sends a key.

import { assertModelForRouter, normalizeModelName } from "./model.js";
import { ProviderError } from "./provider-error.js";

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
  constructor({ baseUrl, apiKey, trace, mock, keyless, freeRouter }) {
    this.freeRouter = freeRouter || "";
    this.baseUrl = (baseUrl || "").replace(/\/$/, "");
    this.keyless = keyless === true && !mock;
    this.apiKey = this.keyless ? "" : (apiKey || "");
    this.trace = trace;
    this.mock = !!mock;
  }

  // messages: [{role, content, tool_calls?, tool_call_id?, name?}]
  // tools: [{type:'function', function:{name, description, parameters}}]
  // onContentDelta: (text) => void  — streamed natural-language tokens
  async chat({ model, messages, tools, origin, parentSpan, onContentDelta, signal }) {
    model = normalizeModelName(model);
    // A real (non-mock) router with no API key: refuse rather than forward the
    // placeholder "demo" to a live provider (which returns a confusing 401). This
    // happens e.g. when a shared/reloaded URL keeps the proxy router but no saved
    // BYOK profile/key is available in this browser.
    if (!this.mock && !this.keyless && (!this.apiKey || this.apiKey === "demo")) {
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
      keySource: this.keyless ? "none (free assistant)" : this.apiKey ? "local BYOK (not shown)" : "none",
      toolNames: (tools || []).map((t) => t.function.name),
    });

    const body = {
      model,
      messages,
      stream: true,
    };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = "auto";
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
        throw new Error(`LLM HTTP ${resp.status}: ${txt.slice(0, 300)}`);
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
      if (err?.name === "AbortError" && signal?.aborted) {
        this.trace?.end(span, { status: "steered", interrupted: true });
      } else {
        this.trace?.fail(span, friendlyError);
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
    const toolCalls = []; // assembled by index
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
          const idx = LlmClient.toolCallSlot(toolCalls, tc);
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

    return { content, toolCalls: toolCalls.filter(Boolean), finishReason, usage, model };
  }

  /**
   * Return the slot in toolCalls that one streamed tool-call piece belongs to.
   *
   * Most routers number each call with index. Gemini sends each call whole and with no
   * index, so a piece with a new id starts a new call.
   *
   * :param toolCalls: The calls put together so far, one per slot.
   * :param piece: One entry of a chunk's delta.tool_calls.
   * :return: The slot number.
   */
  static toolCallSlot(toolCalls, piece) {
    if (Number.isInteger(piece.index)) return piece.index;
    const last = toolCalls.length - 1;
    // A piece with no id, or the same id, continues the call before it.
    if (last >= 0 && (!piece.id || piece.id === toolCalls[last]?.id)) return last;
    return toolCalls.length;
  }
}
