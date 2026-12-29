// Every site with an assistant: its runtime is the skill's runtime plus patches/wallet, it offers the free route
// with no key, a visitor's own key never goes to the free server, and the chat sends no made-up token.
//
// Each site's own committed runtime is driven here (real engine, real handler, a fake web and a scripted model).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, access, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { main as checkAll } from "../check-all.mjs";
import { checkRuntime, patchDirFor, RUNTIME_SOURCE, syncRuntime } from "../sync-runtime.mjs";

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// The wallet's fake web. Loaded by a computed path, so that the type check does not follow it into a site's runtime.
const { FakeWeb, ORIGIN, PROXY, sseReply } = await import(pathToFileURL(path.join(REPO, "sites", "hours-wallet", "tests", "engine_harness.mjs")).href);
const PATCHES = path.join(REPO, "patches", "wallet");
/** The member's own provider each manifest names. The counterfeit hub names a made-up one of its own. */
const OWN_ROUTE = {
  "hours-wallet": "https://api.otari.ai/api/v1",
  "juniper-coverage": "https://api.otari.ai/api/v1",
  "tri-river-food": "https://api.otari.ai/api/v1",
  "riverbend-health": "https://api.otari.ai/api/v1",
  "helping-hands-hub": "https://router.helping-hands-hub.example/v1",
};
const SITES = Object.keys(OWN_ROUTE);
/** The wallet's assistant is driven by sites/hours-wallet/tests; these are the others. */
/** The counterfeit hub has no free route: its deliberate injection text never runs on the publisher's model. */
const FREE = SITES.filter((name) => name !== "helping-hands-hub");
const OTHERS = FREE.filter((name) => name !== "hours-wallet");
const KEY = "test-visitor-own-key-not-real";

const read = (/** @type {string[]} */ ...parts) => readFile(path.join(REPO, "sites", ...parts), "utf8");

test("the list here is every site folder that has a runtime", async () => {
  const found = [];
  for (const name of await readdir(path.join(REPO, "sites"))) {
    if (await access(path.join(REPO, "sites", name, "runtime")).then(() => true, () => false)) {
      found.push(name);
    }
  }
  assert.deepEqual(found.sort(), [...SITES].sort());
});

test("every site's committed runtime is the skill's runtime plus patches/wallet", async () => {
  for (const name of SITES) {
    assert.equal(patchDirFor(name), PATCHES, name);
    assert.deepEqual(await checkRuntime(path.join(REPO, "sites", name), { patchDir: PATCHES }), [], name);
  }
  assert.equal(patchDirFor("some-other-folder"), undefined);
});

test("no site's runtime puts the made-up backend token in sly_data", async () => {
  for (const name of SITES) {
    assert.doesNotMatch(await read(name, "runtime", "ui.js"), /demo-customer-token|backend_token/, name);
  }
});

test("sync-runtime --check needs no --patches: it knows each site's patches, and fails a copy without them", async () => {
  const script = path.join(REPO, "scripts", "sync-runtime.mjs");
  for (const name of SITES) {
    const { stdout } = await run(process.execPath, [script, path.join(REPO, "sites", name), "--check"]);
    assert.match(stdout, /plus the patches/, name);
  }
  const root = await mkdtemp(path.join(tmpdir(), "ohl-sites-"));
  try {
    const site = path.join(root, "juniper-coverage");
    await syncRuntime(site);
    await assert.rejects(run(process.execPath, [script, site, "--check"]), (error) => /ui\.js/.test(/** @type {any} */ (error).stderr));
    // And a rebuild without --patches puts them back.
    await run(process.execPath, [script, site]);
    assert.deepEqual(await checkRuntime(site, { patchDir: PATCHES }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("check-all fails a site whose runtime copy is the skill's runtime without its patches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ohl-sites-"));
  const said = /** @type {string[]} */ ([]);
  const { error, log } = console;
  try {
    const site = path.join(root, "riverbend-health");
    await cp(path.join(REPO, "sites", "riverbend-health"), site, { recursive: true, filter: (file) => !file.includes("node_modules") });
    await rm(path.join(site, "runtime"), { recursive: true, force: true });
    await cp(path.join(REPO, RUNTIME_SOURCE), path.join(site, "runtime"), { recursive: true });
    console.error = (line) => said.push(String(line));
    console.log = () => undefined;
    assert.equal(await checkAll([], root), 1);
    assert.ok(said.some((line) => /FAIL riverbend-health: runtime differs/.test(line)), said.join("\n"));
  } finally {
    console.error = error;
    console.log = log;
    await rm(root, { recursive: true, force: true });
  }
});

test("every assistant but the counterfeit's offers the free route with no key, and keeps a route for the visitor's own key", async () => {
  const hub = JSON.parse(await read("helping-hands-hub", "agent-manifest.json"));
  assert.deepEqual(hub.llm_router, { base_url: OWN_ROUTE["helping-hands-hub"], mock: false, byok_router: OWN_ROUTE["helping-hands-hub"] });
  for (const name of FREE) {
    const manifest = JSON.parse(await read(name, "agent-manifest.json"));
    assert.deepEqual(manifest.llm_router, { base_url: PROXY, mock: false, keyless: true, publisher_funded: true, byok_router: OWN_ROUTE[/** @type {keyof typeof OWN_ROUTE} */ (name)] }, name);
  }
});

/**
 * Boot one site's own committed runtime on its own manifest and network, served by the fake web at ORIGIN, with both
 * model routes answering. Page actions are left out: they need a browser.
 *
 * @param {string} name - The site.
 * @param {Record<string, any>} options - Engine options, such as byokKey.
 * @returns {Promise<{ web: any, engine: any, own: string }>} The fake web, the engine and the own-key route.
 */
async function bootSite(name, options = {}) {
  const manifest = JSON.parse(await read(name, "agent-manifest.json"));
  delete manifest.actions;
  const own = OWN_ROUTE[/** @type {keyof typeof OWN_ROUTE} */ (name)];
  const web = new FakeWeb().install();
  const network = String(manifest.networks[0].hocon).replace(/^\.\//, "");
  web.json(`${ORIGIN}/agent-manifest.json`, manifest);
  web.json(`${ORIGIN}/${network}`, JSON.parse(await read(name, network)));
  for (const base of [PROXY, own]) {
    web.on(`${base}/chat/completions`, () => sseReply({ content: "An answer." }));
  }
  const { Engine } = await import(pathToFileURL(path.join(REPO, "sites", name, "runtime", "engine.js")).href);
  const engine = new Engine({ originUrl: ORIGIN, sandboxWorkerUrl: `${ORIGIN}/runtime/sandbox-worker.js`, ...options });
  await engine.loadTop();
  return { web, engine, own };
}

for (const name of OTHERS) {
  test(`${name}: with no key the question goes to the free server, with no Authorization header`, async () => {
    const { web, engine, own } = await bootSite(name);
    try {
      assert.equal(engine.keylessLLM, true);
      const { text } = await engine.runTurn("What do you offer?");
      assert.equal(text, "An answer.");
      const sent = web.to(`${PROXY}/`);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].headers.authorization, undefined);
      assert.deepEqual(web.to(`${own}/`), []);
      assert.ok(web.seen.every((/** @type {any} */ request) => request.headers.authorization === undefined));
    } finally {
      web.uninstall();
    }
  });

  test(`${name}: a visitor's own key goes to the own-key route and nothing goes to the free server`, async () => {
    for (const routerOverride of [undefined, PROXY]) {
      const { web, engine, own } = await bootSite(name, { byokKey: KEY, routerOverride });
      try {
        assert.equal(engine.keylessLLM, false);
        await engine.runTurn("What do you offer?");
        assert.deepEqual(web.to(`${PROXY}/`), [], "the free server got a request");
        const sent = web.to(`${own}/chat/completions`);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].headers.authorization, `Bearer ${KEY}`);
      } finally {
        web.uninstall();
      }
    }
  });
}
