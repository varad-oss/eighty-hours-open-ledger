// The local world for the wallet's browser tests: the wallet page (served as the skill serves it, at
// 127.0.0.1:8080 and opened as localhost:8080, the origin the issuers allow), the two pantries, the clinic, Juniper's
// public files and Juniper's state worker (simulated records) at 127.0.0.1:8086. The state worker is not a site
// folder, so a small Node server stands in front of the same handler the Worker runs.
import http from "node:http";

import { generateKeyPair } from "@ohl/ledger/crypto";
import { createJuniperHandler } from "../../workers/juniper/src/handler.js";
import { InMemoryStorage } from "../../workers/juniper/src/storage.js";
import { startRecipe, startSite } from "../../scripts/dev-world.mjs";
import { WORLD } from "../../scripts/world-config.mjs";

export const NOW = new Date("2026-12-03T12:00:00Z");
export const CASE_REF = "JNP-2026-0041873";
export const STATE_PORT = 8086;

/**
 * Serve the Juniper state worker's handler over HTTP.
 *
 * @param {{ now?: () => Date, seeded?: Record<string, { income_monthly: number, exemption_on_file: string | null }>, onRequest?: (request: import("../../scripts/dev-world.mjs").SeenRequest) => void }} [options] - The clock, the seeded records and an observer of what the state is sent.
 * @returns {Promise<{ origin: string, close: () => Promise<void> }>} The running server.
 */
export async function startState({ now = () => NOW, seeded, onRequest } = {}) {
  const origin = `http://127.0.0.1:${STATE_PORT}`;
  const { publicJwk, privateJwk } = await generateKeyPair();
  const handler = createJuniperHandler({
    storage: new InMemoryStorage(),
    now,
    config: { origin, allowedOrigins: [WORLD.wallet.origin], privateJwk, publicJwk, seeded: seeded ?? { [CASE_REF]: { income_monthly: 0, exemption_on_file: null } } },
  });
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && !["content-length", "transfer-encoding", "connection", "host"].includes(name)) {
          headers.set(name, value);
        }
      }
      const body = Buffer.concat(chunks);
      onRequest?.({ method: request.method ?? "", path: request.url ?? "", headers: { ...request.headers }, body: body.toString() });
      const reply = await handler(new Request(`${origin}${request.url}`, { method: request.method, headers, body: body.length ? new Uint8Array(body) : undefined }));
      const out = {};
      reply.headers.forEach((value, name) => {
        out[name] = value;
      });
      response.writeHead(reply.status, out);
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
  });
  server.listen(STATE_PORT, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return {
    origin,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * @param {{ now?: () => Date, withHub?: boolean, onPeer?: (site: string, request: import("../../scripts/dev-world.mjs").SeenRequest) => void }} [options] - The clock the issuers and state use, whether to start the counterfeit hub too, and an observer of what each site other than the wallet is sent.
 * @returns {Promise<{ codes: Record<string, string>, close: () => Promise<void> }>} All the servers, and every roster id's code in this
 *   world (the demo codes are the published ones; the others are made at each start).
 */
export async function startWalletWorld({ now = () => NOW, withHub = false, onPeer } = {}) {
  const running = [];
  try {
    for (const name of ["tri-river", "riverbend", "juniper", ...(withHub ? ["helping-hands"] : [])]) {
      running.push(await startRecipe(name, { now, ...(onPeer ? { onRequest: (request) => onPeer(name, request) } : {}) }));
    }
    running.push(await startSite({ dir: new URL("../../sites/hours-wallet/", import.meta.url).pathname, port: WORLD.wallet.port, host: "127.0.0.1", now }));
    running.push(await startState({ now, ...(onPeer ? { onRequest: (request) => onPeer("juniper-state", request) } : {}) }));
  } catch (error) {
    for (const server of running.reverse()) {
      await server.close().catch(() => undefined);
    }
    throw error;
  }
  return {
    codes: Object.assign({}, ...running.flatMap((server) => (server.codes ?? []).map((issuer) => issuer.codes))),
    async close() {
      for (const server of running.reverse()) {
        await server.close();
      }
    },
  };
}

// `node e2e/support/wallet-world.mjs` keeps the world running for a manual look at http://localhost:8080
if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const world = await startWalletWorld({ withHub: true });
  console.log("wallet http://localhost:8080  (state :8086, juniper :8081, tri-river :8082, riverbend :8083, hub :8085)");
  process.on("SIGINT", () => world.close().then(() => process.exit(0)));
}
