// Every action this site registers, and the facts behind it.
// Run: node --test "tests/*.test.mjs"   (from sites/tri-river-food)
import assert from "node:assert/strict";
import test from "node:test";

import { dispatchToolCall } from "../runtime/runner.js";
import { ScriptedModel } from "./scripted_model.mjs";
import { BASE, READ_ACTION, loadNetwork, makeRegistry, readJson, runAction, runnerContext, websiteTool, approve } from "./site_harness.mjs";

const { getPantryInfo, PANTRIES, PANTRY_IDS } = await import("../pantries.js");

test("agentTools lists exactly the registered actions, and each is a local-only read", async () => {
  const manifest = await readJson("agent-manifest.json");
  const registry = await makeRegistry();
  const entries = registry.catalog({ base: BASE, network: "tri_river_food" });
  assert.deepEqual(manifest.actions.agentTools, [READ_ACTION]);
  assert.deepEqual(entries.map((entry) => entry.name), [READ_ACTION]);
  for (const entry of entries) {
    assert.equal(entry.effect, "read", `${entry.name} must not write: this site has no writes`);
    assert.equal(entry.availability, "local-only");
    assert.ok(!JSON.stringify([entry.description, entry.inputSchema]).includes("TODO"));
    for (const [key, property] of Object.entries(entry.inputSchema.properties)) {
      assert.ok(property.description, `argument ${key} needs a description for the model`);
    }
    assert.equal(entry.inputSchema.additionalProperties, false);
  }
});

test("the read action with no argument returns the network and both member sites", async () => {
  const registry = await makeRegistry();
  const receipt = await runAction(registry, READ_ACTION, {});
  assert.equal(receipt.status, "succeeded");
  const result = receipt.result;
  assert.equal(result.ok, true);
  assert.equal(result.network.name, "Tri-River Food Network");
  assert.equal(result.network.phone, "555-0100");
  assert.equal(result.network.pageUrl, `${BASE}/`);
  assert.equal(result.network.networkName, "tri_river_food");
  assert.deepEqual(result.pantries.map((p) => p.id), PANTRY_IDS);
  assert.match(result.fictional, /fictional/i);
  assert.ok(result.hoursConfirmation.steps.length >= 5);
  assert.match(result.hoursConfirmation.limits.join(" "), /cannot issue, look up, check or change anyone's hours/);
});

test("each member site comes back whole, with absolute page links", async () => {
  const registry = await makeRegistry();
  for (const id of PANTRY_IDS) {
    const { result } = await runAction(registry, READ_ACTION, { pantry: id });
    assert.equal(result.pantries.length, 1);
    const [pantry] = result.pantries;
    const source = PANTRIES[id];
    assert.equal(pantry.name, source.name);
    assert.equal(pantry.pageUrl, `${BASE}/${id}/`);
    assert.equal(pantry.networkName, source.networkName);
    assert.equal(pantry.ein, source.ein);
    assert.deepEqual(pantry.coordinator, source.contact);
    assert.deepEqual(pantry.shifts, source.shifts);
    assert.deepEqual(pantry.volunteerRules, source.volunteerRules);
    assert.deepEqual(pantry.declaredCapacityHours, source.declaredCapacityHours);
    assert.match(pantry.coordinator.phone, /^555-01\d\d$/);
    assert.match(pantry.ein, /^99-\d{7}$/);
  }
});

test("Northgate and Riverside differ where the page says they do", async () => {
  const registry = await makeRegistry();
  const ng = (await runAction(registry, READ_ACTION, { pantry: "northgate" })).result.pantries[0];
  const rk = (await runAction(registry, READ_ACTION, { pantry: "riverside" })).result.pantries[0];
  assert.deepEqual(ng.shifts.filter((s) => s.day === "Saturday").map((s) => s.id), ["ng-sat-choice", "ng-sat-restock"]);
  assert.deepEqual(rk.shifts.map((s) => s.day), ["Monday", "Wednesday", "Friday", "Sunday"]);
  assert.notEqual(ng.ein, rk.ein);
  assert.notEqual(ng.coordinator.phone, rk.coordinator.phone);
});

test("every shift has a unique id, a valid time range and a positive head count", () => {
  const ids = new Set();
  for (const pantry of Object.values(PANTRIES)) {
    assert.ok(pantry.shifts.length >= 3);
    for (const shift of pantry.shifts) {
      assert.ok(!ids.has(shift.id), shift.id);
      ids.add(shift.id);
      assert.match(shift.start, /^([01]\d|2[0-3]):[0-5]\d$/);
      assert.match(shift.end, /^([01]\d|2[0-3]):[0-5]\d$/);
      assert.ok(shift.start < shift.end, `${shift.id} ends before it starts`);
      assert.ok(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].includes(shift.day));
      assert.ok(Number.isInteger(shift.volunteersNeeded) && shift.volunteersNeeded > 0);
      assert.ok(shift.role.length > 3);
    }
  }
});

test("an unknown pantry is refused by returning, and the runtime's schema refuses it first", async () => {
  assert.deepEqual(getPantryInfo({ pantry: "elsewhere" }), {
    ok: false,
    reason: "Unknown pantry. Use one of: northgate, riverside, or leave it out for all of them.",
    field: "pantry",
  });
  assert.equal(getPantryInfo({ pantry: 7 }).ok, false);
  assert.equal(getPantryInfo({ pantry: "__proto__" }).ok, false);
  assert.equal(getPantryInfo({ pantry: "constructor" }).ok, false);

  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), approve);
  const entry = await websiteTool(loaded, ctx, READ_ACTION);
  await assert.rejects(dispatchToolCall(ctx, entry, { pantry: "elsewhere" }, null, []), /Invalid arguments/);
  await assert.rejects(dispatchToolCall(ctx, entry, { pantry: "northgate", extra: 1 }, null, []), /Invalid arguments|Unexpected arguments/);
});

test("reading changes nothing on the page and hands out copies, never the live data", async () => {
  const registry = await makeRegistry();
  const before = document.snapshot();
  const first = (await runAction(registry, READ_ACTION, {})).result;
  const pristine = JSON.stringify(first);
  first.pantries[0].shifts.length = 0;
  first.pantries[0].coordinator.phone = "tampered";
  first.hoursConfirmation.steps.length = 0;
  first.network.phone = "tampered";
  const second = (await runAction(registry, READ_ACTION, {})).result;
  assert.equal(JSON.stringify(second), pristine, "a caller changed the site's own data");
  assert.deepEqual(document.snapshot(), before);
  assert.equal(PANTRIES.northgate.shifts.length, 4);
  assert.ok(Object.isFrozen(PANTRIES));
});

test("the answer holds no volunteer's name, roster id, code or hours", async () => {
  const registry = await makeRegistry();
  const text = JSON.stringify((await runAction(registry, READ_ACTION, {})).result);
  assert.ok(!/maria|alvarez|jordan|okafor|petrov/i.test(text), "a volunteer's name is in the answer");
  // The months in declaredCapacityHours and the 555 phone numbers are fine; a bare four-digit number would look like a code.
  assert.ok(!/\b\d{4}\b/.test(text.replace(/20\d\d-\d\d/g, "").replace(/555-\d{4}/g, "").replaceAll(BASE, "")), "a four-digit number (a code?) is in the answer");
  assert.ok(text.length < 20_000, "the answer is large for a model to read each turn");
});

test("the front agent reads the facts through the website tool with a scripted model", async (t) => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const model = new ScriptedModel([
    { tool: `website_${READ_ACTION}`, arguments: { pantry: "riverside" } },
    { text: "Riverside Community Kitchen cooks and serves hot meals." },
  ]);
  const { runAgent } = await import("../runtime/runner.js");
  const ctx = runnerContext(loaded, registry, model, approve);
  const result = await runAgent(ctx, ctx.frontMan, "What does Riverside do?", null, []);
  assert.ok(model.toolNames(0).includes(`website_${READ_ACTION}`));
  const toolResult = model.toolResults(1)[0];
  assert.equal(toolResult.status, "succeeded");
  assert.equal(toolResult.result.pantries[0].id, "riverside");
  assert.match(result.text, /Riverside/);
  t.diagnostic(`Each model call sends ${model.calls[0].messages[0].content.length} characters of system prompt and ${JSON.stringify(model.calls[0].tools).length} of tool definitions.`);
});

test("with no confirmation callback the read tool is still offered, because it needs none", async () => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), undefined);
  assert.ok(await websiteTool(loaded, ctx, READ_ACTION));
});
