// scripts/deploy.mjs: what `build` writes into dist/ and what `deploy` would ask wrangler to do. No network, no
// Cloudflare account, no wrangler: the deploy step is given a fake command runner.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { validateAnchors } from "@ohl/ledger/anchors";
import { memberSalt, subjectCommitment } from "@ohl/ledger/attest";
import { sha256Bytes } from "@ohl/ledger/crypto";

import { DEMO_IDENTITY } from "../../sites/hours-wallet/config.js";
import { build, deploy, MODEL_PROVIDERS } from "../deploy.mjs";
import { HOSTED_SITES } from "../origins.mjs";
import { checkStateCopy } from "../sync-state-copy.mjs";

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, "..", "..");

/** Origins that are not the committed placeholders, so a placeholder left behind shows. */
const SITES = Object.fromEntries(HOSTED_SITES.map((name) => [name, `https://${name}.ohl-test.example`]));
const WORKERS = { "wallet-proxy": "https://proxy.ohl-test.example", "juniper-state": "https://state.ohl-test.example" };
const WALLET = SITES["hours-wallet"];

let root = "";
let out = "";
let keysDir = "";
let originsFile = "";

/** @param {string} dir @returns {Promise<string[]>} Every file under dir, as sorted "/" paths. */
async function files(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/")).sort();
}
const text = (/** @type {string[]} */ ...p) => readFile(path.join(out, ...p), "utf8");
const json = async (/** @type {string[]} */ ...p) => JSON.parse(await text(...p));

/**
 * @param {string} body - A `_headers` file.
 * @returns {Map<string, Record<string, string>>} Path pattern to headers (lower-case names).
 */
function parseHeaders(body) {
  /** @type {Map<string, Record<string, string>>} */
  const rules = new Map();
  /** @type {Record<string, string>} */
  let current = {};
  for (const line of body.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) {
      continue;
    }
    if (!line.startsWith(" ")) {
      current = {};
      assert.ok(!rules.has(line), `${line} appears twice`);
      rules.set(line, current);
    } else {
      const colon = line.indexOf(":");
      current[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return rules;
}

/** @param {string} policy @returns {Record<string, string[]>} A CSP by directive. */
function directives(policy) {
  return Object.fromEntries(policy.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([name, ...rest]) => [name, rest]));
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ohl-deploy-"));
  out = path.join(root, "dist");
  keysDir = path.join(root, "keys");
  originsFile = path.join(root, "origins.json");
  await writeFile(originsFile, JSON.stringify({ sites: SITES, workers: WORKERS }));
  await build({ outDir: out, originsFile, keysDir });
});
after(() => rm(root, { recursive: true, force: true }));

test("build writes one folder per site, and nothing that is not for hosting", async () => {
  for (const site of HOSTED_SITES) {
    const list = await files(path.join(out, site));
    assert.ok(list.includes("index.html") && list.includes("_headers"), `${site}: ${list.slice(0, 5)}`);
    for (const file of list) {
      assert.doesNotMatch(file, /(^|\/)(tests?|node_modules|issuers?)\//, `${site}/${file}`);
      assert.doesNotMatch(file, /(^|\/)(README[^/]*|package(-lock)?\.json|signer-pin\.json|expected-invalid\.json|[^/]*\.config\.json)$/i, `${site}/${file}`);
      assert.doesNotMatch(file, /anchors\.local\.json$|vouchers\/local\//, `${site}/${file}`);
      assert.doesNotMatch(file, /(^|\/)\.(?!well-known\/)/, `${site}/${file}`);
    }
  }
  assert.ok((await files(path.join(out, "hours-wallet"))).includes("hours_wallet.hocon"), "HOCON is a public agent file");
  assert.equal((await json("build-info.json")).signedWith, "hosting-keys");
});

test("no built file mentions this computer, a placeholder, a private note or plain http, outside the reviewed vendored lines", async () => {
  const reviewed = JSON.parse(await readFile(path.join(REPO, "deploy", "reviewed-local-mentions.json"), "utf8"));
  for (const name of Object.keys(reviewed)) {
    assert.match(name, /^(runtime|ledger|third_party|design\/fonts)\//, "only vendored code may be on the reviewed list");
    assert.ok(reviewed[name].every((/** @type {string} */ s) => s.includes("marrow_point_harbor_tours") /* the upstream runtime's own comment */ || !/private_note|example\.workers\.dev|127\.0\.0\.1:80[89]\d|localhost:80[89]\d/.test(s)), name);
  }
  const seen = [];
  for (const file of await files(out)) {
    // A policy names the visitor's own computer for a local model, at exactly these two ports.
    const body = (await text(file)).replace(/connect-src [^;]*/g, (s) => s.replace(/ http:\/\/localhost:(11434|1234)(?= |$)/g, ""));
    const inSite = file.slice(file.indexOf("/") + 1);
    for (const line of body.split("\n")) {
      for (const match of line.matchAll(/127\.0\.0\.1|localhost|LOCALHOST|Localhost|http:\/\/(?!www\.w3\.org\/)|example\.workers\.dev|private_note/g)) {
        const context = line.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
        if (!(reviewed[inSite] ?? []).includes(context)) {
          seen.push(`${file}: ${context}`);
        }
      }
    }
    assert.doesNotMatch(body, /example\.workers\.dev|private_note/, file);
  }
  assert.deepEqual(seen, []);
});

/** Another team's translation site: the one partner of the wallet that is not ours, so the build leaves its address alone. */
const LINGO_BRIDGE = "https://lingo-bridge-271272218381.us-central1.run.app";

test("every manifest, link list and CSP names the configured origins and no placeholder", async () => {
  for (const file of await files(out)) {
    if (!/(^|\/)(runtime|ledger|third_party)\//.test(file)) {
      assert.doesNotMatch(await text(file), /pages\.dev/, file);
    }
  }
  const wallet = await json("hours-wallet", "agent-manifest.json");
  assert.equal(wallet.llm_router.base_url, `${WORKERS["wallet-proxy"]}/v1`);
  assert.deepEqual(wallet.allowed_peers, [SITES["juniper-coverage"], SITES["tri-river-food"], SITES["riverbend-health"], WORKERS["juniper-state"], LINGO_BRIDGE]);
  assert.deepEqual(Object.keys(wallet.trust.anchors), ["hosted"]);
  assert.deepEqual((await json("tri-river-food", "agent-manifest.json")).allowed_peers, [SITES["tri-river-food"]]);
  assert.deepEqual((await json("helping-hands-hub", "agent-manifest.json")).allowed_peers, [WALLET]);
  const hocon = await text("hours-wallet", "hours_wallet.hocon");
  assert.ok(hocon.includes(`${SITES["riverbend-health"]}/riverbend_health`));
  const index = await text("hours-wallet", "app.html");
  const meta = /content="(default-src[^"]*)"/.exec(index)?.[1] ?? "";
  assert.deepEqual(directives(meta)["connect-src"].sort(), ["'self'", WORKERS["wallet-proxy"], SITES["juniper-coverage"], SITES["tri-river-food"], SITES["riverbend-health"], WORKERS["juniper-state"], WALLET, LINGO_BRIDGE, ...MODEL_PROVIDERS].sort());
});

test("each built _headers: HSTS everywhere, CORS only on public files, a strict CSP on every page", async () => {
  const origins = new Set([...Object.values(SITES), ...Object.values(WORKERS), ...MODEL_PROVIDERS, LINGO_BRIDGE, "https://router.helping-hands-hub.example"]);
  const publicPattern = /^\/(agent-manifest\.json|links\.json|agent-mcp\.json|[a-z_]+\.network\.json|[a-z_]+\.hocon|(\.well-known|rules|forms|trust|vouchers)\/\*)$/;
  for (const site of HOSTED_SITES) {
    const rules = parseHeaders(await text(site, "_headers"));
    const all = rules.get("/*");
    assert.match(all?.["strict-transport-security"] ?? "", /^max-age=(\d{8,})/, site);
    assert.equal(all?.["x-content-type-options"], "nosniff", site);
    assert.equal(all?.["access-control-allow-origin"], undefined, `${site}: no CORS on everything`);
    assert.equal(all?.["content-security-policy"], undefined, `${site}: a CSP on /* would be added to the sandbox worker's own`);
    assert.ok(rules.size <= 100, `${site}: Cloudflare reads at most 100 rules`);
    for (const [pattern, headers] of rules) {
      if (headers["access-control-allow-origin"]) {
        assert.match(pattern, publicPattern, `${site}: CORS on ${pattern}`);
      }
      const policy = headers["content-security-policy"];
      if (!policy) {
        continue;
      }
      const d = directives(policy);
      assert.deepEqual(d["default-src"], ["'none'"], `${site} ${pattern}`);
      assert.ok(!policy.includes("unsafe-eval") && !policy.includes("*"), `${site} ${pattern}: ${policy}`);
      assert.ok(!(d["script-src"] ?? []).includes("'unsafe-inline'"), `${site} ${pattern}`);
      for (const source of [...(d["connect-src"] ?? []), ...(d["frame-src"] ?? [])]) {
        assert.ok(source === "'self'" || source === "'none'" || origins.has(source), `${site} ${pattern} allows ${source}`);
      }
      assert.ok(policy.length < 1900, `${site} ${pattern}: a _headers line is at most 2000 characters`);
    }
    for (const file of (await files(path.join(out, site))).filter((f) => f.endsWith(".html"))) {
      // Cloudflare Pages serves x.html at /x and dir/index.html at /dir/, so both need the header.
      const paths = file.endsWith("index.html") ? [`/${file}`, `/${file.slice(0, -"index.html".length)}`] : [`/${file}`, `/${file.slice(0, -".html".length)}`];
      for (const p of paths) {
        const policy = rules.get(p)?.["content-security-policy"];
        assert.ok(policy, `${site}${p} has no CSP`);
        const framable = file === "bridge/action-bridge.html";
        assert.equal(directives(policy)["frame-ancestors"]?.[0] === "'none'", !framable, `${site}${p}`);
      }
    }
    for (const name of ["agent-manifest.json", "links.json"]) {
      if ((await files(path.join(out, site))).includes(name)) {
        assert.equal(rules.get(`/${name}`)?.["access-control-allow-origin"], "*", `${site}/${name}`);
      }
    }
    if ((await files(path.join(out, site))).includes("runtime/sandbox-worker.js")) {
      assert.equal(rules.get("/runtime/sandbox-worker.js")?.["content-security-policy"], "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'");
    }
  }
});

test("built networks are exactly what the skill builds from the built HOCON", async () => {
  for (const site of HOSTED_SITES.filter((s) => s !== "pca-vouchers")) {
    const copy = path.join(root, `check-${site}`);
    await cp(path.join(out, site), copy, { recursive: true });
    // The hub ships a network that is meant to fail. Its list of expected errors is a test fixture, not hosted.
    await cp(path.join(REPO, "sites", site, "expected-invalid.json"), path.join(copy, "expected-invalid.json")).catch(() => undefined);
    await run(process.execPath, [path.join(REPO, "scripts", "build-networks.mjs"), copy, "--check"]).catch((error) => {
      throw new Error(`${site}: ${error.stdout}${error.stderr}`);
    });
  }
});

test("signed data is signed with the hosting keys for the configured origins", async () => {
  const anchors = await json("juniper-coverage", "trust", "anchors.hosted.json");
  assert.equal(validateAnchors(anchors).ok, true);
  assert.equal(anchors.juniper_origin, SITES["juniper-coverage"]);
  const own = async (/** @type {string} */ name) => JSON.parse(await readFile(path.join(keysDir, `${name}.json`), "utf8")).publicJwk.x;
  assert.equal(anchors.pinned["primary-care-association"].publicJwk.x, await own("primary-care-association"));
  assert.equal(anchors.pinned["state-coverage-office"].publicJwk.x, await own("juniper-state-registry"));
  assert.equal(anchors.pinned["tri-river-food"].publicJwk.x, await own("tri-river-umbrella"));
  const voucher = anchors.issuers.find((/** @type {any} */ i) => i.network === "northgate_pantry").vouchers[0].voucher;
  assert.equal(voucher.issuer_origin, SITES["tri-river-food"]);
  const northgate = await text("_workers", "issuer-northgate", "wrangler.toml");
  assert.ok(northgate.includes(await own("northgate")), "the issuer Worker publishes the hosting key");
  const pca = await json("pca-vouchers", "vouchers", "index.json");
  assert.deepEqual(Object.keys(pca.profiles), ["hosted"]);
  assert.ok(pca.profiles.hosted.every((/** @type {any} */ v) => Object.values(SITES).includes(v.issuer_origin)));
});

test("each built copy of the pinned-anchors check names the anchors the build actually publishes", async () => {
  const { anchorsMatchPin } = await import("@ohl/ledger/anchors");
  const anchors = JSON.parse(await text("juniper-coverage", "trust", "anchors.hosted.json"));
  for (const site of ["juniper-coverage", "hours-wallet"]) {
    const { ANCHOR_PINS } = await import(pathToFileURL(path.join(out, site, "ledger", "anchors-pin.js")).href);
    assert.equal(await anchorsMatchPin(anchors, "hosted", ANCHOR_PINS), true, site);
  }
});

test("the wallet's config is the hosted one only, with the same exports as the source", async () => {
  const built = await import(pathToFileURL(path.join(out, "hours-wallet", "config.js")).href);
  const source = await import(pathToFileURL(path.join(REPO, "sites", "hours-wallet", "config.js")).href);
  assert.deepEqual(Object.keys(built).filter((k) => k !== "LOCAL"), Object.keys(source).filter((k) => k !== "LOCAL"));
  assert.equal(built.LOCAL, undefined);
  const config = built.buildConfig({ hostname: new URL(WALLET).hostname, allowedPeers: ["x"] });
  assert.deepEqual(config, { profile: "hosted", juniperOrigin: SITES["juniper-coverage"], stateEndpoint: `${WORKERS["juniper-state"]}/mcp`, drillOrigin: SITES["helping-hands-hub"], demo: source.DEMO_IDENTITY, allowedPeers: ["x"] });
  assert.deepEqual(built.DEMO_IDENTITY, source.DEMO_IDENTITY);
  assert.equal(built.MAX_PASTE_CHARS, source.MAX_PASTE_CHARS);
  assert.equal(built.MAX_STATEMENTS, source.MAX_STATEMENTS);
});

test("the state's form is served from a path Cloudflare Pages will not redirect (the wallet refuses redirects)", async () => {
  const manifest = await json("juniper-coverage", "agent-manifest.json");
  assert.doesNotMatch(manifest.form.path, /\.html$/);
  const bytes = await readFile(path.join(out, "juniper-coverage", manifest.form.path));
  assert.equal(`sha256-${Buffer.from(await sha256Bytes(bytes)).toString("base64")}`, manifest.form.integrity);
});

/** The sites whose assistant has the free route: each page calls the model proxy from its own origin. */
const FREE_ASSISTANTS = ["hours-wallet", "juniper-coverage", "tri-river-food", "riverbend-health"];

test("every hosted assistant takes the free route at the configured proxy, its CSP lets it, and the proxy lets it in", async () => {
  const proxy = await text("_workers", "wallet-proxy", "wrangler.toml");
  const allowed = JSON.parse(/^ALLOWED_ORIGINS = (".*")$/m.exec(proxy)?.[1] ?? '""').split(",");
  assert.deepEqual(allowed, FREE_ASSISTANTS.map((site) => SITES[site]));
  for (const site of FREE_ASSISTANTS) {
    const manifest = await json(site, "agent-manifest.json");
    assert.equal(manifest.llm_router.base_url, `${WORKERS["wallet-proxy"]}/v1`, site);
    assert.equal(manifest.llm_router.keyless, true, site);
    const rules = parseHeaders(await text(site, "_headers"));
    assert.ok(directives(rules.get(site === "hours-wallet" ? "/app" : "/")?.["content-security-policy"] ?? "")["connect-src"]?.includes(WORKERS["wallet-proxy"]), `${site}: the CSP blocks the free assistant`);
  }
});

test("worker configs: no private note, debug off, only the wallet allowed to the issuers and state, the monthly cap at most half the budget", async () => {
  for (const name of ["northgate", "riverside", "riverbend", "helping-hands"]) {
    const toml = await text("_workers", `issuer-${name}`, "wrangler.toml");
    assert.doesNotMatch(toml, /ISSUER_LOCAL_DEBUG|private_note|PRIVATE_JWK *=|ISSUER_CODES *=/, name);
    assert.match(toml, /workers_dev = false/, name);
    assert.match(toml, /^ISSUER_LOG_NAME = "log-\d+"$/m, name);
    const config = JSON.parse(JSON.parse(/^ISSUER_CONFIG = (".*")$/m.exec(toml)?.[1] ?? '""'));
    assert.equal(config.debug, false, name);
    assert.ok(config.publicJwk?.x && !config.publicJwk.d, name);
    assert.ok(!JSON.stringify(config).includes("private_note"), name);
    assert.deepEqual(config.allowedOrigins, name === "helping-hands" ? [WALLET, SITES["helping-hands-hub"]] : [WALLET], name);
  }
  const proxy = await text("_workers", "wallet-proxy", "wrangler.toml");
  const limits = JSON.parse(await readFile(path.join(REPO, "deploy", "limits.json"), "utf8"));
  const cap = Number(/^MONTHLY_CAP_TOKENS = "(\d+)"$/m.exec(proxy)?.[1]);
  assert.equal(cap, limits.monthly_cap_tokens);
  assert.ok(cap > 0 && cap * 2 <= limits.monthly_budget_tokens);
  const shared = Number(/^DAILY_CAP_NEURONS = "(\d+)"$/m.exec(proxy)?.[1]);
  assert.equal(shared, limits.daily_cap_neurons, "everybody's daily limit comes from deploy/limits.json");
  const daily = Number(/^IP_DAILY_CAP_NEURONS = "(\d+)"$/m.exec(proxy)?.[1]);
  assert.equal(daily, limits.ip_daily_cap_neurons, "one connection's daily budget comes from deploy/limits.json");
  assert.ok(daily > 0 && daily <= shared);
  assert.doesNotMatch(proxy, /OTARI_KEY/);
  assert.match(proxy, /^\[ai\]\nbinding = "AI"$/m, "the model is Cloudflare's own, through the binding");
  assert.match(proxy, /^WORKERS_AI_MODEL = "@cf\/google\/gemma-4-26b-a4b-it"$/m);
  const state = await text("_workers", "juniper-state", "wrangler.toml");
  const config = JSON.parse(JSON.parse(/^JUNIPER_CONFIG = (".*")$/m.exec(state)?.[1] ?? '""'));
  assert.equal(config.origin, WORKERS["juniper-state"]);
  assert.deepEqual(config.allowedOrigins, [WALLET]);
  assert.ok(config.publicJwk.x && !config.publicJwk.d && Object.keys(config.seeded).length > 0);
});

test("each issuer's public routes reach its worker through the Pages project; the pages stay static", async () => {
  const routes = await json("tri-river-food", "_routes.json");
  assert.deepEqual(routes.include, ["/northgate/issue", "/northgate/proof", "/northgate/.well-known/*", "/riverside/issue", "/riverside/proof", "/riverside/.well-known/*"]);
  const worker = (await import(pathToFileURL(path.join(out, "tri-river-food", "_worker.js")).href)).default;
  /** @type {string[]} */
  const called = [];
  const env = Object.fromEntries(["NORTHGATE", "RIVERSIDE", "ASSETS"].map((n) => [n, { fetch: async (/** @type {Request} */ r) => (called.push(`${n} ${new URL(r.url).pathname}`), new Response("ok")) }]));
  for (const p of ["/northgate/issue", "/riverside/proof", "/northgate/.well-known/attest-log.json", "/northgate/", "/northgate/debug/last-request"]) {
    await worker.fetch(new Request(`${SITES["tri-river-food"]}${p}`), env);
  }
  assert.deepEqual(called, ["NORTHGATE /northgate/issue", "RIVERSIDE /riverside/proof", "NORTHGATE /northgate/.well-known/attest-log.json", "ASSETS /northgate/", "ASSETS /northgate/debug/last-request"]);
  const pages = await text("_config", "tri-river-food", "wrangler.toml");
  assert.match(pages, /binding = "NORTHGATE"\nservice = "ohl-issuer-northgate"/);
});

test("each hosted issuer registers the demo's commitment for its public-code volunteers, at the hosted address", async () => {
  const issuer = async (/** @type {string} */ name) => JSON.parse(JSON.parse(/^ISSUER_CONFIG = (".*")$/m.exec(await text("_workers", `issuer-${name}`, "wrangler.toml"))?.[1] ?? '""'));
  const registered = async (/** @type {string} */ name) => Object.fromEntries(Object.entries((await issuer(name)).roster).flatMap(([id, member]) => (member.registered_commitments ? [[id, member.registered_commitments]] : [])));
  for (const [name, id, site, months] of [
    ["northgate", "maria-alvarez-ng", "tri-river-food", ["2026-10", "2026-11"]],
    ["riverside", "maria-alvarez-rk", "tri-river-food", ["2026-10"]],
    ["riverbend", "devon-okoro-rb", "riverbend-health", ["2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]],
  ]) {
    const table = await registered(/** @type {string} */ (name));
    assert.deepEqual(Object.keys(table), [id], /** @type {string} */ (name));
    assert.deepEqual(Object.keys(table[/** @type {string} */ (id)]), months);
    const network = (await issuer(/** @type {string} */ (name))).network;
    const salt = await memberSalt(DEMO_IDENTITY.secret, SITES[/** @type {string} */ (site)], network, "2026-10-01");
    assert.equal(table[/** @type {string} */ (id)]["2026-10"], await subjectCommitment(DEMO_IDENTITY.caseRef, salt), /** @type {string} */ (name));
  }
  assert.deepEqual(Object.keys(await registered("helping-hands")), ["maria-alvarez-hh"]);
});

test("the counterfeit example is made for the hosted hub and signed by the hub's own key", async () => {
  const example = await json("hours-wallet", "examples", "counterfeit-statement.json");
  assert.equal(example.issuer_base, `${SITES["helping-hands-hub"]}/helping-hands`);
  assert.equal(example.bundle.attestation.issuer_origin, SITES["helping-hands-hub"]);
  assert.ok(example.bundle.log.sth.head.totals_by_period["2026-10"] > example.bundle.log.sth.head.capacity_by_period["2026-10"], "the log is filled past capacity");
  assert.match(example._note, /COUNTERFEIT/);
});

test("without hosting keys the committed signatures are used, and refused when they do not match the origins", async () => {
  // The addresses the committed files are signed for, whatever deploy/origins.json says today.
  const placeholders = path.join(root, "placeholders.json");
  const names = (/** @type {readonly string[]} */ list) => Object.fromEntries(list.map((n) => [n, `https://${n}.pages.dev`]));
  await writeFile(placeholders, JSON.stringify({ sites: names(HOSTED_SITES), workers: names(["wallet-proxy", "juniper-state"]) }));
  const committed = path.join(root, "dist-committed");
  const result = await build({ outDir: committed, originsFile: placeholders });
  assert.equal(result.signedWith, "committed");
  await assert.rejects(build({ outDir: path.join(root, "dist-x"), originsFile }), /--keys-dir/);
});

test("build fails on a forbidden string, on a cap over half the budget, and will not empty a folder it did not make", async () => {
  const repo = path.join(root, "repo");
  for (const folder of ["sites", "workers", "deploy"]) {
    await cp(path.join(REPO, folder), path.join(repo, folder), { recursive: true, filter: (from) => !/(^|\/)(node_modules|tests?)$/.test(from) });
  }
  const planted = async (/** @type {string} */ file, /** @type {string} */ body, /** @type {RegExp} */ reason) => {
    const target = path.join(repo, file);
    const old = await readFile(target, "utf8").catch(() => null);
    await writeFile(target, body);
    await assert.rejects(build({ outDir: path.join(root, "dist-bad"), originsFile, keysDir, repoRoot: repo }), reason, `${file}: ${body}`);
    await (old === null ? rm(target) : writeFile(target, old));
  };
  await planted("sites/riverbend-health/extra.js", 'export const u = "http://127.0.0.1:9999/x";\n', /riverbend-health\/extra\.js/);
  await planted("sites/riverbend-health/extra.json", '{ "private_note": "x" }\n', /private_note/);
  await planted("sites/hours-wallet/extra.js", 'export const u = "https://a.example.workers.dev";\n', /example\.workers\.dev/);
  await planted("sites/hours-wallet/runtime/ui.js", 'export const u = "http://localhost:7777/new";\n', /runtime\/ui\.js/);
  // A signed file that signing does not write again must not reach the host still signed with development keys.
  const stale = path.join(repo, "sites", "juniper-coverage", "trust", "vouchers", "hosted", "retired.json");
  await writeFile(stale, "{}");
  await build({ outDir: path.join(root, "dist-stale"), originsFile, keysDir, repoRoot: repo });
  assert.equal((await files(path.join(root, "dist-stale", "juniper-coverage"))).includes("trust/vouchers/hosted/retired.json"), false);
  await rm(stale);
  const good = { monthly_budget_tokens: 100, monthly_cap_tokens: 50, daily_cap_neurons: 40, ip_daily_cap_neurons: 10, issuer_log_name: "log-2" };
  await planted("deploy/limits.json", JSON.stringify({ ...good, monthly_cap_tokens: 51 }), /half/);
  for (const daily of [undefined, 0, 1.5]) {
    await planted("deploy/limits.json", JSON.stringify({ ...good, daily_cap_neurons: daily }), /daily_cap_neurons must/);
  }
  for (const daily of [undefined, 0, 1.5, 41]) {
    await planted("deploy/limits.json", JSON.stringify({ ...good, ip_daily_cap_neurons: daily }), /ip_daily_cap_neurons must/);
  }
  for (const name of [undefined, "", "log", 2]) {
    await planted("deploy/limits.json", JSON.stringify({ ...good, issuer_log_name: name }), /issuer_log_name must/);
  }
  const mine = path.join(root, "not-a-build");
  await mkdir(mine);
  await writeFile(path.join(mine, "keep.txt"), "keep");
  await assert.rejects(build({ outDir: mine, originsFile, keysDir }), /not a build folder/);
  assert.equal(await readFile(path.join(mine, "keep.txt"), "utf8"), "keep");
});

/** A fake command runner for the deploy step. */
function fake(/** @type {(line: string) => { status: number, output: string }} */ answer) {
  /** @type {{ line: string, cwd?: string }[]} */
  const calls = [];
  return {
    calls,
    run: async (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{ cwd?: string }} */ options = {}) => {
      const line = [command, ...args].join(" ");
      calls.push({ line, cwd: options.cwd });
      return answer(line);
    },
  };
}

test("deploy stops with a clear message when wrangler is missing or not logged in, and runs nothing else", async () => {
  const version = "npx --no-install wrangler --version";
  const whoami = "npx --no-install wrangler whoami";
  // npx --no-install says nothing at all when the package is not there.
  const missing = fake(() => ({ status: 1, output: "" }));
  await assert.rejects(deploy({ outDir: out, run: missing.run }), /wrangler is not installed/);
  assert.deepEqual(missing.calls.map((c) => c.line), [version]);
  for (const answer of [{ status: 0, output: "You are not authenticated. Please run `wrangler login`." }, { status: 1, output: "Not logged in." }]) {
    const runner = fake((line) => (line === version ? { status: 0, output: "4.0.0" } : answer));
    await assert.rejects(deploy({ outDir: out, run: runner.run }), /npx wrangler login/);
    assert.deepEqual(runner.calls.map((c) => c.line), [version, whoami]);
  }
});

test("deploy refuses a build signed with development keys, and a folder with no build", async () => {
  const runner = fake(() => ({ status: 0, output: "" }));
  await assert.rejects(deploy({ outDir: path.join(root, "dist-committed"), run: runner.run }), /development keys/);
  await assert.rejects(deploy({ outDir: path.join(root, "nothing"), run: runner.run }), /build first/);
  assert.deepEqual(runner.calls, []);
});

test("deploy, logged in: workers first, then each Pages project, only through wrangler", async () => {
  const runner = fake(() => ({ status: 0, output: "You are logged in" }));
  await deploy({ outDir: out, run: runner.run });
  const lines = runner.calls.map((c) => c.line).slice(2);
  assert.ok(lines.every((l) => l.startsWith("npx --no-install wrangler ")), lines.join("\n"));
  const workers = lines.filter((l) => l.includes("wrangler deploy "));
  assert.equal(workers.length, 6);
  assert.equal(lines.findIndex((l) => l.includes("pages deploy")), 6, "Pages bind to the workers, so workers go first");
  assert.equal(lines.filter((l) => l.includes("pages deploy")).length, HOSTED_SITES.length);
  const tri = runner.calls.find((c) => c.line.includes("pages deploy") && c.cwd?.endsWith(path.join("_config", "tri-river-food")));
  assert.ok(tri, "a project with service bindings deploys from the folder holding its wrangler.toml");
  const only = fake(() => ({ status: 0, output: "" }));
  await deploy({ outDir: out, run: only.run, only: "workers" });
  assert.equal(only.calls.length, 8);
  const failing = fake((line) => ({ status: line.includes("wrangler deploy") ? 1 : 0, output: "boom" }));
  await assert.rejects(deploy({ outDir: out, run: failing.run }), /failed/);
  assert.equal(failing.calls.length, 3, "it stops at the first failure");
});

test("every AI service the settings panel offers is in the wallet's own policy, and only this computer's model ports are plain http", async () => {
  const { API_KEY_PROVIDERS } = await import(pathToFileURL(path.join(REPO, "sites", "hours-wallet", "runtime", "ui.js")).href);
  const offered = API_KEY_PROVIDERS.map((/** @type {{ router: string }} */ provider) => new URL(provider.router).origin);
  assert.ok(offered.length >= 6, offered.join(" "));
  for (const origin of offered) {
    assert.ok(MODEL_PROVIDERS.includes(origin), origin);
  }
  assert.deepEqual(MODEL_PROVIDERS.filter((o) => !o.startsWith("https://")), ["http://localhost:11434", "http://localhost:1234"]);
  for (const page of ["index.html", "app.html"]) {
    const html = await readFile(path.join(REPO, "sites", "hours-wallet", page), "utf8");
    const sources = directives(/content="(default-src[^"]*)"/.exec(html)?.[1] ?? "")["connect-src"];
    for (const origin of MODEL_PROVIDERS) {
      assert.ok(sources.includes(origin), `${page}: ${origin}`);
    }
  }
});

test("the wallet's hosted copy of the state's files is the hosted state's own", async () => {
  assert.deepEqual(await checkStateCopy(path.join(out, "juniper-coverage"), path.join(out, "hours-wallet")), []);
  const copy = await json("hours-wallet", "state/manifest.json");
  assert.deepEqual(Object.keys(copy.trust.anchors), ["hosted"]);
});
