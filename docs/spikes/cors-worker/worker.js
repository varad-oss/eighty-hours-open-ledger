// THROWAWAY (day-one spike, Task 2). A trivial MCP "tools/call" endpoint written against the Web-standard
// Request/Response API, so the same module body can be pasted into a Cloudflare Worker (`export default { fetch }`).
// Locally it is served by server.mjs. NOT deployed: no Cloudflare account is set up (see results doc).
// `variant` query values deliberately break one CORS header so the runner can prove which headers are required.

const SESSION = "Mcp-Session-Id";

function corsHeaders(request, allowedOrigins, variant) {
  const origin = request.headers.get("Origin");
  const h = new Headers();
  // Public read-only / unauthenticated endpoints may use "*" (no credentials involved). Two flavours are exercised.
  if (variant === "wildcard-explicit" || variant === "wildcard-star") {
    h.set("Access-Control-Allow-Origin", "*");
    h.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    h.set("Access-Control-Allow-Headers", variant === "wildcard-star" ? "*" : "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id");
    h.set("Access-Control-Expose-Headers", variant === "wildcard-star" ? "*" : SESSION);
    h.set("Access-Control-Max-Age", "600");
    return h;
  }
  if (!origin || !allowedOrigins.includes(origin)) return h; // no ACAO => browser blocks the response
  h.set("Access-Control-Allow-Origin", origin);               // exact origin, never "*" (Mcp-Session-Id is not a CORS-safelisted header)
  h.set("Vary", "Origin");
  h.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  h.set("Access-Control-Allow-Headers",
    variant === "no-allow-session"
      ? "Content-Type, Accept, MCP-Protocol-Version"
      : "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id");
  if (variant !== "no-expose") h.set("Access-Control-Expose-Headers", SESSION);
  h.set("Access-Control-Max-Age", "600");
  return h;
}

export function handle(request, { allowedOrigins }) {
  const url = new URL(request.url);
  const variant = url.searchParams.get("variant") || "ok";
  const cors = corsHeaders(request, allowedOrigins, variant);

  if (request.method === "OPTIONS") {
    if (!cors.has("Access-Control-Allow-Origin")) return new Response("origin not allowed", { status: 403 });
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: cors });

  return request.json().then(async (rpc) => {
    const json = (body, extra = {}) => new Response(JSON.stringify(body), {
      headers: new Headers([...cors, ["Content-Type", "application/json"], ...Object.entries(extra)]),
    });
    if (rpc.method === "initialize") {
      return json({ jsonrpc: "2.0", id: rpc.id, result: {
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "spike-issuer", version: "0.0.0" } } },
        { [SESSION]: crypto.randomUUID() });
    }
    if (!request.headers.get(SESSION)) return json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32000, message: "missing Mcp-Session-Id" } });
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202, headers: cors });
    if (rpc.method === "tools/list") {
      return json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{
        name: "fetch_attestation", description: "Spike tool.",
        inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } }] } });
    }
    if (rpc.method === "tools/call") {
      if (rpc.params?.name === "hang") await new Promise(() => {}); // never answers: proves the client has no timeout
      return json({ jsonrpc: "2.0", id: rpc.id, result: {
        content: [{ type: "text", text: JSON.stringify({ ok: true, echoedArguments: rpc.params?.arguments, session: request.headers.get(SESSION) }) }] } });
    }
    return json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "method not found" } });
  });
}

// Cloudflare Worker shape (unused locally): export default { fetch: (req, env) => handle(req, { allowedOrigins: [env.CALLER_ORIGIN] }) };
