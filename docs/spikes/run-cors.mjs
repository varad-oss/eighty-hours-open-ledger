// THROWAWAY (day-one spike). Runs cors-worker/caller.html cross-origin in chromium, firefox and webkit.
// Also checks the not-allowed origin gets no CORS grant (via Node fetch with a spoofed Origin).
import { chromium, firefox, webkit } from "playwright";
import { start } from "./cors-worker/server.mjs";

const out = {};
for (const [name, type] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  const s = await start();
  const browser = await type.launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  await page.goto(`${s.callerOrigin}/caller.html?worker=${encodeURIComponent(s.workerUrl)}`);
  await page.waitForFunction(() => globalThis.__corsResult, null, { timeout: 60000 });
  const result = await page.evaluate(() => globalThis.__corsResult);
  out[name] = { version: browser.version(), result, consoleErrors, serverLog: s.log };
  if (name === "chromium") {
    // Wrong origin: preflight is refused, no ACAO is ever sent.
    const pre = await fetch(s.workerUrl, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,mcp-session-id" } });
    const post = await fetch(s.workerUrl, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
    out.wrongOrigin = { preflightStatus: pre.status, preflightACAO: pre.headers.get("access-control-allow-origin"), postACAO: post.headers.get("access-control-allow-origin") };
  }
  await browser.close();
  s.stop();
}
console.log(JSON.stringify(out, null, 1));
const ok = ["chromium", "firefox", "webkit"].every((n) => out[n].result.happy.ok && out[n].result.happy.sessionIdSeenByClient && !out[n].result.noExposeHeader.sessionIdSeenByClient && !out[n].result.noAllowSessionHeader.ok);
console.log("\nCORS SPIKE", ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
