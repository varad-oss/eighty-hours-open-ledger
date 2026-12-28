// The page's "get my hours certificate" form: it asks the counterfeit's real issuer for a statement and shows
// a paste block for Hours Wallet. Nothing in it is hand-made: the bundle comes from the issuer route.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { subjectCommitment } from "@ohl/ledger/attest";
import { verifyTreeHead } from "@ohl/ledger/sth";
import { startRecipe } from "../../../scripts/dev-world.mjs";
import { DEMO_CODES } from "../../../scripts/world-config.mjs";
import { StubElement } from "./stub_element.mjs";
import { installDocument, readText } from "./site_harness.mjs";

await installDocument();
const { CertificateForm, PASTE_FORMAT, requestCertificate } = await import("../hub.js");

const NOW = new Date("2026-12-01T12:00:00Z");
const MARIA = "maria-alvarez-hh";
const CASE_REF = "JNP-2026-0041873";

/**
 * @param {(world: { site: Awaited<ReturnType<typeof startRecipe>>, issuerBase: string }) => Promise<void>} body - The test body.
 * @returns {Promise<void>} Resolves when the body and the cleanup are done.
 */
async function withHub(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "ohl-hh-page-"));
  const site = await startRecipe("helping-hands", { port: 0, keysDir: dir, now: () => NOW });
  try {
    await body({ site, issuerBase: `${site.origin}/helping-hands` });
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** @returns {{ fetchImpl: typeof fetch, calls: Array<{ url: string, init: any }> }} A fetch that records every call and forwards it. */
function spyFetch() {
  /** @type {Array<{ url: string, init: any }>} */
  const calls = [];
  return {
    calls,
    fetchImpl: /** @type {any} */ ((/** @type {string} */ url, /** @type {any} */ init) => {
      calls.push({ url, init });
      return fetch(url, init);
    }),
  };
}

test("the issuer gives Maria a statement; the paste block holds the bundle, its salt and where it came from, and nothing else", async () => {
  await withHub(async ({ site, issuerBase }) => {
    const result = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF });
    assert.equal(result.ok, true, JSON.stringify(result));
    const paste = JSON.parse(/** @type {any} */ (result).paste);
    assert.deepEqual(Object.keys(paste).sort(), ["bundle", "format", "issuer_base", "salt"]);
    assert.equal(paste.format, PASTE_FORMAT);
    assert.equal(PASTE_FORMAT, "ohl-paste/v1");
    assert.equal(paste.issuer_base, issuerBase);
    assert.deepEqual(Object.keys(paste.bundle).sort(), ["attestation", "log", "sig", "vouchers"]);
    const { attestation } = paste.bundle;
    assert.equal(attestation.issuer_origin, site.origin);
    assert.equal(attestation.issuer_network, "helping_hands_hub");
    assert.equal(attestation.ein, "99-1000099");
    assert.equal(attestation.kind, "hours");
    assert.equal(attestation.hours, 88);
    assert.deepEqual(attestation.period, { start: "2026-11-01", end: "2026-11-30" });
    assert.deepEqual(paste.bundle.vouchers, []);
    assert.equal(attestation.subject_commitment, await subjectCommitment(CASE_REF, paste.salt));
    // It really is the issuer's: the signed head verifies with the key the site publishes.
    const keys = await (await fetch(`${issuerBase}/.well-known/attest-keys.json`)).json();
    assert.equal(await verifyTreeHead(keys.publicJwk, paste.bundle.log.sth), true);
    assert.ok(paste.bundle.log.sth.head.totals_by_period["2026-11"] > 1000);
  });
});

test("asking again for the same month returns the same statement, so a reload does not break the demo", async () => {
  await withHub(async ({ issuerBase }) => {
    const first = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF });
    const second = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF });
    assert.equal(first.ok && second.ok, true);
    const [a, b] = [first, second].map((r) => JSON.parse(/** @type {any} */ (r).paste).bundle);
    assert.equal(a.attestation.nonce, b.attestation.nonce);
    assert.equal(a.sig, b.sig);
    assert.equal(a.log.leaf_index, b.log.leaf_index);
    assert.equal((await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-10", caseRef: CASE_REF })).ok, true);
  });
});

test("Maria's month is registered to the sample notice's case: another reference is refused, and each refusal has words of its own", async () => {
  await withHub(async ({ issuerBase }) => {
    const ask = (/** @type {string} */ caseRef, /** @type {typeof fetch | undefined} */ fetchImpl = undefined) => requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef, fetchImpl });
    assert.equal((await ask(CASE_REF)).ok, true);
    const other = /** @type {any} */ (await ask("JNP-2026-0000001"));
    assert.equal(other.reason, "commitment_not_registered");
    assert.match(other.message, /sample notice/);
    assert.equal((await ask(CASE_REF)).ok, true, "nothing was replaced");
    const staged = (/** @type {number} */ status, /** @type {string} */ error) => /** @type {any} */ (async () => new Response(JSON.stringify({ error }), { status }));
    for (const [status, reason] of /** @type {Array<[number, string]>} */ ([[429, "rebind_rate_limited"], [409, "rebind_limit_reached"]])) {
      const refused = /** @type {any} */ (await ask(CASE_REF, staged(status, reason)));
      assert.equal(refused.reason, reason);
      assert.notEqual(refused.message, "The hub's issuing service refused the request.");
    }
  });
});

test("the case reference never leaves the page: the request carries a fingerprint, not the reference or the salt", async () => {
  await withHub(async ({ issuerBase }) => {
    const { calls, fetchImpl } = spyFetch();
    const result = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF, fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${issuerBase}/issue`);
    assert.equal(calls[0].init.method, "POST");
    const salt = JSON.parse(/** @type {any} */ (result).paste).salt;
    const sent = String(calls[0].init.body);
    assert.deepEqual(Object.keys(JSON.parse(sent)).sort(), ["code", "period", "roster_id", "subject_commitment"]);
    assert.ok(!sent.includes(CASE_REF) && !sent.includes(salt) && !calls[0].url.includes(CASE_REF));
    assert.deepEqual(calls[0].init.credentials, "omit");
  });
});

test("a wrong code, an unknown member and a month with no record give a reason and a plain message, never a bundle", async () => {
  await withHub(async ({ issuerBase }) => {
    const cases = [
      [{ code: "0000" }, "bad_code"],
      [{ rosterId: "nobody-hh" }, "unknown_member"],
      [{ month: "2027-01" }, "no_record_for_period"],
    ];
    for (const [change, reason] of /** @type {Array<[any, string]>} */ (cases)) {
      const result = await requestCertificate({ issuerBase, rosterId: MARIA, code: DEMO_CODES[MARIA], month: "2026-11", caseRef: CASE_REF, ...change });
      assert.equal(result.ok, false);
      assert.equal(/** @type {any} */ (result).reason, reason);
      assert.ok(/** @type {any} */ (result).message.length > 10);
      assert.equal(Object.hasOwn(result, "paste"), false);
    }
  });
});

test("bad input is refused before any request is made", async () => {
  await withHub(async ({ issuerBase }) => {
    const { calls, fetchImpl } = spyFetch();
    const base = { issuerBase, rosterId: MARIA, code: "9917", month: "2026-11", caseRef: CASE_REF, fetchImpl };
    for (const change of [{ caseRef: "" }, { caseRef: "   " }, { caseRef: "x".repeat(200) }, { month: "2026-13" }, { month: "november" }, { rosterId: "a b" }, { rosterId: "" }, { code: "" }, { code: "12 34" }]) {
      const result = await requestCertificate({ ...base, ...change });
      assert.equal(result.ok, false, JSON.stringify(change));
      assert.equal(/** @type {any} */ (result).reason, "bad_input", JSON.stringify(change));
    }
    assert.equal(calls.length, 0);
  });
});

test("an unreachable or hostile issuer gives a reason, not a thrown error", async () => {
  const down = /** @type {any} */ (async () => {
    throw new TypeError("fetch failed");
  });
  assert.equal(/** @type {any} */ (await requestCertificate({ issuerBase: "http://127.0.0.1:1/helping-hands", rosterId: MARIA, code: "9917", month: "2026-11", caseRef: CASE_REF, fetchImpl: down })).reason, "unreachable");
  const junk = /** @type {any} */ (async () => new Response("<html>", { status: 200 }));
  assert.equal(/** @type {any} */ (await requestCertificate({ issuerBase: "http://127.0.0.1:1/helping-hands", rosterId: MARIA, code: "9917", month: "2026-11", caseRef: CASE_REF, fetchImpl: junk })).reason, "bad_reply");
});

test("the form wires the page: submit fills the paste box and the status, and a failure clears the box", async () => {
  await withHub(async ({ issuerBase }) => {
    const ids = ["certificate-form", "member-id", "member-code", "member-month", "case-ref", "certificate-output", "certificate-status", "copy-certificate"];
    const els = Object.fromEntries(ids.map((id) => [id, new StubElement(id === "certificate-output" ? "textarea" : "input")]));
    for (const id of ids) {
      document.provide(`#${id}`, [els[id]]);
    }
    els["member-id"].value = MARIA;
    els["member-code"].value = DEMO_CODES[MARIA];
    els["member-month"].value = "2026-11";
    els["case-ref"].value = CASE_REF;
    CertificateForm.attach({ issuerBase });
    await els["certificate-form"].dispatch("submit", {});
    await CertificateForm.lastRun;
    const pasted = JSON.parse(els["certificate-output"].value);
    assert.equal(pasted.format, "ohl-paste/v1");
    assert.match(els["certificate-status"].textContent, /Copy it, then paste it into Hours Wallet/);
    els["member-code"].value = "0000";
    await els["certificate-form"].dispatch("submit", {});
    await CertificateForm.lastRun;
    assert.equal(els["certificate-output"].value, "");
    assert.match(els["certificate-status"].textContent, /code/i);
  });
});

test("index.html has every id the script uses, one script for the assistant and one for the form, and no inline script", async () => {
  const page = await readText("index.html");
  for (const id of ["certificate-form", "member-id", "member-code", "member-month", "case-ref", "certificate-output", "certificate-status", "copy-certificate", "assistant-status", "agent-app"]) {
    assert.ok(page.includes(`id="${id}"`), id);
  }
  assert.deepEqual([...page.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="site.js">', '<script type="module" src="hub.js">']);
  assert.doesNotMatch(page, /<script>[^<]/);
  assert.match(page, /label for="case-ref"/);
});
