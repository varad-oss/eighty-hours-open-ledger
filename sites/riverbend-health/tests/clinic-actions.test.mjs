// The site's one action and the facts behind it. Run: node --test "tests/*.test.mjs" (from sites/riverbend-health)
import assert from "node:assert/strict";
import test from "node:test";

import { dispatchToolCall } from "../runtime/runner.js";
import { ScriptedModel } from "./scripted_model.mjs";
import { BASE, READ_ACTION, bundleCategories, loadNetwork, makeRegistry, readIssuerConfig, readJson, runAction, runnerContext, websiteTool, approve } from "./site_harness.mjs";

const { getClinicInfo, CLINIC, EXEMPTION_CATEGORIES, EXEMPTION_CONFIRMATION } = await import("../clinic.js");

test("agentTools lists exactly the registered actions, and the one action is a local-only read with no arguments", async () => {
  const manifest = await readJson("agent-manifest.json");
  const registry = await makeRegistry();
  const entries = registry.catalog({ base: BASE, network: "riverbend_health" });
  assert.deepEqual(manifest.actions.agentTools, [READ_ACTION]);
  assert.deepEqual(entries.map((entry) => entry.name), [READ_ACTION]);
  const [entry] = entries;
  assert.equal(entry.effect, "read", "this site has no writes");
  assert.equal(entry.availability, "local-only");
  assert.equal(entry.inputSchema.additionalProperties, false);
  assert.deepEqual(entry.inputSchema.properties, {});
  assert.ok(!JSON.stringify([entry.description, entry.inputSchema]).includes("TODO"));
});

test("the action's description says what it holds and what it cannot do", async () => {
  const registry = await makeRegistry();
  const [entry] = registry.catalog({ base: BASE, network: "riverbend_health" });
  assert.match(entry.description, /holds no one's record, diagnosis, name or exemption and cannot issue or look up any/);
});

test("the read action returns the clinic, the exemption rules and an absolute page link", async () => {
  const registry = await makeRegistry();
  const receipt = await runAction(registry, READ_ACTION, {});
  assert.equal(receipt.status, "succeeded");
  const { result } = receipt;
  assert.equal(result.ok, true);
  assert.match(result.fictional, /fictional/i);
  assert.equal(result.clinic.name, "Riverbend Community Health");
  assert.equal(result.clinic.networkName, "riverbend_health");
  assert.equal(result.clinic.ein, CLINIC.ein);
  assert.match(result.clinic.ein, /^99-\d{7}$/);
  assert.match(result.clinic.frontDesk.phone, /^555-01\d\d$/);
  assert.equal(result.clinic.pageUrl, `${BASE}/`);
  assert.equal(result.clinic.promise, "We confirm a category, never your diagnosis.");
  assert.deepEqual(result.exemptions.categories, EXEMPTION_CATEGORIES);
  assert.deepEqual(result.exemptions.howItWorks, EXEMPTION_CONFIRMATION.steps);
  assert.deepEqual(result.exemptions.neverShared, EXEMPTION_CONFIRMATION.neverShared);
  assert.match(result.exemptions.limits.join(" "), /cannot issue, look up, check or reveal anyone's exemption, record or diagnosis/);
});

test("the exemption categories are exactly the state's, in the state's order", async () => {
  assert.deepEqual(EXEMPTION_CATEGORIES.map((c) => c.id), await bundleCategories());
  assert.ok(EXEMPTION_CATEGORIES.some((c) => c.clinicConfirms) && EXEMPTION_CATEGORIES.some((c) => !c.clinicConfirms));
  // Whatever the roster uses must be a category this clinic says it confirms.
  const confirms = new Set(EXEMPTION_CATEGORIES.filter((c) => c.clinicConfirms).map((c) => c.id));
  for (const member of Object.values((await readIssuerConfig()).roster)) {
    if (member.exemption) {
      assert.ok(confirms.has(member.exemption.category), member.exemption.category);
    }
  }
});

test("arguments are refused by returning, and the runtime's schema refuses them first", async () => {
  assert.deepEqual(getClinicInfo({ patient: "anyone" }), { ok: false, reason: "This action takes no arguments." });
  assert.equal(getClinicInfo([]).ok, false);
  assert.equal(getClinicInfo(null).ok, false);
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), approve);
  const entry = await websiteTool(loaded, ctx, READ_ACTION);
  await assert.rejects(dispatchToolCall(ctx, entry, { patient: "anyone" }, null, []), /Invalid arguments|Unexpected arguments/);
});

test("reading changes nothing on the page and hands out copies, never the live data", async () => {
  const registry = await makeRegistry();
  const before = document.snapshot();
  const first = (await runAction(registry, READ_ACTION, {})).result;
  const pristine = JSON.stringify(first);
  first.clinic.frontDesk.phone = "tampered";
  first.clinic.frontDeskHours.length = 0;
  first.exemptions.categories.length = 0;
  first.exemptions.howItWorks.length = 0;
  const second = (await runAction(registry, READ_ACTION, {})).result;
  assert.equal(JSON.stringify(second), pristine, "a caller changed the site's own data");
  assert.deepEqual(document.snapshot(), before);
  assert.ok(Object.isFrozen(CLINIC) && Object.isFrozen(EXEMPTION_CATEGORIES) && Object.isFrozen(EXEMPTION_CONFIRMATION));
  assert.equal(EXEMPTION_CATEGORIES.length, 5);
});

test("the answer holds no patient's name, roster id, code, note or exemption", async () => {
  const registry = await makeRegistry();
  const text = JSON.stringify((await runAction(registry, READ_ACTION, {})).result);
  const config = await readIssuerConfig();
  for (const [id, member] of Object.entries(config.roster)) {
    assert.ok(!text.includes(id), `the answer holds the roster id ${id}`);
    for (const part of id.split("-").slice(0, -1)) {
      assert.ok(!new RegExp(`\\b${part}\\b`, "i").test(text), `the answer names ${part}`);
    }
    if (member.private_note) {
      assert.ok(!text.includes(member.private_note), "a private note is in the answer");
    }
  }
  assert.ok(!/\b(5139|6402)\b/.test(text), "a demo code is in the answer");
  assert.ok(!/\b\d{4}\b/.test(text.replace(/555-\d{4}/g, "").replaceAll(BASE, "")), "a four-digit number (a code?) is in the answer");
  assert.ok(text.length < 12_000, "the answer is large for a model to read each turn");
});

test("the front agent reads the facts through the website tool with a scripted model", async () => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const model = new ScriptedModel([
    { tool: `website_${READ_ACTION}`, arguments: {} },
    { text: "The clinic confirms a category, never your diagnosis." },
  ]);
  const { runAgent } = await import("../runtime/runner.js");
  const ctx = runnerContext(loaded, registry, model, approve);
  const result = await runAgent(ctx, ctx.frontMan, "What does the clinic share?", null, []);
  assert.ok(model.toolNames(0).includes(`website_${READ_ACTION}`));
  const toolResult = model.toolResults(1)[0];
  assert.equal(toolResult.status, "succeeded");
  assert.equal(toolResult.result.clinic.networkName, "riverbend_health");
  assert.match(result.text, /category, never your diagnosis/);
});

test("with no confirmation callback the read tool is still offered, because it needs none", async () => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), undefined);
  assert.ok(await websiteTool(loaded, ctx, READ_ACTION));
});
