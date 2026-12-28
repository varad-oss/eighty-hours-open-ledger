// The issuer's public MCP endpoint, `POST <basePath>/.well-known/mcp` (stateless JSON-RPC over HTTP, one JSON
// reply per request). It has one read tool, `statement_readiness({period})`: whether the month's roster is
// posted, whether the next month's is, the earliest day a statement can be requested, and who to call. That is what only the
// organization knows and another site's assistant cannot. It never says anything about a volunteer: not an id,
// a name, a code, an hour or a count, and it writes nothing.
//
// Browser-safe and Workers-safe: only web-standard APIs are used.

const PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 4096;
const PERIOD = "^\\d{4}-(0[1-9]|1[0-2])$";

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const PARSE_ERROR = -32700;

export const READINESS_TOOL = Object.freeze({
  name: "statement_readiness",
  description:
    "Read only. Says whether this organization has posted its volunteer roster for a month (only then can signed hour statements be requested) and for the month after it, the earliest day for that, and the coordinator to call. It knows nothing about any one volunteer.",
  inputSchema: {
    type: "object",
    properties: { period: { type: "string", pattern: PERIOD, description: "The month as YYYY-MM, such as 2026-10." } },
    required: ["period"],
    additionalProperties: false,
  },
});

/** @param {unknown} value @returns {value is Record<string, any>} True for a non-null, non-array object. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {{ roster: Record<string, { hours_by_period?: Record<string, number> }>, pointOfContact: { name: string, phone: string } }} issuer - The issuer's configuration.
 * @param {string} period - `YYYY-MM`.
 * @returns {Record<string, unknown>} The tool's answer.
 */
function readiness(issuer, period) {
  const isPosted = (/** @type {string} */ month) => Object.values(issuer.roster).some((member) => member.hours_by_period !== undefined && Object.hasOwn(member.hours_by_period, month));
  const posted = isPosted(period);
  const [year, month] = period.split("-").map(Number);
  const from = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  const next = from.slice(0, 7);
  return {
    period,
    roster_closed: posted,
    statements_from: from,
    // The requirement comes back every month, so the member is told about the next one while there is time to call.
    next_month: { period: next, roster_closed: isPosted(next) },
    coordinator: { name: issuer.pointOfContact.name, phone: issuer.pointOfContact.phone },
    how_to_get_code: "Ask the coordinator for your volunteer ID and code, then request the statement in Hours Wallet.",
    note: `${posted ? `${period} is posted: statements for it can be requested now.` : `${period} is not posted: statements for it cannot be requested until the coordinator posts it, and not before ${from}.`} The next month, ${next}, is ${isPosted(next) ? "posted too" : "not posted yet"}.`,
  };
}

/**
 * @param {Request} req - The request.
 * @returns {Promise<string | null>} The body, or null when it is over the cap (counted as read, not as declared).
 */
async function bodyText(req) {
  const reader = req.body?.getReader();
  if (!reader) {
    return "";
  }
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Answer one MCP POST.
 *
 * @param {Request} req - The request.
 * @param {Parameters<typeof readiness>[0]} issuer - The issuer's configuration.
 * @returns {Promise<{ status: number, body?: unknown }>} The status and JSON body (none for a notification). The caller adds the headers.
 */
export async function answerMcp(req, issuer) {
  const fail = (/** @type {number | string | null} */ id, /** @type {number} */ code, /** @type {string} */ message, status = 200) => ({ status, body: { jsonrpc: "2.0", id, error: { code, message } } });
  const text = await bodyText(req);
  if (text === null) {
    return { status: 413, body: { error: "payload_too_large" } };
  }
  /** @type {unknown} */
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return fail(null, PARSE_ERROR, "parse error", 400);
  }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return fail(null, INVALID_REQUEST, "invalid request: one JSON-RPC 2.0 message", 400);
  }
  const { method, params, id } = message;
  if (!Object.hasOwn(message, "id")) {
    return method.startsWith("notifications/") ? { status: 202 } : fail(null, INVALID_REQUEST, "invalid request: a request needs an id", 400);
  }
  if (typeof id !== "string" && typeof id !== "number") {
    return fail(null, INVALID_REQUEST, "invalid request: id must be a string or a number", 400);
  }
  const ok = (/** @type {unknown} */ result) => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
  if (method === "initialize") {
    return ok({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "statement-readiness", title: "Statement readiness (fictional organization)", version: "0.0.0" } });
  }
  if (method === "ping") {
    return ok({});
  }
  if (method === "tools/list") {
    return ok({ tools: [READINESS_TOOL] });
  }
  if (method !== "tools/call") {
    return fail(id, METHOD_NOT_FOUND, "method not found");
  }
  const args = params?.arguments;
  if (params?.name !== READINESS_TOOL.name || !isRecord(args) || Object.keys(args).join() !== "period" || typeof args.period !== "string" || !new RegExp(PERIOD).test(args.period)) {
    return fail(id, INVALID_PARAMS, "invalid params: call statement_readiness with only period, as YYYY-MM");
  }
  return ok({ content: [{ type: "text", text: JSON.stringify(readiness(issuer, args.period)) }] });
}
