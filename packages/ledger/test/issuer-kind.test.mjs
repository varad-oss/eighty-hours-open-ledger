// Ruling 14: a pinned issuer may attest only the kind it is pinned for, and the relying party says which.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyBundle } from "../src/verify.js";
import { describeVerdict, reasonCopy } from "../src/verdict-view.js";
import { buildWorld } from "./helpers/world.mjs";

const world = await buildWorld();
const get = (verdict, id) => verdict.checks.find((c) => c.id === id);
const EXEMPTION = { kind: "exemption", activity_type: "exemption", hours: undefined, exemption_category: "medically_frail", valid_until: "2027-03-31", period: { start: "2026-11-01", end: "2026-11-15" } };

test("an hours issuer that signs an exemption fails the binding check with its own reason, and nothing passes by waiver", async () => {
  const forged = await world.bundle("northgate", { claim: EXEMPTION });
  const verdict = await verifyBundle(forged, world.ctx({ issuerKind: () => "hours" }));
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.checks.map((c) => c.id), ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"]);
  assert.equal(get(verdict, "signature").ok, true);
  assert.equal(get(verdict, "binding").ok, false);
  assert.match(get(verdict, "binding").reason, /issuer_kind_mismatch/);
  // The capacity checks are not waived as "n/a_exemption": they are skipped behind the failed binding.
  assert.equal(get(verdict, "capacity_issuer").reason, "skipped:binding");
});

test("an exemption issuer that signs hours fails the binding check the same way", async () => {
  const hours = await world.bundle("northgate");
  const verdict = await verifyBundle(hours, world.ctx({ issuerKind: () => "exemption" }));
  assert.equal(verdict.ok, false);
  assert.match(get(verdict, "binding").reason, /issuer_kind_mismatch/);
});

test("the right kind in either direction passes", async () => {
  assert.equal((await verifyBundle(await world.bundle("northgate"), world.ctx({ issuerKind: () => "hours" }))).ok, true);
  assert.equal((await verifyBundle(await world.bundle("northgate", { claim: EXEMPTION }), world.ctx({ issuerKind: () => "exemption" }))).ok, true);
});

test("the hook is asked about the attestation's own origin and network, never about the bundle's kind", async () => {
  const asked = [];
  const b = await world.bundle("northgate");
  await verifyBundle(b, world.ctx({ issuerKind: (...args) => { asked.push(args); return "hours"; } }));
  assert.deepEqual(asked, [[b.attestation.issuer_origin, b.attestation.issuer_network]]);
});

test("a missing, unknown, throwing or junk hook fails closed", async () => {
  const b = await world.bundle("northgate");
  const noHook = world.ctx();
  delete noHook.issuerKind;
  const cases = [noHook, world.ctx({ issuerKind: () => null }), world.ctx({ issuerKind: () => undefined }), world.ctx({ issuerKind: () => "both" }), world.ctx({ issuerKind: () => ({ kind: "hours" }) }), world.ctx({ issuerKind: () => { throw new Error("down"); } }), world.ctx({ issuerKind: async () => { throw new Error("down"); } }), world.ctx({ issuerKind: "hours" }), world.ctx({ issuerKind: () => "HOURS" })];
  for (const ctx of cases) {
    const verdict = await verifyBundle(b, ctx);
    assert.equal(verdict.ok, false);
    assert.equal(get(verdict, "binding").ok, false);
    assert.match(get(verdict, "binding").reason, /issuer_kind_unavailable/);
  }
});

test("the new reasons have fixed copy and the view stays red", async () => {
  for (const token of ["issuer_kind_mismatch", "issuer_kind_unavailable"]) {
    const [line, ...more] = reasonCopy(token);
    assert.equal(more.length, 0);
    assert.notEqual(line, reasonCopy("never-seen-token")[0], token);
  }
  const verdict = await verifyBundle(await world.bundle("northgate", { claim: EXEMPTION }), world.ctx({ issuerKind: () => "hours" }));
  const view = describeVerdict(verdict, "match");
  assert.equal(view.state, "fail");
  assert.ok(view.rows.find((r) => r.id === "binding").notes.some((n) => /kind of statement/i.test(n)));
});
