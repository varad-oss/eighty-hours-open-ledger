// Write examples/counterfeit-statement.json (the page's counterfeit example): a statement from Task 17's labelled
// test fixture, Helping Hands Hub, made by its real issuer code with its own throwaway key. No state, registry or
// association vouches for it. Fictional. Run: node tests/make-example.mjs (from sites/hours-wallet; the port 8085 must be free).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startRecipe } from "../../../scripts/dev-world.mjs";
import { WORLD } from "../../../scripts/world-config.mjs";
import { requestCertificate } from "../../helping-hands-hub/hub.js";

const CASE_REF = "JNP-2026-0041873";
const keysDir = await mkdtemp(path.join(tmpdir(), "ohl-example-keys-"));
const hub = await startRecipe("helping-hands", { keysDir, now: () => new Date("2026-11-03T12:00:00Z") });
try {
  const fetchWithOrigin = (/** @type {string} */ url, /** @type {RequestInit} */ init) => fetch(url, { ...init, headers: { ...(/** @type {Record<string, string>} */ (init.headers)), origin: WORLD.wallet.origin } });
  const result = await requestCertificate({ issuerBase: `${hub.origin}/helping-hands`, rosterId: "maria-alvarez-hh", code: "9917", month: "2026-10", caseRef: CASE_REF, fetchImpl: fetchWithOrigin });
  if (!result.ok) {
    throw new Error(`the hub refused: ${result.reason}`);
  }
  const paste = JSON.parse(result.paste);
  const out = { _note: "FICTIONAL COUNTERFEIT for a demonstration: a made-up website (Helping Hands Hub, a labelled test fixture) with its own throwaway key. No state, registry or association vouches for it. Not a real statement.", ...paste };
  await writeFile(fileURLToPath(new URL("../examples/counterfeit-statement.json", import.meta.url)), `${JSON.stringify(out, null, 2)}\n`);
  console.log("wrote examples/counterfeit-statement.json");
} finally {
  await hub.close();
  await rm(keysDir, { recursive: true, force: true });
}
