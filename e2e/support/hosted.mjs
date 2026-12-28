// A rehearsal of the hosted site, with no Cloudflare account: `scripts/deploy.mjs build` with throwaway hosting keys,
// then every request of the browser is answered here from dist/ the way Cloudflare Pages would (its `_headers`, its
// clean-URL redirects, its `_worker.js`), and the Workers' handlers run in this process with the configuration the build
// wrote for them. This is NOT workerd and NOT Cloudflare: it checks what the build wrote, not the platform.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createIssuerHandler } from "../../workers/issuer/src/handler.js";
import { InMemoryStorage } from "../../workers/issuer/src/storage.js";
import { createJuniperHandler } from "../../workers/juniper/src/handler.js";
import { InMemoryStorage as StateStorage } from "../../workers/juniper/src/storage.js";
import { build } from "../../scripts/deploy.mjs";
import { HOSTED_SITES } from "../../scripts/origins.mjs";
import { DEMO_CODES } from "../../scripts/world-config.mjs";

/** Addresses that exist only here: every request is answered in this process, so nothing leaves the computer. */
export const SITES = Object.fromEntries(HOSTED_SITES.map((name) => [name, `https://${name}.ohl-rehearsal.test`]));
export const WORKERS = { "wallet-proxy": "https://proxy.ohl-rehearsal.test", "juniper-state": "https://state.ohl-rehearsal.test" };

const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", txt: "text/plain; charset=utf-8", hocon: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png" };

/** @param {string} toml @param {string} name @returns {Record<string, any>} A JSON variable of a generated wrangler.toml. */
function jsonVar(toml, name) {
  const found = new RegExp(`^${name} = (".*")$`, "m").exec(toml);
  if (!found) {
    throw new Error(`no ${name}`);
  }
  return JSON.parse(JSON.parse(found[1]));
}

/** @returns {Array<{ pattern: RegExp, headers: [string, string][] }>} The rules of a `_headers` file. */
function headerRules(text) {
  const rules = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) {
      continue;
    }
    if (!line.startsWith(" ")) {
      rules.push({ pattern: new RegExp(`^${line.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", ".*")}$`), headers: [] });
    } else {
      const colon = line.indexOf(":");
      rules.at(-1).headers.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

const isFile = (/** @type {string} */ file) => stat(file).then((s) => s.isFile(), () => false);

/** Cloudflare Pages' static files: clean URLs, then the file, then `_headers`. */
function assets(dir, rules) {
  return async (/** @type {Request} */ request) => {
    const { pathname, search } = new URL(request.url);
    const to = (/** @type {string} */ where) => new Response(null, { status: 308, headers: { location: `${where}${search}` } });
    if (pathname.endsWith("/index.html")) {
      return to(pathname.slice(0, -"index.html".length));
    }
    if (pathname.endsWith(".html")) {
      return to(pathname.slice(0, -".html".length));
    }
    let rel = decodeURIComponent(pathname).slice(1);
    if (rel === "" || rel.endsWith("/")) {
      rel = `${rel}index.html`;
    } else if (!(await isFile(path.join(dir, rel)))) {
      if (await isFile(path.join(dir, `${rel}.html`))) {
        rel = `${rel}.html`;
      } else if (await isFile(path.join(dir, rel, "index.html"))) {
        return to(`${pathname}/`);
      }
    }
    if (rel.startsWith("_") || rel.includes("..") || !(await isFile(path.join(dir, rel)))) {
      return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
    }
    const headers = new Headers({ "content-type": TYPES[rel.slice(rel.lastIndexOf(".") + 1)] ?? "application/octet-stream" });
    for (const rule of rules.filter((r) => r.pattern.test(pathname))) {
      for (const [name, value] of rule.headers) {
        headers.append(name, value);
      }
    }
    return new Response(await readFile(path.join(dir, rel)), { status: 200, headers });
  };
}

/**
 * Build the hosted copy and make its servers.
 *
 * @param {{ now: () => Date, proxy?: (request: Request, env: Record<string, string>) => Promise<Response> }} options -
 *   The Workers' clock, and what the model proxy answers with.
 * @returns {Promise<{ dist: string, get: (url: string) => Promise<{ status: number, headers: Record<string, string>, text: string }>, serve: (context: import("@playwright/test").BrowserContext) => Promise<{ outside: string[], requests: string[] }>, close: () => Promise<void> }>} The rehearsal.
 */
export async function hostedRehearsal({ now, proxy }) {
  const root = await mkdtemp(path.join(tmpdir(), "ohl-hosted-"));
  const dist = path.join(root, "dist");
  const keysDir = path.join(root, "keys");
  const originsFile = path.join(root, "origins.json");
  await writeFile(originsFile, JSON.stringify({ sites: SITES, workers: WORKERS }));
  await build({ outDir: dist, originsFile, keysDir });
  const read = (/** @type {string[]} */ ...p) => readFile(path.join(dist, ...p), "utf8");
  const key = async (/** @type {string} */ name) => JSON.parse(await readFile(path.join(keysDir, `${name}.json`), "utf8")).privateJwk;

  /** @type {Record<string, (request: Request) => Promise<Response>>} */
  const issuers = {};
  for (const name of ["northgate", "riverside", "riverbend", "helping-hands"]) {
    const config = jsonVar(await read("_workers", `issuer-${name}`, "wrangler.toml"), "ISSUER_CONFIG");
    const codes = Object.fromEntries(Object.keys(config.roster).map((id) => [id, DEMO_CODES[id] ?? "1111"]));
    const handler = createIssuerHandler({ storage: new InMemoryStorage(), now, issuer: { ...config, codes, privateJwk: await key(name) } });
    issuers[`ohl-issuer-${name}`] = (request) => handler(request, { clientId: "rehearsal" });
  }
  const state = createJuniperHandler({ storage: new StateStorage(), now, config: { ...jsonVar(await read("_workers", "juniper-state", "wrangler.toml"), "JUNIPER_CONFIG"), privateJwk: await key("juniper-state-receipts") } });
  const proxyVars = Object.fromEntries([...(await read("_workers", "wallet-proxy", "wrangler.toml")).split("[vars]")[1].matchAll(/^(\w+) = (".*")$/gm)].map((m) => [m[1], JSON.parse(m[2])]));

  /** @type {Record<string, (request: Request) => Promise<Response>>} */
  const hosts = {
    [WORKERS["juniper-state"]]: (request) => state(request, { clientId: "rehearsal" }),
    [WORKERS["wallet-proxy"]]: async (request) => (proxy ? proxy(request, proxyVars) : new Response("no model in this test", { status: 503 })),
  };
  for (const site of HOSTED_SITES) {
    const dir = path.join(dist, site);
    const files = assets(dir, headerRules(await read(site, "_headers")));
    if (!(await isFile(path.join(dir, "_worker.js")))) {
      hosts[SITES[site]] = files;
      continue;
    }
    const routes = JSON.parse(await read(site, "_routes.json")).include.map((r) => new RegExp(`^${r.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", ".*")}$`));
    const env = { ASSETS: { fetch: files } };
    for (const [, binding, service] of (await read("_config", site, "wrangler.toml")).matchAll(/binding = "(\w+)"\nservice = "([\w-]+)"/g)) {
      env[binding] = { fetch: issuers[service] };
    }
    // A copy named .mjs, so that this test runner loads it as the module it is.
    const module = path.join(root, `${site}-worker.mjs`);
    await writeFile(module, await read(site, "_worker.js"));
    const worker = (await import(pathToFileURL(module).href)).default;
    hosts[SITES[site]] = (request) => (routes.some((r) => r.test(new URL(request.url).pathname)) ? worker.fetch(request, env) : files(request));
  }

  return {
    dist,
    /** One GET of a public file, redirects followed, as a partner's browser would see it. */
    async get(url) {
      let next = new URL(url);
      for (let hop = 0; hop < 3; hop += 1) {
        const reply = await hosts[next.origin](new Request(next, { headers: { origin: SITES["hours-wallet"] } }));
        if (reply.status < 300 || reply.status >= 400) {
          return { status: reply.status, headers: Object.fromEntries(reply.headers), text: await reply.text() };
        }
        next = new URL(reply.headers.get("location"), next);
      }
      throw new Error(`too many redirects from ${url}`);
    },
    async serve(context) {
      /** @type {string[]} */
      const outside = [];
      /** @type {string[]} */
      const requests = [];
      await context.route("**/*", async (route) => {
        const incoming = route.request();
        const url = new URL(incoming.url());
        requests.push(`${incoming.method()} ${incoming.url()}`);
        const host = hosts[url.origin];
        if (!host) {
          outside.push(incoming.url());
          await route.abort("connectionrefused");
          return;
        }
        const headers = await incoming.allHeaders();
        for (const name of Object.keys(headers)) {
          if (name.startsWith(":")) {
            delete headers[name];
          }
        }
        const reply = await host(new Request(url, { method: incoming.method(), headers, body: incoming.postDataBuffer() ?? undefined }));
        await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
      });
      return { outside, requests };
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}
