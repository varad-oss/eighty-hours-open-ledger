// THROWAWAY (day-one spike). Checks AbortSignal.timeout / AbortSignal.any exist and abort a hanging cross-origin fetch in all 3 engines
// (evidence for runtime patch 2, partner fetch timeout). Never imported by product code.
import { chromium, firefox, webkit } from "playwright";
import { start } from "./cors-worker/server.mjs";

const out = {};
for (const [name, type] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  const s = await start();
  const browser = await type.launch();
  const page = await browser.newPage();
  await page.goto(`${s.callerOrigin}/nothing-here`); // 404 page, but on the allowed caller origin
  out[name] = await page.evaluate(async (workerUrl) => {
    const base = { timeoutFn: typeof AbortSignal.timeout, anyFn: typeof AbortSignal.any };
    const post = (body, signal, headers = {}) => fetch(`${workerUrl}?variant=ok`, { method: "POST", signal, headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2025-06-18", ...headers }, body: JSON.stringify(body) });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const sid = init.headers.get("Mcp-Session-Id");
    const t0 = performance.now();
    let hang;
    try { await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hang" } }, AbortSignal.timeout(1500), { "Mcp-Session-Id": sid }); hang = "resolved?!"; }
    catch (e) { hang = `${e.name} after ${Math.round(performance.now() - t0)} ms`; }
    let combined = "n/a";
    if (typeof AbortSignal.any === "function") {
      const user = new AbortController();
      try { const p = post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hang" } }, AbortSignal.any([user.signal, AbortSignal.timeout(5000)]), { "Mcp-Session-Id": sid }); setTimeout(() => user.abort(), 300); await p; }
      catch (e) { combined = `${e.name} (user abort won)`; }
    }
    return { ...base, hang, combined };
  }, s.workerUrl);
  out[name].version = browser.version();
  await browser.close(); s.stop();
}
console.log(JSON.stringify(out, null, 1));
