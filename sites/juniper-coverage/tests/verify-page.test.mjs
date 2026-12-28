// The caseworker page as a document and as code: its security posture is pinned here so a later edit
// cannot quietly add a request, a storage write, a tracker or an HTML sink.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { SITE_DIR, readJson, readText } from "./site_harness.mjs";

const html = await readText("verify.html");
const CODE_FILES = ["verify.js", "verify-core.js", "verify-ui.js", "drill.js", "desk-memory.js"];

/** @param {string} file @returns {Promise<string>} The file's code with comments removed (a comment may legitimately name what the code never does). */
async function codeOf(file) {
  return (await readText(file)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("verify.html is a complete document with one h1, a skip link and the fictional notice", () => {
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<title>[^<]*\(fictional\)[^<]*<\/title>/);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.match(html, /class="skip" href="#main"/);
  assert.match(html, /Fictional state, demo data/);
  assert.match(html, /<noscript>/);
});

test("verify.html sends no referrer and sets a Content-Security-Policy that allows only itself and the pinned issuers", async () => {
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
  assert.ok(policy, "no CSP meta tag");
  /** @type {Record<string, string[]>} */
  const directives = {};
  for (const part of policy.split(";").map((p) => p.trim()).filter(Boolean)) {
    const [name, ...values] = part.split(/\s+/);
    directives[name] = values;
  }
  assert.deepEqual(directives["default-src"], ["'none'"]);
  assert.deepEqual(directives["script-src"], ["'self'"]);
  assert.deepEqual(directives["style-src"], ["'self'"]);
  assert.deepEqual(directives["base-uri"], ["'none'"]);
  assert.deepEqual(directives["form-action"], ["'none'"]);
  assert.ok(!Object.hasOwn(directives, "img-src") && !Object.hasOwn(directives, "frame-src") && !Object.hasOwn(directives, "font-src"));
  const tokens = new Set(Object.values(directives).flat());
  for (const bad of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'", "*", "data:", "blob:", "http:", "https:", "ws:", "wss:"]) {
    assert.ok(!tokens.has(bad), `the policy allows ${bad}`);
  }
  // connect-src is 'self' plus exactly the origins of the issuers the anchors pin, in both profiles.
  const wanted = new Set();
  for (const profile of ["local", "hosted"]) {
    const anchors = await readJson(`trust/anchors.${profile}.json`);
    for (const issuer of anchors.issuers) {
      wanted.add(issuer.origin);
    }
  }
  assert.deepEqual([...directives["connect-src"]].sort(), ["'self'", ...wanted].sort());
});

test("verify.html loads one module script and one stylesheet from this site, and nothing else", () => {
  assert.deepEqual(html.match(/<script\b[^>]*>/g), ['<script type="module" src="verify.js">']);
  assert.deepEqual(html.match(/<link\b[^>]*>/g), ['<link rel="stylesheet" href="styles.css">']);
  assert.doesNotMatch(html, /<(img|iframe|frame|embed|object|audio|video|source|form|base|style)\b/i);
  assert.doesNotMatch(html, /\son[a-z]+=|javascript:|style="/i);
  assert.doesNotMatch(html, /https?:\/\/(?!127\.0\.0\.1|tri-river-food\.pages\.dev|riverbend-health\.pages\.dev)/, "an unexpected URL");
  assert.doesNotMatch(html, /runtime\/|site\.js|agent-app|data-ns-slot/, "the assistant runtime is not on this page");
});

test("the page has no form element, so a missing script can never submit the case reference as a URL", () => {
  assert.doesNotMatch(html, /<form\b/i);
  const input = /<input\b[^>]*id="case-ref"[^>]*>/.exec(html)?.[0] ?? "";
  assert.ok(input, "no case reference input");
  assert.match(input, /type="text"/);
  assert.match(input, /autocomplete="off"/);
  assert.match(input, /maxlength="64"/);
  assert.match(input, /spellcheck="false"/);
  assert.doesNotMatch(input, /\sname=/, "an unnamed input has nothing to submit");
  assert.match(html, /<label for="case-ref">/);
  assert.match(html, /<button id="check-case" type="button">/);
});

test("the live regions, state hooks and slots the script fills exist", () => {
  for (const id of ["summary", "headline", "checks", "claim-box", "claim", "case-ref", "check-case"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /<section id="summary"[^>]*aria-live="polite"/);
  assert.match(html, /data-state="working"/);
});

test("the capacity drill is labelled as a made-up organization outside Juniper's list, with its own slots", () => {
  const section = /<section class="drill"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
  assert.ok(section, "no drill section");
  const text = section.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const phrase of ["Drill", "made-up", "not in Juniper's list", "100 hours", "two statements of 80 hours"]) {
    assert.ok(text.includes(phrase), `the drill lacks "${phrase}"`);
  }
  for (const id of ["run-drill", "drill-summary", "drill-headline", "drill-checks", "drill-claim-box", "drill-claim"]) {
    assert.ok(section.includes(`id="${id}"`), id);
  }
  assert.match(section, /<button id="run-drill" type="button">/);
  assert.match(section, /id="drill-summary"[^>]*aria-live="polite"/);
});

test("the page says plainly what it checks and what it sends", () => {
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const phrase of [
    "does not send the statement, the case reference or anything from this link",
    "public key and published log",
    "no analytics",
    "eight checks",
    "case reference",
    // What a passing result does not show.
    "one statement at a time",
    "only the statements you count are remembered",
    "another computer, does not know them",
    "a scrambled form of the case reference",
    "did not check the case reference against the volunteer",
    "hours that are false but within the vouched capacity",
    "shows different logs to different people",
  ]) {
    assert.ok(text.toLowerCase().includes(phrase.toLowerCase()), `the page lacks "${phrase}"`);
  }
  assert.doesNotMatch(text, /you do not need to telephone|that it was not replay/i);
});

test("the page's code has no HTML sink, no storage but the desk's counted statements, no beacon, no tracker, no dynamic code", async () => {
  const banned = [
    /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /createContextualFragment/, /DOMParser/, /srcdoc/,
    /\beval\s*\(/, /new\s+Function/, /\bimport\s*\(/, /setTimeout\s*\(\s*["'`]/,
    /localStorage/, /sessionStorage/, /indexedDB/, /document\.cookie/, /caches\./, /serviceWorker/,
    /sendBeacon/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /\bfetch\s*\(/, /new\s+Image/,
    /history\.(push|replace)State/, /location\.(href|assign|replace)\s*=/, /window\.open/, /postMessage/,
    /gtag|analytics|google-analytics|mixpanel|segment|plausible|matomo|hotjar|sentry/i,
  ];
  for (const file of CODE_FILES) {
    // The one use: the page hands localStorage to desk-memory.js when a button is pressed.
    const code = (await codeOf(file)).replace("countStatement(localStorage, now, caseRef)", "").replace("forgetAll(localStorage)", "");
    for (const pattern of banned) {
      assert.doesNotMatch(code, pattern, `${file} matches ${pattern}`);
    }
  }
});

test("the page's code takes the fragment from location.hash and never puts it, or the case reference, anywhere but its own checks", async () => {
  const main = await codeOf("verify.js");
  assert.match(main, /location\.hash/);
  assert.match(main, /fetchPublicJson/);
  // The fragment goes to runVerification and nowhere else; no URL is built from it.
  assert.doesNotMatch(main, /new URL\([^)]*(hash|fragment|caseRef|value)/);
  assert.doesNotMatch(main, /`[^`]*\$\{[^}]*(hash|fragment|caseRef|\.value)[^}]*\}[^`]*`/, "a template string mixes the fragment or the case reference into text");
  const core = await codeOf("verify-core.js");
  assert.doesNotMatch(core, /fetchJson\([^)]*(fragment|caseRef|parsed|typed|attestation)/, "a request URL is built from the statement");
  assert.match(core, /\.trim\(\)/, "the case reference is trimmed");
});

test("every module the page imports exists in this site, and the ledger copy is the shared library", async () => {
  /** @type {Set<string>} */
  const imports = new Set();
  for (const file of CODE_FILES) {
    for (const [, spec] of (await readText(file)).matchAll(/from "(\.[^"]+)"/g)) {
      imports.add(path.join(path.dirname(file), spec));
    }
  }
  assert.ok(imports.size >= 6);
  for (const rel of imports) {
    await readFile(path.join(SITE_DIR, rel));
  }
  const source = path.join(SITE_DIR, "..", "..", "packages", "ledger", "src");
  for (const name of await readdir(source)) {
    if (name.endsWith(".js")) {
      assert.equal(await readFile(path.join(SITE_DIR, "ledger", name), "utf8"), await readFile(path.join(source, name), "utf8"), `ledger/${name} differs from the shared library: run node scripts/sync-ledger.mjs sites/juniper-coverage`);
    }
  }
  assert.deepEqual((await readdir(path.join(SITE_DIR, "ledger"))).sort(), (await readdir(source)).filter((n) => n.endsWith(".js")).sort());
});
