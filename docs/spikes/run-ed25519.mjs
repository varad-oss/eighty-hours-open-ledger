// THROWAWAY (day-one spike). Serves ed25519.html on localhost and runs it in chromium, firefox and webkit.
// Also cross-checks the hard-coded vectors with Node's own crypto. Never imported by product code.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createPublicKey, verify as nodeVerify, createHash } from "node:crypto";
import { chromium, firefox, webkit } from "playwright";
import { mth, path, LEAVES } from "./gen-merkle-vectors.mjs";

const here = new URL("./", import.meta.url);
const html = await readFile(new URL("ed25519.html", here), "utf8");

// --- Node cross-check of the vectors hard-coded in the page ---
const embedded = JSON.parse(html.match(/const MERKLE = (\{.*\});\n/)[1]);
let nodeOk = true;
for (let size = 1; size <= 8; size++) {
  const set = LEAVES.slice(0, size);
  if (embedded.roots[size] !== mth(set).toString("hex")) nodeOk = false;
  set.forEach((_, i) => { if (JSON.stringify(embedded.proofs[size][i]) !== JSON.stringify(path(i, set).map((h) => h.toString("hex")))) nodeOk = false; });
}
const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
const rfcPk = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "hex")]), format: "der", type: "spki" });
const rfcSigOk = nodeVerify(null, Buffer.from("72", "hex"), rfcPk, Buffer.from("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00", "hex"));
console.log("node cross-check: merkle vectors match =", nodeOk, "| RFC 8032 test 2 verifies in Node crypto =", rfcSigOk);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/" || url.pathname === "/ed25519.html") { res.setHeader("content-type", "text/html"); res.end(html); return; }
  if (url.pathname === "/noble/index.js") { res.setHeader("content-type", "text/javascript"); res.end(await readFile(new URL("node_modules/@noble/ed25519/index.js", here))); return; }
  res.statusCode = 404; res.end("nope");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const summary = {};
for (const [name, type] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  const browser = await type.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(`http://localhost:${port}/ed25519.html`);
  await page.waitForFunction(() => globalThis.__spikeResult, null, { timeout: 30000 });
  const result = await page.evaluate(() => globalThis.__spikeResult);
  summary[name] = { version: browser.version(), ...result, pageErrors: errors };
  await browser.close();
}
server.close();
console.log(JSON.stringify(summary, null, 1));
const pass = Object.entries(summary).map(([n, r]) => `${n} ${r.version}: webcrypto+merkle=${r.webcryptoPassed} noble=${r.checks.noble_fallback?.ok}`);
console.log("\nSUMMARY\n" + pass.join("\n"));
process.exit(nodeOk && rfcSigOk && Object.values(summary).every((r) => r.webcryptoPassed) ? 0 : 1);
