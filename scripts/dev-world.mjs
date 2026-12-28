// The local demo world: serve a site folder and run its issuers in the same process.
//
// `startSite` serves a folder with the agentify-website skill's own `serve_site.mjs` (started
// as a child process, so the CORS rules are exactly the skill's) and puts a small front in
// front of it. The front answers each mounted issuer's routes with the real issuer handler from
// `workers/issuer` over in-memory storage, and passes everything else to the static server.
// This is how several issuers share one origin, as they will when hosted: `/northgate/issue`
// and `/riverside/issue` are different issuers with different keys, rosters and logs.
//
// CLI:  node scripts/dev-world.mjs <site>      (see RECIPES for the sites that exist so far)
//
// Local use only: the issuers keep their state in memory, debug routes are on, and keys come
// from the git-ignored `.dev-keys/` folder.

import { spawn } from "node:child_process";
import http from "node:http";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { randomBytes } from "node:crypto";

import { createIssuerHandler, routeInfo } from "@ohl/issuer-worker/src/handler.js";
import { normalizeClientIp } from "@ohl/issuer-worker/src/index.js";
import { InMemoryStorage } from "@ohl/issuer-worker/src/storage.js";

import { describeStartup, devIssuer } from "./dev-issuer.mjs";
import { DEMO_CODES, WORLD } from "./world-config.mjs";

/** @typedef {import("@ohl/issuer-worker/src/handler.js").IssuerConfig} IssuerConfig */
/** @typedef {IssuerConfig | ((origin: string) => IssuerConfig | Promise<IssuerConfig>)} IssuerSource */

/** @typedef {{ method: string, path: string, headers: Record<string, string | string[] | undefined>, body: string }} SeenRequest */

/** Repository root, resolved from this file's location. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The skill's static server, started as a child process. */
const SERVE_SITE = path.join(REPO_ROOT, ".claude", "skills", "agentify-website", "scripts", "serve_site.mjs");

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_STATIC_TIMEOUT_MS = 10_000;

/** Folders that are never part of a published site. Compared in lower case, at any depth. */
const HIDDEN_SEGMENTS = new Set(["tests", "test", "node_modules", "issuer", "issuers"]);
/** File names that are never published. */
const HIDDEN_FILES = /^(readme(\..*)?|changelog(\..*)?|package(-lock)?\.json|pnpm-lock\.yaml|tsconfig.*\.json|.*\.hocon|.*\.config\.json|_headers|_redirects)$/i;
/** The only file types a static site here serves. A path with no extension is a folder. */
const SERVED_EXTENSIONS = new Set(["html", "css", "js", "mjs", "json", "txt", "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "woff2", "map"]);

/**
 * Whether a request path may be served from the site folder. A site folder also holds files that
 * hosting must not publish (tests, notes, package files, issuer configs with rosters, dotfiles,
 * node_modules), so the dev server answers 404 for those, as a real deploy that leaves them out
 * would. Only listed file types are served, and `.well-known` is the one dot-folder allowed.
 *
 * @param {string} rawPath - The URL path as sent (it is decoded and normalized here).
 * @returns {boolean} True when the path may be passed to the static server.
 */
export function isServedPath(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return false;
  }
  const segments = decoded.split("/").filter((segment) => segment !== "");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === ".." || lower === "." || (lower.startsWith(".") && lower !== ".well-known") || HIDDEN_SEGMENTS.has(lower)) {
      return false;
    }
  }
  if (decoded.endsWith("/") || segments.length === 0) {
    return true;
  }
  const last = segments[segments.length - 1];
  if (HIDDEN_FILES.test(last)) {
    return false;
  }
  const dot = last.lastIndexOf(".");
  // No extension: a folder (the static server redirects it to its trailing slash, or answers 404).
  return dot === -1 || SERVED_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

/** Static children that are still running, so one exit handler can stop them all. */
const liveChildren = new Set();
process.on("exit", () => {
  for (const child of liveChildren) {
    child.kill("SIGTERM");
  }
});
const CHILD_START_TIMEOUT_MS = 10_000;

/**
 * The client id the issuer rate-limits on, taken from the connection (never from a header).
 *
 * @param {{ socket?: { remoteAddress?: string } }} request - The incoming Node request.
 * @returns {string} The normalized address, or "unknown".
 */
export function clientIdOf(request) {
  return normalizeClientIp(request.socket?.remoteAddress);
}

/**
 * Start the skill's static server on a free loopback port.
 *
 * @param {string} dir - The folder to serve.
 * @returns {Promise<{ port: number, pid: number, stop: () => Promise<void> }>} Where it listens and how to stop it. Rejects when it does not start.
 */
async function startStaticChild(dir) {
  await stat(dir);
  const child = spawn(process.execPath, [SERVE_SITE, dir, "--host", "127.0.0.1", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  liveChildren.add(child);
  let output = "";
  const exited = new Promise((resolve) =>
    child.once("close", () => {
      liveChildren.delete(child);
      resolve(undefined);
    }),
  );
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`static server did not start in time: ${output.trim()}`)), CHILD_START_TIMEOUT_MS);
    const onData = (/** @type {Buffer} */ chunk) => {
      output += chunk.toString();
      const match = /Open http:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
      output += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", () => {
      clearTimeout(timer);
      reject(new Error(`static server stopped: ${output.trim()}`));
    });
  });
  return {
    port,
    pid: /** @type {number} */ (child.pid),
    async stop() {
      child.kill("SIGTERM");
      await exited;
    },
  };
}

/**
 * Read a request body, giving up when it is larger than the cap.
 *
 * @param {http.IncomingMessage} request - The request.
 * @returns {Promise<Buffer | null>} The body, or null when it is too large.
 */
async function readBody(request) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Whether a path belongs to an issuer: its POST route, its proof and debug routes and everything
 * under `/.well-known/` (the static server's own discovery files live at the site root).
 *
 * @param {string} pathname - The URL path.
 * @param {string} basePath - The issuer's base path.
 * @returns {boolean} True when the issuer handler should answer.
 */
function isIssuerPath(pathname, basePath) {
  const { path: inner } = routeInfo(pathname, basePath);
  return inner !== null && (inner === "/issue" || inner === "/proof" || inner.startsWith("/debug/") || inner.startsWith("/.well-known/"));
}

/**
 * Answer a request with an issuer handler.
 *
 * @param {(request: Request, ctx?: { clientId?: string }) => Promise<Response>} handler - The issuer handler.
 * @param {http.IncomingMessage} request - The incoming request.
 * @param {http.ServerResponse} response - The response to write.
 * @returns {Promise<void>} Resolves when the response is written.
 */
async function answerWithIssuer(handler, request, response) {
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
  if (body === null) {
    response.writeHead(413, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "payload_too_large" }));
    return;
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined && !["content-length", "transfer-encoding", "connection", "host"].includes(name)) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  const url = `http://${request.headers.host ?? "localhost"}${request.url}`;
  const reply = await handler(new Request(url, { method: request.method, headers, body: body && body.length ? new Uint8Array(body) : undefined }), { clientId: clientIdOf(request) });
  /** @type {Record<string, string>} */
  const out = {};
  reply.headers.forEach((value, name) => {
    out[name] = value;
  });
  response.writeHead(reply.status, out);
  response.end(Buffer.from(await reply.arrayBuffer()));
}

/**
 * Pass a request to the static server and stream its answer back. The static server reads only
 * GET and HEAD, so a request body is capped, and a server that does not answer in time is cut off.
 *
 * @param {number} port - The static server's port.
 * @param {http.IncomingMessage} request - The incoming request.
 * @param {http.ServerResponse} response - The response to write.
 * @param {number} timeoutMs - How long the static server may stay silent.
 * @param {boolean} publicCors - Whether to add `Access-Control-Allow-Origin: *` to the answer (for an origin that publishes only public files).
 */
function passToStatic(port, request, response, timeoutMs, publicCors) {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) {
    response.writeHead(413, { "Content-Type": "text/plain", Connection: "close" });
    response.end("request too large");
    return;
  }
  /** @param {number} status @param {string} text */
  const fail = (status, text) => {
    if (!response.headersSent) {
      response.writeHead(status, { "Content-Type": "text/plain" });
    }
    response.end(text);
  };
  const upstream = http.request({ host: "127.0.0.1", port, method: request.method, path: request.url, headers: request.headers, timeout: timeoutMs }, (reply) => {
    response.writeHead(/** @type {number} */ (reply.statusCode), publicCors ? { ...reply.headers, "access-control-allow-origin": "*" } : reply.headers);
    reply.pipe(response);
  });
  upstream.on("timeout", () => {
    upstream.destroy();
    fail(504, "static server timed out");
  });
  upstream.on("error", () => fail(502, "static server unavailable"));
  let received = 0;
  request.on("data", (/** @type {Buffer} */ chunk) => {
    received += chunk.length;
    if (received > MAX_BODY_BYTES) {
      upstream.destroy();
      fail(413, "request too large");
      request.destroy();
    }
  });
  request.pipe(upstream);
}

/**
 * Issuers share one origin, so a voucher must say which issuer it binds: an issuer's vouchers
 * that name no `issuer_network`, or another one, would let a sibling's signature or EIN claim count
 * for it. This is the rule the verifier applies; the dev world refuses to start against vouchers
 * that break it.
 *
 * @param {IssuerConfig} issuer - A mounted issuer's configuration.
 * @returns {void} Throws TypeError naming the voucher.
 */
function requireNetworkOnVouchers(issuer) {
  for (const [index, entry] of (issuer.vouchers ?? []).entries()) {
    const named = /** @type {any} */ (entry)?.voucher?.issuer_network;
    if (named !== issuer.network) {
      throw new TypeError(`startSite: voucher ${index} of ${issuer.basePath} must name issuer_network "${issuer.network}" (found ${JSON.stringify(named)}): issuers on one origin are told apart by it`);
    }
  }
}

/**
 * A site that is running.
 *
 * @typedef {object} RunningSite
 * @property {string} origin - The origin it is served on, such as "http://127.0.0.1:8082".
 * @property {string} host - The host it listens on.
 * @property {number} port - The port it listens on.
 * @property {number} staticPid - The process id of the skill's static server child.
 * @property {Array<{ basePath: string, storage: InMemoryStorage }>} issuers - The mounted issuers and their storage.
 * @property {() => Promise<void>} close - Stop the server and the static child.
 */

/**
 * Serve a site folder and mount issuers under their base paths.
 *
 * @param {object} options - What to serve.
 * @param {string} options.dir - The site folder.
 * @param {number} [options.port] - The port to listen on (default 0, any free port).
 * @param {string} [options.host] - The host to listen on (default "127.0.0.1").
 * @param {IssuerSource[]} [options.issuers] - Full issuer configs (what `createIssuerHandler` takes, secrets included), or functions that make one from the site's origin once it is known. Each needs its own `basePath`.
 * @param {() => Date} [options.now] - The issuers' clock (default the real time).
 * @param {number} [options.staticTimeoutMs] - How long the static server may stay silent before the request gets a 504 (default 10 s).
 * @param {boolean} [options.publicCors] - Answer every served file with `Access-Control-Allow-Origin: *` (default false). For a voucher-only origin whose every file is public; the skill's server otherwise sends CORS on the agent files only.
 * @param {(request: SeenRequest) => void} [options.onRequest] - Told of every request that reaches the site, for tests that show what a site was sent. The record's body fills in as it arrives.
 * @returns {Promise<RunningSite>} The running site. Rejects, with nothing left running, when the folder, a config or a base path is bad.
 */
export async function startSite({ dir, port = 0, host = "127.0.0.1", issuers = [], now = () => new Date(), staticTimeoutMs = DEFAULT_STATIC_TIMEOUT_MS, publicCors = false, onRequest }) {
  const child = await startStaticChild(dir);
  /** @type {Array<{ basePath: string, storage: InMemoryStorage, handler: (request: Request, ctx?: { clientId?: string }) => Promise<Response> }>} */
  const mounted = [];
  let ready = false;
  const server = http.createServer((request, response) => {
    const serve = async () => {
      if (!ready) {
        response.writeHead(503).end();
        return;
      }
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (onRequest) {
        const seen = { method: request.method ?? "", path: request.url ?? "", headers: { ...request.headers }, body: "" };
        request.on("data", (chunk) => {
          seen.body += chunk;
        });
        onRequest(seen);
      }
      const issuer = mounted.find((entry) => isIssuerPath(pathname, entry.basePath));
      if (issuer) {
        await answerWithIssuer(issuer.handler, request, response);
      } else if (!isServedPath(pathname)) {
        response.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        response.end("Not found");
      } else {
        passToStatic(child.port, request, response, staticTimeoutMs, publicCors);
      }
    };
    serve().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: "internal" }));
    });
  });
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await child.stop();
  };
  try {
    server.listen(port, host);
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const actualPort = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    const origin = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
    for (const source of issuers) {
      const issuer = typeof source === "function" ? await source(origin) : source;
      if (typeof issuer.basePath !== "string" || issuer.basePath === "") {
        throw new TypeError("startSite: every mounted issuer needs a basePath, such as \"/northgate\"");
      }
      if (mounted.some((entry) => entry.basePath === issuer.basePath)) {
        throw new TypeError(`startSite: two issuers have the same basePath ${issuer.basePath}`);
      }
      requireNetworkOnVouchers(issuer);
      const storage = new InMemoryStorage();
      mounted.push({ basePath: issuer.basePath, storage, handler: createIssuerHandler({ storage, issuer, now }) });
    }
    ready = true;
    return {
      origin,
      host,
      port: actualPort,
      staticPid: child.pid,
      issuers: mounted.map(({ basePath, storage }) => ({ basePath, storage })),
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/**
 * Where committed issuer configs live: `workers/issuer/instances/<site>/<issuer>.config.json`.
 * They are kept outside `sites/` on purpose: a site folder is served as it is, and a roster with
 * hours must never be published with it.
 */
export const ISSUER_INSTANCES = path.join(REPO_ROOT, "workers", "issuer", "instances");

/**
 * The sites the CLI can start. Later sites add their recipe here: the site folder, the folder of
 * its committed issuer configs, and the name of the development key that signs for each.
 *
 * A site with no issuers (the voucher-only origin) has no `issuerDir` and sets `publicCors`.
 *
 * `seedLog` fills each issuer's log at start-up with an attestation for every roster member who has no
 * fixed demo code (the counterfeit's other "volunteers"), through the real issuer route, so its signed
 * totals are already high when the demo member asks. `allowSelfOrigin` lets the site's own page call its
 * issuer (the counterfeit's page issues the pasteable bundle).
 *
 * @type {Record<string, { dir: string, issuerDir?: string, issuers: Array<{ file: string, keysName: string }>, publicCors?: boolean, seedLog?: boolean, allowSelfOrigin?: boolean }>}
 */
export const RECIPES = {
  "tri-river": {
    dir: path.join(REPO_ROOT, "sites", "tri-river-food"),
    issuerDir: path.join(ISSUER_INSTANCES, "tri-river-food"),
    issuers: [
      { file: "northgate.config.json", keysName: "northgate" },
      { file: "riverside.config.json", keysName: "riverside" },
    ],
  },
  riverbend: {
    dir: path.join(REPO_ROOT, "sites", "riverbend-health"),
    issuerDir: path.join(ISSUER_INSTANCES, "riverbend-health"),
    issuers: [{ file: "riverbend.config.json", keysName: "riverbend" }],
  },
  "pca-vouchers": {
    dir: path.join(REPO_ROOT, "sites", "pca-vouchers"),
    issuers: [],
    publicCors: true,
  },
  // The counterfeit: a labelled test fixture inside the fictional world. Its issuer is real code with its own key and
  // log, but no state, registry or association vouches for it, and its log is seeded far above any real capacity.
  "helping-hands": {
    dir: path.join(REPO_ROOT, "sites", "helping-hands-hub"),
    issuerDir: path.join(ISSUER_INSTANCES, "helping-hands-hub"),
    issuers: [{ file: "helping-hands.config.json", keysName: "helping-hands" }],
    seedLog: true,
    allowSelfOrigin: true,
  },
  // The relying party. It has no issuer of its own here (the state registry's worker is not mounted in the
  // dev world); every file it publishes (rules, form, trust anchors, vouchers, verify page) is public.
  juniper: {
    dir: path.join(REPO_ROOT, "sites", "juniper-coverage"),
    issuers: [],
    publicCors: true,
  },
};

/**
 * Start a site from its recipe, with every issuer filled in for local use.
 *
 * @param {string} name - The recipe name, a key of RECIPES and WORLD.
 * @param {{ keysDir?: string, port?: number, now?: () => Date, onRequest?: (request: SeenRequest) => void }} [options] - Overrides for tests: where keys live, the port (default the site's own port from world-config) and the clock (default the real one).
 * @returns {Promise<RunningSite & { codes: Array<{ basePath: string, codes: Record<string, string> }> }>} The running site and each issuer's codes.
 */
export async function startRecipe(name, { keysDir, port, now, onRequest } = {}) {
  if (!Object.hasOwn(RECIPES, name)) {
    throw new Error(`unknown site "${name}"; known sites: ${Object.keys(RECIPES).join(", ")}`);
  }
  const recipe = RECIPES[name];
  const entry = WORLD[/** @type {keyof typeof WORLD} */ (name)];
  /** @type {Array<{ basePath: string, codes: Record<string, string> }>} */
  const codes = [];
  /** @type {Array<{ basePath: string, issuer: IssuerConfig }>} */
  const madeIssuers = [];
  const sources = recipe.issuers.map((spec) => async (/** @type {string} */ origin) => {
    const made = await devIssuer({
      file: path.join(/** @type {string} */ (recipe.issuerDir), spec.file),
      keysName: spec.keysName,
      keysDir,
      origin,
      walletOrigin: WORLD.wallet.origin,
      allowSelfOrigin: recipe.allowSelfOrigin === true,
      fixedCodes: DEMO_CODES,
    });
    codes.push({ basePath: /** @type {string} */ (made.issuer.basePath), codes: made.codes });
    madeIssuers.push({ basePath: /** @type {string} */ (made.issuer.basePath), issuer: made.issuer });
    return made.issuer;
  });
  const site = await startSite({ dir: recipe.dir, port: port ?? entry.port, host: entry.host === "localhost" ? "127.0.0.1" : entry.host, issuers: sources, publicCors: recipe.publicCors, ...(now ? { now } : {}), ...(onRequest ? { onRequest } : {}) });
  if (recipe.seedLog === true) {
    try {
      for (const { basePath, issuer } of madeIssuers) {
        await seedLog(site.origin, basePath, issuer);
      }
    } catch (error) {
      await site.close();
      throw error;
    }
  }
  return { ...site, codes };
}

/**
 * Issue one attestation per month for every roster member who has no fixed demo code, through the issuer's
 * own `/issue` route, so the log and its signed totals hold their hours before anyone else asks. Each uses a
 * fresh random commitment, so nobody can claim these later. Local use only.
 *
 * @param {string} origin - The running site's origin.
 * @param {string} basePath - The issuer's base path.
 * @param {IssuerConfig} issuer - The issuer's full local configuration (it holds the codes).
 * @returns {Promise<void>} Resolves when every attestation is issued. Throws Error when the issuer refuses one.
 */
async function seedLog(origin, basePath, issuer) {
  for (const [rosterId, member] of Object.entries(issuer.roster)) {
    if (Object.hasOwn(DEMO_CODES, rosterId)) {
      continue;
    }
    for (const month of Object.keys(member.hours_by_period ?? {})) {
      const [year, monthNumber] = month.split("-").map(Number);
      const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      const reply = await fetch(`${origin}${basePath}/issue`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: WORLD.wallet.origin },
        body: JSON.stringify({
          roster_id: rosterId,
          code: issuer.codes[rosterId],
          period: { start: `${month}-01`, end: `${month}-${String(last).padStart(2, "0")}` },
          subject_commitment: randomBytes(32).toString("hex"),
        }),
      });
      if (reply.status !== 200) {
        throw new Error(`seeding the log of ${basePath} failed for ${rosterId} ${month}: ${reply.status}`);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  if (!name || process.argv.length !== 3) {
    console.error(`Usage: node scripts/dev-world.mjs <site>\nKnown sites: ${Object.keys(RECIPES).join(", ")}`);
    process.exitCode = 2;
  } else {
    try {
      const site = await startRecipe(name);
      console.log(describeStartup({ origin: site.origin, issuers: site.codes, showCodes: process.env.DEV_SHOW_CODES === "1" }));
      const stop = () => site.close().finally(() => process.exit(0));
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    } catch (error) {
      console.error(`dev-world: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
