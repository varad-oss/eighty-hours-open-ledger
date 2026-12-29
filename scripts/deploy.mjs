// Make the hosted copy of the demo, and hand it to wrangler.
//
//   node scripts/deploy.mjs build [--keys-dir <dir>] [--out <dir>]     no network, no Cloudflare account
//   node scripts/deploy.mjs deploy [--only workers|sites] [--out <dir>]  runs wrangler, nothing else
//
// `build` writes dist/<site>/ for each Pages project, dist/_workers/<name>/wrangler.toml for each Worker and
// dist/_config/<site>/wrangler.toml for the projects that bind to issuer Workers. Every hosted address comes from
// deploy/origins.json; the source files keep the local world's addresses and are never changed. It fails if a built
// file still names this computer, a placeholder, a private note or a plain http address (deploy/reviewed-local-mentions.json
// lists the few lines of vendored code that may). See docs/deploy.md.

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generateKeyPair, sha256Bytes } from "@ohl/ledger/crypto";
import { createIssuerHandler } from "@ohl/issuer-worker/src/handler.js";
import { InMemoryStorage } from "@ohl/issuer-worker/src/storage.js";

import { withDemoCommitments } from "./demo-identity.mjs";
import { getDevKeys } from "./dev-keys.mjs";
import { writeTrustAnchors } from "./make-trust-anchors.mjs";
import { HOSTED_SITES, loadOrigins, signingOrigins } from "./origins.mjs";
import { writeSite as writeVoucherSite } from "./sign-vouchers.mjs";
import { STATE_COPY, writeStateCopy } from "./sync-state-copy.mjs";
import { DEMO_CODES, WORLD } from "./world-config.mjs";

/** @typedef {import("./origins.mjs").Origins} Origins */
/** @typedef {(command: string, args: string[], options?: { cwd?: string }) => Promise<{ status: number, output: string }>} Run */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_INFO = "build-info.json";
const COMPATIBILITY_DATE = "2026-11-01";
/** The port the local world serves Juniper's state Worker on (e2e/support/wallet-world.mjs). */
const LOCAL_STATE_PORT = 8086;

/** The issuer Workers: which site each is reached through, its committed config and its signing key's name. */
const ISSUERS = [
  { name: "northgate", site: "tri-river-food", config: "tri-river-food/northgate.config.json" },
  { name: "riverside", site: "tri-river-food", config: "tri-river-food/riverside.config.json" },
  { name: "riverbend", site: "riverbend-health", config: "riverbend-health/riverbend.config.json" },
  { name: "helping-hands", site: "helping-hands-hub", config: "helping-hands-hub/helping-hands.config.json" },
];

/** Placeholders the committed sources use for hosted addresses, by the name that replaces them. */
const PLACEHOLDERS = [
  ...HOSTED_SITES.map((name) => [`https://${name}.pages.dev`, "sites", name]),
  ["https://juniper-state.pages.dev", "workers", "juniper-state"],
  ["https://ohl-wallet-proxy.example.workers.dev", "workers", "wallet-proxy"],
];

const TEXT_FILE = /\.(html|js|mjs|css|json|hocon|txt)$/;
/** Vendored code. It is copied byte for byte and checked against the reviewed list, never rewritten. */
const VENDORED = /^(runtime|ledger|third_party|design\/fonts)\//;
// "localHost" (a variable in the runtime) is not an address, so the letters are matched as addresses are written.
const FORBIDDEN = /127\.0\.0\.1|localhost|LOCALHOST|Localhost|http:\/\/(?!www\.w3\.org\/)|example\.workers\.dev|private_note/g;
const REVIEWED_FILE = "deploy/reviewed-local-mentions.json";

// ------------------------------------------------------------------------------------------------ files

/** @param {string} dir @returns {Promise<string[]>} Every file under dir, as sorted "/" paths. Fails on a link. */
async function listFiles(dir, prefix = "") {
  /** @type {string[]} */
  const out = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.name === "node_modules") {
      continue;
    }
    if (entry.isDirectory()) {
      out.push(...(await listFiles(dir, rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    } else {
      throw new Error(`${path.join(dir, rel)} is not a plain file or folder`);
    }
  }
  return out.sort();
}

/**
 * Whether a file of a site folder is published. Everything else stays in the repository: tests, notes, package files,
 * signing pins, issuer configs, the local world's signed data and test fixtures.
 *
 * @param {string} rel - The path inside the site folder.
 * @returns {boolean} True when it is hosted.
 */
export function isHosted(rel) {
  const parts = rel.split("/");
  const name = parts[parts.length - 1];
  if (parts.slice(0, -1).some((part) => /^(tests?|issuers?|node_modules)$/i.test(part))) {
    return false;
  }
  if (parts.some((part) => part.startsWith(".") && part !== ".well-known")) {
    return false;
  }
  if (/^(readme(\..*)?|package(-lock)?\.json|signer-pin\.json|expected-invalid\.json|.*\.config\.json|_headers|_redirects)$/i.test(name)) {
    return false;
  }
  return !/anchors\.local\.json$|(^|\/)vouchers\/local\//.test(rel);
}

/** @param {string} file @param {string | Uint8Array} body @returns {Promise<void>} Writes the file and its folders. */
async function put(file, body) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
}

/** @param {string} outDir - Empty this folder, but only if this script made it. */
async function clearOutput(outDir) {
  const entries = await readdir(outDir).catch((/** @type {NodeJS.ErrnoException} */ error) => {
    if (error.code === "ENOENT") {
      return /** @type {string[]} */ ([]);
    }
    throw error;
  });
  if (entries.length > 0 && !entries.includes(BUILD_INFO)) {
    throw new Error(`${outDir} is not a build folder (it holds files and no ${BUILD_INFO}). Nothing was removed.`);
  }
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  // Written first, so that a build that fails half way can be run again.
  await put(path.join(outDir, BUILD_INFO), JSON.stringify({ signedWith: "incomplete" }));
}

// ------------------------------------------------------------------------------------------------ addresses

/**
 * @param {Origins} origins - The configured addresses.
 * @returns {(text: string) => string} Replaces the local world's addresses and the committed placeholders, in one pass.
 */
export function rewriter(origins) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const worldSite = { wallet: "hours-wallet", juniper: "juniper-coverage", "tri-river": "tri-river-food", riverbend: "riverbend-health", "pca-vouchers": "pca-vouchers", "helping-hands": "helping-hands-hub" };
  for (const [world, site] of Object.entries(worldSite)) {
    const { port } = WORLD[/** @type {keyof typeof WORLD} */ (world)];
    for (const host of ["127.0.0.1", "localhost"]) {
      map.set(`http://${host}:${port}`, origins.sites[site]);
    }
  }
  map.set(`http://127.0.0.1:${LOCAL_STATE_PORT}`, origins.workers["juniper-state"]);
  for (const [placeholder, group, name] of PLACEHOLDERS) {
    map.set(placeholder, origins[/** @type {"sites" | "workers"} */ (group)][name]);
  }
  const escaped = [...map.keys()].map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Only a whole address: not a longer port or host name that merely starts the same way.
  const pattern = new RegExp(`(${escaped.join("|")})(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, "g");
  return (text) => text.replace(pattern, (found) => /** @type {string} */ (map.get(found)));
}

/** @param {string} html @returns {string} The page with repeated sources in its CSP removed (two local ports, one hosted origin). */
function dedupePolicy(html) {
  return html.replace(/(http-equiv="Content-Security-Policy" content=")([^"]*)(")/, (_all, start, policy, end) => {
    const clean = policy
      .split(";")
      .map((/** @type {string} */ directive) => [...new Set(directive.trim().split(/\s+/))].join(" "))
      .join("; ");
    return `${start}${clean}${end}`;
  });
}

/**
 * The hosted agent manifest: each peer once, no local trust profile, and a note that says what is true when hosted.
 *
 * @param {string} body - The rewritten manifest.
 * @returns {Record<string, any>} The parsed manifest.
 */
function hostedManifest(body) {
  const manifest = JSON.parse(body);
  if (Array.isArray(manifest.allowed_peers)) {
    manifest.allowed_peers = [...new Set(manifest.allowed_peers)];
  }
  if (manifest.trust?.anchors) {
    delete manifest.trust.anchors.local;
  }
  if (typeof manifest.peer_policy?.note === "string") {
    manifest.peer_policy.note = manifest.allowed_peers?.length ? "Only the origins listed in allowed_peers may be contacted." : "This site's network calls no other site.";
  }
  return manifest;
}

// ------------------------------------------------------------------------------------------------ headers

const HSTS = "Strict-Transport-Security: max-age=31536000; includeSubDomains";
const SANDBOX_POLICY = "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'";

/**
 * The AI services a visitor's own key may go to: those the settings panel offers (runtime/ui.js, API_KEY_PROVIDERS),
 * a few more with the same API, and a model running on the visitor's own computer (Ollama's and LM Studio's ports).
 * A page's policy names each one, so a script cannot send anything to an address that is not listed.
 */
export const MODEL_PROVIDERS = Object.freeze([
  "https://api.otari.ai",
  "https://eu.api.otari.ai",
  "https://openrouter.ai",
  "https://api.openai.com",
  "https://api.anthropic.com",
  "https://generativelanguage.googleapis.com",
  "https://api.groq.com",
  "https://api.mistral.ai",
  "https://api.deepseek.com",
  "https://api.together.xyz",
  "https://api.x.ai",
  "https://router.huggingface.co",
  "http://localhost:11434",
  "http://localhost:1234",
]);
const PUBLIC_FILE = /^(agent-manifest\.json|links\.json|agent-mcp\.json|[a-z_]+\.network\.json|[a-z_]+\.hocon)$/;
const PUBLIC_FOLDERS = [".well-known", "rules", "forms", "trust", "vouchers"];

/**
 * The CSP for one page: its own meta policy when it has one, else one made from what the page is.
 *
 * @param {string} rel - The page's path in the site.
 * @param {string} html - The page.
 * @param {Record<string, any> | null} manifest - The site's hosted manifest.
 * @returns {string} The policy.
 */
function policyFor(rel, html, manifest) {
  if (/<script(?![^>]*\ssrc=)[^>]*>/i.test(html)) {
    throw new Error(`${rel} has an inline script, which script-src 'self' would block`);
  }
  if (rel === "bridge/action-bridge.html") {
    // Other sites frame this page to use this one's actions, so no frame-ancestors.
    return "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
  }
  const meta = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1];
  if (meta) {
    return `${meta}; frame-ancestors 'none'`;
  }
  const style = /<style[\s>]|\sstyle="/i.test(html) ? "'self' 'unsafe-inline'" : "'self'";
  const end = "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  if (!/<script[^>]*\ssrc="(\.\/)?site\.js"/.test(html)) {
    return `default-src 'none'; script-src 'self'; style-src ${style}; font-src 'self'; img-src 'self' data:; connect-src 'self'; ${end}`;
  }
  // A page with the assistant: it talks to this site's model server, the member's own provider and its named peers.
  const peers = manifest?.allowed_peers ?? [];
  const routers = [manifest?.llm_router?.base_url, manifest?.llm_router?.byok_router].filter(Boolean).map((url) => new URL(url).origin);
  const connect = [...new Set(["'self'", ...routers, ...MODEL_PROVIDERS, ...peers])].join(" ");
  const frames = [...new Set(["'self'", ...peers])].join(" ");
  // The runtime adds its own <style> element and runs its sandbox worker.
  return `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src ${connect}; worker-src 'self' blob:; frame-src ${frames}; ${end}`;
}

/**
 * The `_headers` file of one built site.
 *
 * @param {string} dir - The built site.
 * @returns {Promise<string>} The file.
 */
async function headersFor(dir) {
  const files = await listFiles(dir);
  const manifest = files.includes("agent-manifest.json") ? JSON.parse(await readFile(path.join(dir, "agent-manifest.json"), "utf8")) : null;
  const rules = [["/*", HSTS, "X-Content-Type-Options: nosniff", "Referrer-Policy: no-referrer"]];
  for (const rel of files.filter((f) => f.endsWith(".html"))) {
    const policy = `Content-Security-Policy: ${policyFor(rel, await readFile(path.join(dir, rel), "utf8"), manifest)}`;
    // Cloudflare Pages redirects x.html to /x and dir/index.html to /dir/.
    const clean = rel.endsWith("index.html") ? rel.slice(0, -"index.html".length) : rel.slice(0, -".html".length);
    rules.push([`/${rel}`, policy], [`/${clean}`, policy]);
  }
  if (files.includes("runtime/sandbox-worker.js")) {
    rules.push(["/runtime/sandbox-worker.js", `Content-Security-Policy: ${SANDBOX_POLICY}`]);
  }
  for (const rel of files.filter((f) => PUBLIC_FILE.test(f))) {
    rules.push([`/${rel}`, "Access-Control-Allow-Origin: *"]);
  }
  for (const folder of PUBLIC_FOLDERS.filter((folder) => files.some((f) => f.startsWith(`${folder}/`)))) {
    const fresh = folder === "vouchers" || folder === "trust" ? ["Cache-Control: no-store"] : [];
    rules.push([`/${folder}/*`, "Access-Control-Allow-Origin: *", ...fresh]);
  }
  return `# Written by scripts/deploy.mjs from deploy/origins.json. Do not edit.\n${rules.map(([pattern, ...headers]) => `${pattern}\n${headers.map((h) => `  ${h}`).join("\n")}`).join("\n")}\n`;
}

// ------------------------------------------------------------------------------------------------ one site

/**
 * @param {string} name - The site.
 * @param {string} repoRoot - Where the sources are.
 * @param {string} outDir - The build folder.
 * @param {(text: string) => string} rewrite - The address rewriter.
 * @returns {Promise<void>} Copies the hosted files, with the configured addresses.
 */
async function copySite(name, repoRoot, outDir, rewrite) {
  const source = path.join(repoRoot, "sites", name);
  for (const rel of (await listFiles(source)).filter(isHosted)) {
    if (name === "hours-wallet" && rel.startsWith(`${STATE_COPY}/`)) {
      continue; // Made from the hosted state site, at the end of the build.
    }
    const bytes = await readFile(path.join(source, rel));
    // Signed data is never edited: its addresses are the ones it was signed for.
    const signed = /(^|\/)(trust|vouchers)\/|^\.well-known\/attest-keys\.json$/.test(rel);
    if (VENDORED.test(rel) || signed || !TEXT_FILE.test(rel)) {
      await put(path.join(outDir, name, rel), bytes);
      continue;
    }
    let body = rewrite(bytes.toString("utf8"));
    if (rel === "agent-manifest.json") {
      body = `${JSON.stringify(hostedManifest(body), null, 2)}\n`;
    } else if (rel.endsWith(".html")) {
      body = dedupePolicy(body);
    } else if (rel.endsWith(".hocon")) {
      body = body.replace("Replace the local origins with the https ones before hosting, and rebuild.", "These are the hosted origins.");
    } else if (name === "tri-river-food" && rel === "pantries.js") {
      body = body.replace('baseUrl = "http://localhost/"', `baseUrl = ${JSON.stringify(`${new URL(rewrite(WORLD["tri-river"].origin)).origin}/`)}`);
    }
    await put(path.join(outDir, name, rel), body);
  }
}

/**
 * The wallet's hosted config.js: the source's exports with the hosted addresses, and no local profile.
 *
 * @param {Origins} origins - The configured addresses.
 * @param {string} repoRoot - Where the sources are.
 * @returns {Promise<string>} The module.
 */
async function walletConfig(origins, repoRoot) {
  const source = await import(pathToFileURL(path.join(repoRoot, "sites", "hours-wallet", "config.js")).href);
  const known = ["DEMO_IDENTITY", "HOSTED", "LOCAL", "MAX_PASTE_CHARS", "MAX_STATEMENTS", "buildConfig", "profileFor"];
  const unknown = Object.keys(source).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new Error(`sites/hours-wallet/config.js exports ${unknown.join(", ")}, which the build does not know how to host`);
  }
  const hosted = {
    profile: "hosted",
    juniperOrigin: origins.sites["juniper-coverage"],
    stateEndpoint: `${origins.workers["juniper-state"]}/mcp`,
    drillOrigin: origins.sites["helping-hands-hub"],
  };
  return `// Written by scripts/deploy.mjs from deploy/origins.json. Do not edit.
export const HOSTED = Object.freeze(${JSON.stringify(hosted, null, 2)});

// Public and fictional: the demo's shared identity for the sample notice (see the source file).
export const DEMO_IDENTITY = Object.freeze(${JSON.stringify(source.DEMO_IDENTITY, null, 2)});

export const MAX_PASTE_CHARS = ${source.MAX_PASTE_CHARS};
export const MAX_STATEMENTS = ${source.MAX_STATEMENTS};

/** @returns {"hosted"} A hosted copy has one profile. */
export function profileFor() {
  return "hosted";
}

export function buildConfig({ allowedPeers }) {
  return { ...HOSTED, demo: DEMO_IDENTITY, allowedPeers: [...allowedPeers] };
}
`;
}

/** @param {string} siteDir - Point this site's form at a copy Cloudflare Pages will not redirect: the wallet refuses redirects. */
async function unredirectedForm(siteDir) {
  const file = path.join(siteDir, "agent-manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  if (!manifest.form?.path?.endsWith(".html")) {
    return;
  }
  const copy = `${manifest.form.path}.txt`;
  const local = path.join(siteDir, manifest.form.path);
  const bytes = await readFile(local).catch(() => null);
  if (bytes !== null) {
    if (`sha256-${Buffer.from(await sha256Bytes(bytes)).toString("base64")}` !== manifest.form.integrity) {
      throw new Error(`${path.join(siteDir, manifest.form.path)} does not match the integrity in the manifest`);
    }
    await put(path.join(siteDir, copy), bytes);
  }
  manifest.form.path = copy;
  await put(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

// ------------------------------------------------------------------------------------------------ signed data

/**
 * Put signed data for the configured origins into the built sites.
 *
 * With hosting keys, sign it now in a scratch folder and copy the hosted profile over. Without, keep the committed
 * files, which were signed with development keys, and refuse if they name other addresses.
 *
 * @param {{ outDir: string, repoRoot: string, origins: Origins, keysDir?: string }} options - What to sign, and with which keys.
 * @returns {Promise<void>} Resolves when the built signed data names the configured origins.
 */
async function signedData({ outDir, repoRoot, origins, keysDir }) {
  if (keysDir !== undefined) {
    const scratch = await mkdtemp(path.join(tmpdir(), "ohl-sign-"));
    try {
      const dirs = { pcaDir: path.join(scratch, "pca-vouchers"), juniperDir: path.join(scratch, "juniper-coverage"), triRiverDir: path.join(scratch, "tri-river-food") };
      const instancesDir = path.join(repoRoot, "workers", "issuer", "instances");
      const hostedOrigins = signingOrigins(origins);
      await writeVoucherSite({ siteDir: dirs.pcaDir, instancesDir, keysDir, hostedOrigins });
      await writeTrustAnchors({ ...dirs, instancesDir, keysDir, hostedOrigins });
      // The wallet checks the list it fetches from Juniper against a hash built into it: the hash of this list.
      const pin = await readFile(path.join(dirs.juniperDir, "ledger", "anchors-pin.js"));
      for (const site of ["hours-wallet", "helping-hands-hub"]) {
        await put(path.join(outDir, site, "ledger", "anchors-pin.js"), pin);
      }
      for (const [site, dir] of [["pca-vouchers", dirs.pcaDir], ["juniper-coverage", dirs.juniperDir], ["tri-river-food", dirs.triRiverDir]]) {
        // Nothing signed with the development keys stays behind.
        for (const old of ["trust", "vouchers", ".well-known/attest-keys.json"]) {
          await rm(path.join(outDir, site, old), { recursive: true, force: true });
        }
        for (const rel of (await listFiles(dir)).filter(isHosted)) {
          await put(path.join(outDir, site, rel), await readFile(path.join(dir, rel)));
        }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  const allowed = new Set([origins.sites["tri-river-food"], origins.sites["riverbend-health"]]);
  for (const site of HOSTED_SITES) {
    for (const rel of await listFiles(path.join(outDir, site))) {
      if (!/(^|\/)(trust|vouchers)\/.*\.json$/.test(rel) || VENDORED.test(rel)) {
        continue;
      }
      const file = path.join(outDir, site, rel);
      const data = JSON.parse(await readFile(file, "utf8"));
      if (data.profiles) {
        delete data.profiles.local;
        await put(file, `${JSON.stringify(data, null, 2)}\n`);
      }
      const named = [
        ...(data.juniper_origin ? [[data.juniper_origin, new Set([origins.sites["juniper-coverage"]])]] : []),
        ...[...(data.issuers ?? []), ...(data.umbrellas ?? [])].map((/** @type {any} */ entry) => [entry.origin, allowed]),
        ...(data.profiles?.hosted ?? []).map((/** @type {any} */ entry) => [entry.issuer_origin, allowed]),
        ...(data.voucher?.issuer_origin ? [[data.voucher.issuer_origin, allowed]] : []),
        ...(data.issuer_origin ? [[data.issuer_origin, allowed]] : []),
      ];
      for (const [found, expected] of named) {
        if (!(/** @type {Set<string>} */ (expected)).has(/** @type {string} */ (found))) {
          throw new Error(
            `${site}/${rel} is signed for ${found}, which deploy/origins.json does not name. ` +
              "The committed signatures are for the placeholder addresses: run the build with --keys-dir <dir> to sign for yours (docs/deploy.md).",
          );
        }
      }
    }
  }
}

/**
 * @param {string} name - The key's name.
 * @param {string} [keysDir] - The hosting keys folder.
 * @returns {Promise<{ publicJwk: any, privateJwk: any }>} The hosting key of that name, or a throwaway one.
 */
async function keysFor(name, keysDir) {
  return keysDir === undefined ? generateKeyPair() : getDevKeys(name, { dir: keysDir });
}

/**
 * An issuer's committed config as it is hosted: no private notes, debug off, the hosted addresses, and the demo's
 * commitment registered for every volunteer whose code is public.
 *
 * @param {(typeof ISSUERS)[number]} issuer - Which issuer.
 * @param {{ repoRoot: string, origins: Origins, keysDir?: string }} options - Where the configs are, the addresses and the keys.
 * @returns {Promise<Record<string, any>>} The public configuration.
 */
async function issuerConfig(issuer, { repoRoot, origins, keysDir }) {
  const committed = JSON.parse(await readFile(path.join(repoRoot, "workers", "issuer", "instances", issuer.config), "utf8"), (key, value) => (key === "private_note" ? undefined : value));
  for (const secret of ["codes", "privateJwk"]) {
    if (Object.hasOwn(committed, secret)) {
      throw new Error(`${issuer.config} must not contain ${secret}`);
    }
  }
  const origin = origins.sites[issuer.site];
  const wallet = origins.sites["hours-wallet"];
  return withDemoCommitments(
    {
      ...committed,
      origin,
      // The hub's own page asks its own issuer for a certificate.
      allowedOrigins: issuer.site === "helping-hands-hub" ? [wallet, origin] : [wallet],
      debug: false,
      ...(keysDir === undefined ? {} : { publicJwk: (await getDevKeys(issuer.name, { dir: keysDir })).publicJwk }),
    },
    Object.keys(DEMO_CODES),
  );
}

/**
 * The wallet page's counterfeit example, made for the hosted hub by the real issuer code, in this process.
 *
 * @param {{ repoRoot: string, origins: Origins, keysDir?: string }} options - Where the hub is and its key.
 * @returns {Promise<string>} The example file.
 */
async function counterfeit({ repoRoot, origins, keysDir }) {
  const issuer = ISSUERS.find((i) => i.name === "helping-hands");
  const config = await issuerConfig(/** @type {any} */ (issuer), { repoRoot, origins, keysDir });
  const keys = await keysFor("helping-hands", keysDir);
  const codes = Object.fromEntries(Object.keys(config.roster).map((id) => [id, DEMO_CODES[/** @type {keyof typeof DEMO_CODES} */ (id)] ?? "1111"]));
  const handler = createIssuerHandler({ storage: new InMemoryStorage(), issuer: /** @type {any} */ ({ ...config, ...keys, codes }), now: () => new Date("2026-11-03T12:00:00Z") });
  const base = `${config.origin}${config.basePath}`;
  let caller = 0;
  const fetchImpl = async (/** @type {any} */ url, /** @type {any} */ init) => {
    caller += 1;
    return handler(new Request(url, { ...init, headers: { ...init.headers, origin: origins.sites["hours-wallet"] } }), { clientId: `build-${caller}` });
  };
  const { requestCertificate } = await import(pathToFileURL(path.join(repoRoot, "sites", "helping-hands-hub", "hub.js")).href);
  const ask = async (/** @type {string} */ rosterId, /** @type {string} */ month) => {
    const reply = await requestCertificate({ issuerBase: base, rosterId, code: codes[rosterId], month, caseRef: "JNP-2026-0041873", fetchImpl });
    if (!reply.ok) {
      throw new Error(`the counterfeit example was refused for ${rosterId} ${month}: ${reply.reason}`);
    }
    return JSON.parse(reply.paste);
  };
  // As in the local world: everyone else's hours go in first, so the signed totals stand far above capacity.
  for (const [rosterId, member] of Object.entries(config.roster)) {
    for (const month of Object.hasOwn(DEMO_CODES, rosterId) ? [] : Object.keys(/** @type {any} */ (member).hours_by_period ?? {})) {
      await ask(rosterId, month);
    }
  }
  const paste = await ask("maria-alvarez-hh", "2026-10");
  const note = "FICTIONAL COUNTERFEIT for a demonstration: a made-up website (Helping Hands Hub, a labelled test fixture) with its own throwaway key. No state, registry or association vouches for it. Not a real statement.";
  return `${JSON.stringify({ _note: note, ...paste }, null, 2)}\n`;
}

// ------------------------------------------------------------------------------------------------ workers

const toml = (/** @type {string} */ value) => JSON.stringify(value);

/**
 * @param {{ name: string, main: string, binding: string, className: string, vars: Record<string, string>, extra?: string[] }} worker - The Worker.
 * @returns {string} A wrangler.toml for one Worker with one Durable Object.
 */
function workerToml({ name, main, binding, className, vars, extra = [] }) {
  return [
    "# Written by scripts/deploy.mjs. Do not edit. Secrets are set with `wrangler secret put`, never here.",
    `name = ${toml(name)}`,
    `main = ${toml(main)}`,
    `compatibility_date = ${toml(COMPATIBILITY_DATE)}`,
    ...extra,
    "",
    "[[durable_objects.bindings]]",
    `name = ${toml(binding)}`,
    `class_name = ${toml(className)}`,
    "",
    "[[migrations]]",
    'tag = "v1"',
    `new_sqlite_classes = [${toml(className)}]`,
    "",
    "[vars]",
    ...Object.entries(vars).map(([key, value]) => `${key} = ${toml(value)}`),
    "",
  ].join("\n");
}

/**
 * @param {string} repoRoot - Where the sources are.
 * @returns {Promise<{ monthly: number, shared: number, daily: number }>} The proxy's limits from deploy/limits.json: the
 *   monthly token cap (at most half the stated budget), everybody's neurons a day and one connection's (at most that).
 */
async function proxyLimits(repoRoot) {
  const limits = JSON.parse(await readFile(path.join(repoRoot, "deploy", "limits.json"), "utf8"));
  const budget = limits.monthly_budget_tokens;
  const cap = limits.monthly_cap_tokens;
  if (!Number.isSafeInteger(budget) || !Number.isSafeInteger(cap) || budget <= 0 || cap <= 0 || cap * 2 > budget) {
    throw new Error("deploy/limits.json: monthly_budget_tokens and monthly_cap_tokens must be positive whole numbers, and the cap at most half the budget");
  }
  const shared = limits.daily_cap_neurons;
  if (!Number.isSafeInteger(shared) || shared <= 0) {
    throw new Error("deploy/limits.json: daily_cap_neurons must be a positive whole number");
  }
  const daily = limits.ip_daily_cap_neurons;
  if (!Number.isSafeInteger(daily) || daily <= 0 || daily > shared) {
    throw new Error("deploy/limits.json: ip_daily_cap_neurons must be a positive whole number, at most daily_cap_neurons");
  }
  return { monthly: cap, shared, daily };
}

/**
 * Write every Worker's config, and each bound Pages project's router and config.
 *
 * @param {{ outDir: string, repoRoot: string, origins: Origins, keysDir?: string }} options - The build.
 * @returns {Promise<void>} Resolves when they are written.
 */
async function workers({ outDir, repoRoot, origins, keysDir }) {
  const wallet = origins.sites["hours-wallet"];
  const logName = JSON.parse(await readFile(path.join(repoRoot, "deploy", "limits.json"), "utf8")).issuer_log_name;
  if (typeof logName !== "string" || !/^log-\d+$/.test(logName)) {
    throw new Error('deploy/limits.json: issuer_log_name must look like "log-2"');
  }
  const main = (/** @type {string} */ folder, /** @type {string} */ worker) =>
    path.relative(path.join(outDir, "_workers", folder), path.join(repoRoot, "workers", worker, "src", "index.js")).split(path.sep).join("/");

  for (const issuer of ISSUERS) {
    const folder = `issuer-${issuer.name}`;
    const config = await issuerConfig(issuer, { repoRoot, origins, keysDir });
    await put(
      path.join(outDir, "_workers", folder, "wrangler.toml"),
      // Reached only through the Pages project's service binding, so it has no address of its own.
      workerToml({ name: `ohl-issuer-${issuer.name}`, main: main(folder, "issuer"), binding: "ISSUER_LOG", className: "IssuerLog", vars: { ISSUER_CONFIG: JSON.stringify(config), ISSUER_LOG_NAME: logName }, extra: ["workers_dev = false", "preview_urls = false"] }),
    );
  }

  const seed = JSON.parse(await readFile(path.join(repoRoot, "deploy", "juniper-seed.json"), "utf8")).records;
  const receipts = keysDir === undefined ? null : await getDevKeys("juniper-state-receipts", { dir: keysDir });
  const juniper = { origin: origins.workers["juniper-state"], allowedOrigins: [wallet], ...(receipts ? { publicJwk: receipts.publicJwk } : {}), seeded: seed };
  await put(
    path.join(outDir, "_workers", "juniper-state", "wrangler.toml"),
    workerToml({ name: "ohl-juniper", main: main("juniper-state", "juniper"), binding: "JUNIPER_STATE", className: "JuniperState", vars: { JUNIPER_CONFIG: JSON.stringify(juniper) } }),
  );

  const limits = await proxyLimits(repoRoot);
  // The model proxy lets in exactly the sites whose built manifest offers the free assistant.
  const assistants = [];
  for (const site of HOSTED_SITES) {
    const manifest = await readFile(path.join(outDir, site, "agent-manifest.json"), "utf8").then(JSON.parse, () => null);
    if (manifest?.llm_router?.keyless === true) {
      assistants.push(origins.sites[site]);
    }
  }
  await put(
    path.join(outDir, "_workers", "wallet-proxy", "wrangler.toml"),
    workerToml({
      name: "ohl-wallet-proxy",
      main: main("wallet-proxy", "wallet-proxy"),
      binding: "PROXY_STATE",
      className: "ProxyState",
      // Cloudflare's own models, through a binding: the free assistant needs no API key.
      extra: ["", "[ai]", 'binding = "AI"'],
      vars: { WORKERS_AI_MODEL: "@cf/google/gemma-4-26b-a4b-it", ALLOWED_ORIGINS: assistants.join(","), ALLOWED_MODELS: "alibaba/qwen3.8-flash", RATE_PER_MIN: "20", MAX_TOKENS_CLAMP: "2048", MONTHLY_CAP_TOKENS: String(limits.monthly), DAILY_CAP_NEURONS: String(limits.shared), IP_DAILY_CAP_NEURONS: String(limits.daily) },
    }),
  );

  for (const site of new Set(ISSUERS.map((i) => i.site))) {
    const bound = [];
    for (const issuer of ISSUERS.filter((i) => i.site === site)) {
      const { basePath } = await issuerConfig(issuer, { repoRoot, origins });
      bound.push({ basePath, binding: issuer.name.toUpperCase().replaceAll("-", "_"), service: `ohl-issuer-${issuer.name}` });
    }
    const include = bound.flatMap(({ basePath }) => [`${basePath}/issue`, `${basePath}/proof`, `${basePath}/.well-known/*`]);
    await put(path.join(outDir, site, "_routes.json"), `${JSON.stringify({ version: 1, include, exclude: [] }, null, 2)}\n`);
    await put(
      path.join(outDir, site, "_worker.js"),
      `// Written by scripts/deploy.mjs. Hands each issuer's public routes to its Worker. Everything else is a static file.
const ISSUERS = ${JSON.stringify(bound.map(({ basePath, binding }) => [basePath, binding]))};

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    for (const [base, binding] of ISSUERS) {
      if (pathname === \`\${base}/issue\` || pathname === \`\${base}/proof\` || pathname.startsWith(\`\${base}/.well-known/\`)) {
        return env[binding].fetch(request);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
`,
    );
    await put(
      path.join(outDir, "_config", site, "wrangler.toml"),
      [
        "# Written by scripts/deploy.mjs. Do not edit.",
        `name = ${toml(projectName(origins, site))}`,
        `compatibility_date = ${toml(COMPATIBILITY_DATE)}`,
        `pages_build_output_dir = ${toml(`../../${site}`)}`,
        ...bound.flatMap(({ binding, service }) => ["", "[[services]]", `binding = ${toml(binding)}`, `service = ${toml(service)}`]),
        "",
      ].join("\n"),
    );
  }
}

/** @param {Origins} origins @param {string} site @returns {string} The Pages project of a site: the first label of its pages.dev origin, else the folder name. */
function projectName(origins, site) {
  const host = new URL(origins.sites[site]).hostname;
  return host.endsWith(".pages.dev") ? host.slice(0, -".pages.dev".length) : site;
}

// ------------------------------------------------------------------------------------------------ the check

/**
 * @param {string} outDir - The build folder.
 * @param {string} repoRoot - Where the reviewed list is.
 * @returns {Promise<string[]>} Every forbidden mention that is not a reviewed line of vendored code, as "file: context".
 */
export async function forbidden(outDir, repoRoot = REPO_ROOT) {
  const reviewed = JSON.parse(await readFile(path.join(repoRoot, REVIEWED_FILE), "utf8"));
  /** @type {string[]} */
  const found = [];
  for (const file of await listFiles(outDir)) {
    const inSite = file.slice(file.indexOf("/") + 1);
    const allowed = new Set(VENDORED.test(inSite) && !file.startsWith("_") ? reviewed[inSite] : []);
    for (const written of (await readFile(path.join(outDir, file), "utf8")).split("\n")) {
      // A policy may name a model running on the visitor's own computer: exactly MODEL_PROVIDERS' addresses, nowhere else.
      const line = written.replace(/connect-src [^;]*/g, (sources) => sources.split(" ").filter((source) => !MODEL_PROVIDERS.includes(source)).join(" "));
      for (const match of line.matchAll(FORBIDDEN)) {
        const context = line.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
        if (!allowed.has(context)) {
          found.push(`${file}: ${context}`);
        }
      }
    }
  }
  return found;
}

// ------------------------------------------------------------------------------------------------ build

/**
 * @param {{ outDir?: string, originsFile?: string, keysDir?: string, repoRoot?: string }} [options] - Where to write, the
 *   origins file, the hosting keys (made if missing) and where the sources are.
 * @returns {Promise<{ outDir: string, signedWith: "hosting-keys" | "committed" }>} What was built. Throws Error, and leaves
 *   the folder marked incomplete, when a source cannot be hosted.
 */
export async function build({ outDir = path.join(REPO_ROOT, "dist"), originsFile, keysDir, repoRoot = REPO_ROOT } = {}) {
  const origins = await loadOrigins(originsFile ?? path.join(repoRoot, "deploy", "origins.json"));
  await clearOutput(outDir);
  const rewrite = rewriter(origins);
  for (const site of HOSTED_SITES) {
    await copySite(site, repoRoot, outDir, rewrite);
  }
  await put(path.join(outDir, "hours-wallet", "config.js"), await walletConfig(origins, repoRoot));
  for (const site of HOSTED_SITES) {
    if ((await stat(path.join(outDir, site, "agent-manifest.json")).catch(() => null)) !== null) {
      await unredirectedForm(path.join(outDir, site));
    }
  }
  await signedData({ outDir, repoRoot, origins, keysDir });
  await writeStateCopy(path.join(outDir, "juniper-coverage"), path.join(outDir, "hours-wallet"));
  await put(path.join(outDir, "hours-wallet", "examples", "counterfeit-statement.json"), await counterfeit({ repoRoot, origins, keysDir }));
  await workers({ outDir, repoRoot, origins, keysDir });
  for (const site of HOSTED_SITES) {
    await put(path.join(outDir, site, "_headers"), await headersFor(path.join(outDir, site)));
  }
  const bad = await forbidden(outDir, repoRoot);
  if (bad.length > 0) {
    throw new Error(`the build names this computer, a placeholder, a private note or plain http:\n  ${bad.slice(0, 40).join("\n  ")}${bad.length > 40 ? `\n  and ${bad.length - 40} more` : ""}`);
  }
  const signedWith = keysDir === undefined ? "committed" : "hosting-keys";
  await put(path.join(outDir, BUILD_INFO), `${JSON.stringify({ signedWith, origins }, null, 2)}\n`);
  return { outDir, signedWith };
}

// ------------------------------------------------------------------------------------------------ deploy

/** @type {Run} */
const spawnRun = (command, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: ["inherit", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        process.stdout.write(chunk);
      });
    }
    child.on("error", (error) => resolve({ status: 127, output: error.message }));
    child.on("close", (status) => resolve({ status: status ?? 1, output }));
  });

/**
 * Hand a finished build to wrangler: the Workers, then the Pages projects. Nothing is built or signed here.
 *
 * @param {{ outDir?: string, run?: Run, only?: "workers" | "sites" }} [options] - The build folder, the command runner and which half.
 * @returns {Promise<void>} Resolves when wrangler has done it all. Throws Error at the first failure.
 */
export async function deploy({ outDir = path.join(REPO_ROOT, "dist"), run = spawnRun, only } = {}) {
  const info = await readFile(path.join(outDir, BUILD_INFO), "utf8").then(JSON.parse, () => null);
  if (info === null || info.signedWith === "incomplete") {
    throw new Error(`no finished build in ${outDir}: build first (node scripts/deploy.mjs build --keys-dir <dir>)`);
  }
  if (info.signedWith !== "hosting-keys") {
    throw new Error("this build is signed with the development keys and has no Worker public keys: build first with --keys-dir <dir> (docs/deploy.md)");
  }
  const wrangler = (/** @type {string[]} */ args, /** @type {{ cwd?: string }} */ options) => run("npx", ["--no-install", "wrangler", ...args], options);
  if ((await wrangler(["--version"], {})).status !== 0) {
    throw new Error("wrangler is not installed: run `pnpm add -Dw wrangler`, then `npx wrangler login` (docs/deploy.md)");
  }
  const who = await wrangler(["whoami"], {});
  if (who.status !== 0 || /not authenticated|not logged in/i.test(who.output)) {
    throw new Error("not logged in to Cloudflare: run `npx wrangler login`, then run this again (docs/deploy.md)");
  }
  const must = async (/** @type {string[]} */ args, /** @type {{ cwd?: string }} */ options = {}) => {
    const result = await wrangler(args, options);
    if (result.status !== 0) {
      throw new Error(`wrangler ${args.join(" ")} failed:\n${result.output}`);
    }
  };
  if (only !== "sites") {
    for (const folder of (await readdir(path.join(outDir, "_workers"))).sort()) {
      await must(["deploy", "--config", path.join(outDir, "_workers", folder, "wrangler.toml")]);
    }
  }
  if (only !== "workers") {
    for (const site of HOSTED_SITES) {
      const config = path.join(outDir, "_config", site);
      const project = projectName(info.origins, site);
      if ((await stat(config).catch(() => null)) !== null) {
        // The folder's wrangler.toml names the output folder and the issuer bindings.
        await must(["pages", "deploy", "--project-name", project, "--branch", "main"], { cwd: config });
      } else {
        await must(["pages", "deploy", path.join(outDir, site), "--project-name", project, "--branch", "main"]);
      }
    }
  }
}

// ------------------------------------------------------------------------------------------------ command line

/** @param {string[]} argv - The command line, without node and the script. */
async function main(argv) {
  const [step, ...rest] = argv;
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    if (!["--out", "--keys-dir", "--only"].includes(flag) || rest[i + 1] === undefined) {
      throw new Error(`unknown or incomplete option ${flag}`);
    }
    flags[flag] = rest[i + 1];
  }
  const outDir = flags["--out"] ? path.resolve(flags["--out"]) : undefined;
  if (step === "build") {
    const result = await build({ ...(outDir ? { outDir } : {}), ...(flags["--keys-dir"] ? { keysDir: path.resolve(flags["--keys-dir"]) } : {}) });
    console.log(`built ${path.relative(REPO_ROOT, result.outDir) || "."}, signed with ${result.signedWith === "committed" ? "the committed development signatures (not for hosting: use --keys-dir)" : "the hosting keys"}`);
  } else if (step === "deploy") {
    const only = flags["--only"];
    if (only !== undefined && only !== "workers" && only !== "sites") {
      throw new Error("--only takes workers or sites");
    }
    await deploy({ ...(outDir ? { outDir } : {}), ...(only ? { only } : {}) });
  } else {
    throw new Error("usage: node scripts/deploy.mjs build [--keys-dir <dir>] [--out <dir>] | deploy [--only workers|sites] [--out <dir>]");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`deploy: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
