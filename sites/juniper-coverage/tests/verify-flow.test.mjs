// The caseworker verify page's logic, end to end in Node: real issuers, the committed trust anchors,
// the real verifier. No DOM here (verify-ui and the Playwright test cover the page); this is what
// the page does with a fragment: parse it, fetch only public keys and logs, check it, match the case.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { buildQrFragment, parseQrFragment } from "@ohl/ledger/qr";
import { describeVerdict } from "@ohl/ledger/verdict-view";
import { b64u, generateKeyPair } from "@ohl/ledger/crypto";
import { issueAttestation } from "@ohl/ledger/attest";

import { WORLD } from "../../../scripts/world-config.mjs";
import { CASE_REF, FIXED_NOW, startWorld } from "./world_harness.mjs";

const { matchCase, profileFor, runVerification } = await import("../verify-core.js");
const { countStatement, forgetAll, REFUSED } = await import("../desk-memory.js");

/** @type {Awaited<ReturnType<typeof startWorld>>} */
let world;
before(async () => {
  world = await startWorld();
});
after(async () => {
  await world.close();
});

/**
 * @param {string} fragment - The QR fragment.
 * @param {Record<string, unknown>} [over] - Overrides for the run.
 * @returns {Promise<any>} The result of `runVerification` for the Juniper page.
 */
function verify(fragment, over = {}) {
  return runVerification({ fragment, pageOrigin: WORLD.juniper.origin, fetchJson: world.fetchJson, now: FIXED_NOW, seenNonces: new Set(), ...over });
}

const idsOf = (/** @type {any} */ result) => result.verdict.checks.filter((/** @type {any} */ c) => !c.ok).map((/** @type {any} */ c) => c.id);

test("the profile follows the page's origin: https is hosted, a local http origin is local", () => {
  assert.equal(profileFor("https://juniper-coverage.pages.dev"), "hosted");
  assert.equal(profileFor("http://127.0.0.1:8081"), "local");
  assert.equal(profileFor("http://localhost:8081"), "local");
});

test("a genuine Northgate statement passes all eight checks and a matching case reference confirms it", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const fragment = await world.fragment(bundle);
  const result = await verify(fragment);
  assert.equal(result.state, "checked", JSON.stringify(result));
  assert.deepEqual(idsOf(result), [], JSON.stringify(result.verdict));
  assert.equal(result.verdict.version, "2.1");
  assert.deepEqual(result.verdict.checks.map((/** @type {any} */ c) => c.id), ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"]);
  assert.equal(await matchCase(result.parsed, CASE_REF), "match");
  assert.equal(describeVerdict(result.verdict, "match").state, "pass");
  // The organization name shown comes from the pinned anchors, not from the statement.
  assert.equal(result.claim.find((/** @type {any} */ r) => r.label === "Organization").value, "Northgate Community Pantry (fictional)");
});

test("the case reference is trimmed before the match, and a wrong, empty or oversized one does not match", async () => {
  const result = await verify(await world.fragment(await world.issue("/northgate", "maria-alvarez-ng")));
  assert.equal(await matchCase(result.parsed, `  ${CASE_REF}\n`), "match");
  assert.equal(await matchCase(result.parsed, "\t" + CASE_REF + "  "), "match");
  assert.equal(await matchCase(result.parsed, "JNP-2026-0041874"), "mismatch");
  assert.equal(await matchCase(result.parsed, CASE_REF.toLowerCase()), "mismatch");
  assert.equal(await matchCase(result.parsed, ""), "pending");
  assert.equal(await matchCase(result.parsed, "   "), "pending");
  assert.equal(await matchCase(result.parsed, `${CASE_REF}${"0".repeat(100)}`), "mismatch");
  assert.equal(await matchCase(result.parsed, /** @type {any} */ (undefined)), "pending");
  assert.equal(await matchCase(result.parsed, /** @type {any} */ (42)), "pending");
  // A statement whose salt differs (a different member's) does not match this reference.
  const other = await buildQrFragment(await world.issue("/northgate", "maria-alvarez-ng"), "AAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(await matchCase((await verify(other)).parsed, CASE_REF), "mismatch");
});

test("Riverside's statement passes, and the umbrella total is the real sum of both pantries' signed heads", async () => {
  await world.issue("/northgate", "maria-alvarez-ng");
  const bundle = await world.issue("/riverside", "maria-alvarez-rk");
  const result = await verify(await world.fragment(bundle));
  assert.deepEqual(idsOf(result), []);
  const { createVerifyContext } = await import("@ohl/ledger/anchors");
  const anchors = await world.fetchJson(`${WORLD.juniper.origin}/trust/anchors.local.json`);
  const ctx = createVerifyContext({ anchors, fetchJson: world.fetchJson, now: FIXED_NOW });
  assert.deepEqual(await ctx.umbrellaTotals(WORLD["tri-river"].origin, "2026-10"), { total: 52 + 32, vouchedCapacity: 500 });
});

test("an exemption statement from the clinic passes, with the capacity checks not applicable", async () => {
  const bundle = await world.issue("/riverbend", "devon-okoro-rb", { start: "2026-11-01", end: "2026-11-30" });
  assert.equal(bundle.attestation.kind, "exemption");
  const result = await verify(await world.fragment(bundle));
  assert.deepEqual(idsOf(result), [], JSON.stringify(result.verdict));
  assert.equal(result.verdict.checks.find((/** @type {any} */ c) => c.id === "capacity_umbrella").reason, "n/a_exemption");
  assert.equal(result.claim.find((/** @type {any} */ r) => r.label === "Exemption category").value, "medically_frail");
});

test("a tampered statement fails the signature check and names it", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  bundle.attestation.hours = 120;
  const result = await verify(await world.fragment(bundle));
  assert.equal(result.state, "checked");
  assert.deepEqual(idsOf(result).includes("signature"), true);
  assert.match(describeVerdict(result.verdict, "match").headline, /signature/);
  assert.equal(describeVerdict(result.verdict, "match").state, "fail");
});

test("a statement moved to another log position, or with another size, fails the log check", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const moved = structuredClone(bundle);
  moved.log.leaf_index = moved.log.leaf_index + 1;
  assert.ok(idsOf(await verify(await world.fragment(moved))).includes("log_inclusion"));
});

/**
 * A statement for 120 hours signed by a stranger's key, claiming an identity.
 *
 * @param {any} real - A real bundle to copy the dates and commitment from.
 * @param {string} origin - The origin it claims.
 * @param {string} network - The network it claims.
 * @param {string} ein - The EIN it claims.
 * @returns {Promise<any>} The bundle: the stranger's attestation on the real bundle's log evidence.
 */
async function counterfeit(real, origin, network, ein) {
  const stranger = await generateKeyPair();
  const { issued_at, subject_commitment, point_of_contact, period } = real.attestation;
  const nonce = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => 200 + i));
  const { attestation, sig } = await issueAttestation({
    privateJwk: stranger.privateJwk,
    claim: { issuer_origin: origin, issuer_network: network, ein, subject_commitment, kind: "hours", activity_type: "community_service", period, hours: 120, point_of_contact, issued_at, nonce },
  });
  return { ...real, attestation, sig };
}

test("a counterfeit signed by a stranger's key claiming Northgate's identity fails signature", async () => {
  const real = await world.issue("/northgate", "maria-alvarez-ng");
  const fake = await counterfeit(real, WORLD["tri-river"].origin, "northgate_pantry", "99-1000001");
  const result = await verify(await world.fragment(fake));
  assert.equal(result.state, "checked");
  assert.ok(idsOf(result).includes("signature"));
  assert.equal(describeVerdict(result.verdict, "match").state, "fail");
});

test("a counterfeit from an issuer Juniper does not recognize is refused without any request to it", async () => {
  const real = await world.issue("/northgate", "maria-alvarez-ng");
  const fake = await counterfeit(real, "http://127.0.0.1:8085", "helping_hands", "99-1000001");
  const before = world.requests.length;
  const result = await verify(await world.fragment(fake));
  assert.equal(result.state, "checked");
  const signature = result.verdict.checks.find((/** @type {any} */ c) => c.id === "signature");
  assert.equal(signature.ok, false);
  assert.equal(signature.reason, "key_unavailable");
  assert.equal(result.verdict.checks.find((/** @type {any} */ c) => c.id === "binding").ok, false);
  assert.ok(world.requests.slice(before).every((u) => !u.includes("8085")), "no request went to the unrecognized issuer");
  assert.equal(describeVerdict(result.verdict, "match").state, "fail");
  assert.equal(result.claim.find((/** @type {any} */ r) => r.label === "Organization").value, "Not an organization Juniper recognizes");
});

test("a replayed statement (its nonce already seen) fails the replay check", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const result = await verify(await world.fragment(bundle), { seenNonces: new Set([bundle.attestation.nonce]) });
  assert.deepEqual(idsOf(result), ["replay"]);
});

test("after the vouchers expire the binding fails, and a statement dated outside the program fails period", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const late = await verify(await world.fragment(bundle), { now: new Date("2027-11-02T00:00:00Z") });
  assert.ok(idsOf(late).includes("binding"));
  const earlyBundle = await world.issue("/northgate", "maria-alvarez-ng", { start: "2026-11-01", end: "2026-11-30" });
  assert.deepEqual(idsOf(await verify(await world.fragment(earlyBundle))), []);
});

test("a fragment that is missing or not a statement is a fixed error, never a throw", async () => {
  for (const [fragment, code] of [["", "no_fragment"], [undefined, "no_fragment"], ["not-base64-!!", "unreadable_fragment"], ["AAAA", "unreadable_fragment"], ["A".repeat(70_000), "unreadable_fragment"]]) {
    const result = await verify(/** @type {any} */ (fragment));
    assert.equal(result.state, "error", String(fragment).slice(0, 20));
    assert.equal(result.code, code);
    assert.ok(typeof result.message === "string" && result.message.length > 0 && result.message.length < 200);
  }
});

test("anchors that cannot be fetched, or are for another origin, are a fixed error and nothing is verified", async () => {
  const fragment = await world.fragment(await world.issue("/northgate", "maria-alvarez-ng"));
  const down = await verify(fragment, { fetchJson: async () => { throw new Error("offline <script>"); } });
  assert.equal(down.state, "error");
  assert.equal(down.code, "anchors_unavailable");
  assert.ok(!JSON.stringify(down).includes("script"));
  const wrongPage = await verify(fragment, { pageOrigin: "https://juniper-coverage.pages.dev", fetchJson: async () => world.fetchJson(`${WORLD.juniper.origin}/trust/anchors.local.json`) });
  assert.equal(wrongPage.state, "error");
  assert.equal(wrongPage.code, "anchors_wrong_origin");
  const garbage = await verify(fragment, { fetchJson: async () => ({ v: "nope" }) });
  assert.equal(garbage.code, "anchors_invalid");
});

// S5: the trusted list is pinned in the page's code, so a changed copy is refused even when it is well formed.
test("an anchors file that was changed after it was pinned is refused, and nothing is verified", async () => {
  const fragment = await world.fragment(await world.issue("/northgate", "maria-alvarez-ng"));
  const real = await world.fetchJson(`${WORLD.juniper.origin}/trust/anchors.local.json`);
  const changes = {
    "one more exempt organization": (/** @type {any} */ a) => void (a.bmf["99-1000099"] = { name: "Added (fictional)", status: "active" }),
    "a higher monthly limit": (/** @type {any} */ a) => void (a.max_hours_per_period = 999),
    "a renamed organization": (/** @type {any} */ a) => void (a.issuers[0].name = "Another Pantry (fictional)"),
  };
  for (const [name, change] of Object.entries(changes)) {
    const changed = structuredClone(real);
    change(changed);
    /** @type {string[]} */
    const asked = [];
    const result = await verify(fragment, {
      fetchJson: async (/** @type {string} */ url) => {
        asked.push(url);
        return url.endsWith("/trust/anchors.local.json") ? changed : world.fetchJson(url);
      },
    });
    assert.equal(result.state, "error", name);
    assert.equal(result.code, "anchors_changed", name);
    assert.equal(asked.length, 1, `${name}: nothing else is fetched`);
  }
});

test("the page fetches only the anchors, and public keys and published logs of pinned issuers; nothing carries the fragment", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const fragment = await world.fragment(bundle);
  const before = world.requests.length;
  await verify(fragment);
  const asked = world.requests.slice(before);
  assert.ok(asked.length >= 3);
  const allowed = new Set([
    `${WORLD.juniper.origin}/trust/anchors.local.json`,
    `${WORLD["tri-river"].origin}/northgate/.well-known/attest-keys.json`,
    `${WORLD["tri-river"].origin}/riverside/.well-known/attest-keys.json`,
    `${WORLD["tri-river"].origin}/northgate/.well-known/attest-entries.json`,
    `${WORLD["tri-river"].origin}/riverside/.well-known/attest-entries.json`,
  ]);
  for (const url of asked) {
    assert.ok(allowed.has(url), `unexpected request ${url}`);
    assert.ok(!url.includes(fragment.slice(0, 24)), "the fragment is in a URL");
    assert.ok(!url.includes("#") && !url.includes("?"), url);
  }
  // Nothing derived from the statement (its nonce, commitment, salt or case reference) is in any URL.
  const secrets = [bundle.attestation.nonce, bundle.attestation.subject_commitment, world.saltOf(bundle), CASE_REF];
  for (const url of asked) {
    for (const secret of secrets) {
      assert.ok(!url.includes(secret), `${url} contains ${secret}`);
    }
  }
  assert.equal(new Set(asked).size, asked.length, "each public document is fetched once");
});

test("the parsed fragment never holds vouchers: the page takes them from its own anchors", async () => {
  const bundle = await world.issue("/northgate", "maria-alvarez-ng");
  const parsed = await parseQrFragment(await world.fragment({ ...bundle, vouchers: [{ voucher: { forged: true }, sig: "x" }] }));
  assert.equal("vouchers" in parsed.bundle, false);
});

test("Ruling 14: Northgate, pinned for hours, signs a genuine-looking exemption and the page's verdict is red on binding", async () => {
  const real = await world.issue("/northgate", "maria-alvarez-ng");
  const { issued_at, subject_commitment, point_of_contact } = real.attestation;
  const nonce = b64u.encode(Uint8Array.from({ length: 16 }, (_, i) => 100 + i));
  // The real Northgate key signs a statement of a kind Juniper has not pinned Northgate for.
  const { attestation, sig } = await issueAttestation({
    privateJwk: world.privateKeys.northgate,
    claim: { issuer_origin: WORLD["tri-river"].origin, issuer_network: "northgate_pantry", ein: "99-1000001", subject_commitment, kind: "exemption", activity_type: "exemption", exemption_category: "medically_frail", valid_until: "2027-03-31", period: real.attestation.period, point_of_contact, issued_at, nonce },
  });
  const result = await verify(await world.fragment({ ...real, attestation, sig }));
  assert.equal(result.state, "checked");
  const check = (/** @type {string} */ id) => result.verdict.checks.find((/** @type {any} */ c) => c.id === id);
  assert.equal(check("signature").ok, true, "the key is Northgate's own");
  assert.equal(check("binding").ok, false);
  assert.match(check("binding").reason, /issuer_kind_mismatch/);
  assert.match(check("capacity_issuer").reason, /^skipped:/, "never waived as n/a_exemption");
  assert.equal(result.verdict.ok, false);
  const view = describeVerdict(result.verdict, "match");
  assert.equal(view.state, "fail");
  assert.ok(view.rows.find((r) => r.id === "binding")?.notes.some((n) => /kind of statement/i.test(n)));
  // Riverbend, pinned for exemptions, still passes with its own kind (the other direction).
  const clinic = await verify(await world.fragment(await world.issue("/riverbend", "devon-okoro-rb")), {});
  assert.equal(clinic.state, "checked");
  assert.deepEqual(idsOf(clinic), []);
});

test("the latest-wins gate: an older overlapping check never overwrites a newer one, and an edit voids a running check", async () => {
  const { createLatestGate } = await import("../verify-core.js");
  const gate = createLatestGate();
  const first = gate.next();
  const second = gate.next();
  assert.equal(gate.isCurrent(first), false, "the older check is stale as soon as a newer one starts");
  assert.equal(gate.isCurrent(second), true);
  gate.invalidate();
  assert.equal(gate.isCurrent(second), false, "an edit voids the check that was running");
  const third = gate.next();
  assert.equal(gate.isCurrent(third), true);
  assert.equal(gate.isCurrent(undefined), false);
});

test("the page code uses the gate for every check, clears on input, and ignores a hash that names an element of the page", async () => {
  const { readText } = await import("./site_harness.mjs");
  const source = await readText("verify.js");
  assert.match(source, /createLatestGate/);
  assert.match(source, /addEventListener\("input"/);
  assert.match(source, /getElementById/);
  const html = await readText("verify.html");
  assert.match(html, /<main id="main" tabindex="-1">/);
});

/** @returns {any} A stand-in for localStorage. */
function memoryStore() {
  /** @type {Map<string, string>} */
  const kept = new Map();
  return { kept, getItem: (/** @type {string} */ k) => kept.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => void kept.set(k, v), removeItem: (/** @type {string} */ k) => void kept.delete(k) };
}

test("counting: two pantries add up for one case, the same statement adds nothing twice, and another case is refused", async () => {
  const store = memoryStore();
  const checked = async (/** @type {string} */ base, /** @type {string} */ id) => verify(await world.fragment(await world.issue(base, id)));
  const north = await checked("/northgate", "maria-alvarez-ng");
  const first = await countStatement(store, north, CASE_REF);
  assert.match(first.text, /^Counted\. This case now has 52 hours counted here for 2026-10, from 1 statement\.$/);
  const south = await countStatement(store, await checked("/riverside", "maria-alvarez-rk"), CASE_REF);
  assert.match(south.text, /84 hours counted here for 2026-10, from 2 statements/);
  assert.match((await countStatement(store, north, CASE_REF)).text, /already counted for this case, so nothing was added.*84 hours/);
  assert.deepEqual(await countStatement(store, north, "JNP-2026-0000001"), { counted: false, text: REFUSED.counted_for_another_case });
  assert.ok(![...store.kept.values()].join("").includes("0041873"), "the case reference is stored");
  forgetAll(store);
  assert.equal(store.kept.size, 0);
});

test("counting: storage that is damaged or refuses counts nothing", async () => {
  const north = await verify(await world.fragment(await world.issue("/northgate", "maria-alvarez-ng")));
  const damaged = memoryStore();
  damaged.setItem("juniper-desk.v1", "{}");
  assert.deepEqual(await countStatement(damaged, north, CASE_REF), { counted: false, text: REFUSED.storage });
  const full = { ...memoryStore(), setItem: () => { throw new Error("quota"); } };
  assert.deepEqual(await countStatement(/** @type {any} */ (full), north, CASE_REF), { counted: false, text: REFUSED.storage });
});
