// THROWAWAY (day-one spike). Node adapter that serves worker.js on one port (the "Worker", origin A) and the caller
// page + the real skill runtime mcp.js on another port (origin B). Logs every request's CORS-relevant headers.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { handle } from "./worker.js";

const here = new URL("./", import.meta.url);
const runtimeDir = new URL("../../../.claude/skills/agentify-website/runtime/", here);

export async function start() {
  const log = [];
  let callerOrigin = "";
  const workerSrv = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const request = new Request(`http://127.0.0.1:${workerSrv.address().port}${req.url}`, {
      method: req.method, headers: req.headers, body: ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    const response = await handle(request, { allowedOrigins: [callerOrigin] });
    log.push({
      method: req.method, path: req.url,
      requestHeaders: Object.fromEntries(["origin", "content-type", "accept", "mcp-protocol-version", "mcp-session-id",
        "access-control-request-method", "access-control-request-headers"].filter((k) => req.headers[k]).map((k) => [k, req.headers[k]])),
      status: response.status,
      responseHeaders: Object.fromEntries([...response.headers].filter(([k]) => k.startsWith("access-control") || ["vary", "mcp-session-id", "content-type"].includes(k))),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const callerSrv = createServer(async (req, res) => {
    const p = new URL(req.url, "http://x").pathname;
    try {
      if (p === "/" || p === "/caller.html") { res.setHeader("content-type", "text/html"); res.end(await readFile(new URL("caller.html", here))); return; }
      if (p.startsWith("/runtime/")) { res.setHeader("content-type", "text/javascript"); res.end(await readFile(new URL(p.slice(9), runtimeDir))); return; }
    } catch {}
    res.statusCode = 404; res.end("nope");
  });
  await new Promise((r) => workerSrv.listen(0, "127.0.0.1", r));
  await new Promise((r) => callerSrv.listen(0, "127.0.0.1", r));
  const workerPort = workerSrv.address().port, callerPort = callerSrv.address().port;
  // The page is opened as http://localhost:PORT_B (different host AND port from 127.0.0.1:PORT_A => cross-origin).
  callerOrigin = `http://localhost:${callerPort}`;
  return { workerUrl: `http://127.0.0.1:${workerPort}/mcp`, callerOrigin, log, stop: () => { workerSrv.close(); callerSrv.close(); } };
}
