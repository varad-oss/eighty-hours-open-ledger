// The site's one action and the facts behind it. Run: node --test "tests/*.test.mjs" (from sites/juniper-coverage)
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { dispatchToolCall } from "../runtime/runner.js";
import { ScriptedModel } from "./scripted_model.mjs";
import { BASE, FIXTURE_DIR, READ_ACTION, TOP, approve, loadNetwork, makeRegistry, readJson, runAction, runnerContext, websiteTool } from "./site_harness.mjs";

const coverage = await import("../coverage.js");
const { getCoverageInfo } = coverage;
const bundle = JSON.parse(await readFile(new URL("medicaid-ce-bundle.json", `file://${FIXTURE_DIR}`), "utf8"));
const published = await readJson("rules/medicaid-ce.json");

test("agentTools lists exactly the registered actions, and the one action is a local-only read with no arguments", async () => {
  const manifest = await readJson("agent-manifest.json");
  const registry = await makeRegistry();
  const entries = registry.catalog({ base: BASE, network: TOP });
  assert.deepEqual(manifest.actions.agentTools, [READ_ACTION]);
  assert.deepEqual(entries.map((entry) => entry.name), [READ_ACTION]);
  const [entry] = entries;
  assert.equal(entry.effect, "read", "this site has no writes");
  assert.equal(entry.availability, "local-only");
  assert.equal(entry.inputSchema.additionalProperties, false);
  assert.deepEqual(entry.inputSchema.properties, {});
  assert.ok(!JSON.stringify([entry.description, entry.inputSchema]).includes("TODO"));
  assert.match(entry.description, /holds no one's case, record or exemption and cannot look up, decide or change anyone's eligibility/);
});

test("the read action returns the facts, absolute links and the fictional notice", async () => {
  const registry = await makeRegistry();
  const receipt = await runAction(registry, READ_ACTION, {});
  assert.equal(receipt.status, "succeeded");
  const { result } = receipt;
  assert.equal(result.ok, true);
  assert.match(result.fictional, /fictional/i);
  assert.equal(result.office.name, "Juniper Coverage Office");
  assert.equal(result.office.pageUrl, `${BASE}/`);
  assert.equal(result.medicaid.rulesUrl, `${BASE}/rules/medicaid-ce.json`);
  assert.equal(result.snap.status, "stub");
  assert.equal(result.form.url, `${BASE}/forms/community-engagement-report.html`);
  assert.equal(result.verification.url, `${BASE}/verify.html`);
  assert.deepEqual(result.limits, coverage.LIMITS);
});

test("the facts equal the published Medicaid bundle: hours, activities, exemptions, income alternative and dates", () => {
  assert.equal(coverage.MEDICAID.name, published.name);
  assert.equal(coverage.MEDICAID.version, published.version);
  assert.equal(coverage.MEDICAID.hoursPerMonth, published.requirement_hours_per_month);
  assert.deepEqual(coverage.ACTIVITY_TYPES.map((a) => a.id), published.counted_activity_types);
  assert.deepEqual(coverage.EXEMPTION_CATEGORIES.map((c) => c.id), published.exemption_categories);
  assert.deepEqual({ hourlyRate: coverage.MEDICAID.income.hourlyRate, hours: coverage.MEDICAID.income.hours, monthlyThreshold: coverage.MEDICAID.income.monthlyThreshold }, { hourlyRate: published.income_alternative.hourly_rate, hours: published.income_alternative.multiplier, monthlyThreshold: published.income_alternative.monthly_threshold });
  assert.equal(coverage.MEDICAID.income.hourlyRate * coverage.MEDICAID.income.hours, coverage.MEDICAID.income.monthlyThreshold);
  assert.deepEqual(coverage.MEDICAID.evidence, { selfAttestationAllowedThrough: published.evidence_standard.self_attestation_allowed_through, documentationRequiredFrom: published.evidence_standard.documentation_required_from });
});

test("the published Medicaid bundle is the ledger's fixture (the contract the wallet's tests pin)", async () => {
  const { canonicalize } = await import("@ohl/ledger/canonical");
  assert.equal(canonicalize(published), canonicalize(bundle));
});

test("the verification checks are the verifier's eight ids with fixed labels", async () => {
  const { CHECK_ORDER } = await import("@ohl/ledger/verdict-view");
  assert.deepEqual(coverage.VERIFICATION_CHECKS.map((c) => c.id), [...CHECK_ORDER]);
  assert.ok(coverage.VERIFICATION_CHECKS.every((c) => c.label.length > 0));
});

test("the trusted signers and organizations are exactly the anchors' (the same names, ids and EINs)", async () => {
  for (const profile of ["local", "hosted"]) {
    const anchors = await readJson(`trust/anchors.${profile}.json`);
    assert.deepEqual(coverage.TRUSTED_SIGNERS.map((s) => [s.id, s.name]).sort(), Object.entries(anchors.pinned).map(([id, e]) => [id, /** @type {any} */ (e).name]).sort(), profile);
    assert.deepEqual(coverage.RECOGNIZED_ORGANIZATIONS.map((o) => [o.network, o.name, o.ein]).sort(), anchors.issuers.map((/** @type {any} */ i) => [i.network, i.name, i.ein]).sort(), profile);
  }
});

test("the action refuses arguments, returns fresh data every time and changes nothing", () => {
  assert.deepEqual(getCoverageInfo({ anything: 1 }, `${BASE}/`), { ok: false, reason: "This action takes no arguments." });
  const first = getCoverageInfo({}, `${BASE}/`);
  /** @type {any} */ (first).medicaid.hoursPerMonth = 1;
  /** @type {any} */ (first).trust.signers.pop();
  const second = getCoverageInfo({}, `${BASE}/`);
  assert.equal(/** @type {any} */ (second).medicaid.hoursPerMonth, 80);
  assert.equal(/** @type {any} */ (second).trust.signers.length, 3);
  assert.equal(coverage.TRUSTED_SIGNERS.length, 3);
});

test("the facts hold no case, name, case number, code or SSN, and no 'demo_mode'", () => {
  const text = JSON.stringify(getCoverageInfo({}, `${BASE}/`));
  assert.doesNotMatch(text, /JNP-\d{4}-\d+|maria|alvarez|\bSSN\b|social security|demo_mode|privateJwk/i);
});

test("arguments are refused by returning, and the runtime's schema refuses them first", async () => {
  assert.deepEqual(getCoverageInfo({ caseNumber: "anyone" }, `${BASE}/`), { ok: false, reason: "This action takes no arguments." });
  assert.equal(getCoverageInfo(/** @type {any} */ ([]), `${BASE}/`).ok, false);
  assert.equal(getCoverageInfo(/** @type {any} */ (null), `${BASE}/`).ok, false);
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), approve);
  const entry = await websiteTool(loaded, ctx, READ_ACTION);
  await assert.rejects(dispatchToolCall(ctx, entry, { caseNumber: "anyone" }, null, []), /Invalid arguments|Unexpected arguments/);
});

test("the front agent reads the facts through the website tool with a scripted model", async () => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const model = new ScriptedModel([{ tool: `website_${READ_ACTION}`, arguments: {} }, { text: "The rules are published; your own device runs them." }]);
  const { runAgent } = await import("../runtime/runner.js");
  const ctx = runnerContext(loaded, registry, model, approve);
  const result = await runAgent(ctx, ctx.frontMan, "What does the office publish?", null, []);
  assert.ok(model.toolNames(0).includes(`website_${READ_ACTION}`));
  const toolResult = model.toolResults(1)[0];
  assert.equal(toolResult.status, "succeeded");
  assert.equal(toolResult.result.office.networkName, "juniper_coverage");
  assert.match(result.text, /published/);
});

test("with no confirmation callback the read tool is still offered, because it needs none", async () => {
  const loaded = await loadNetwork();
  const registry = await makeRegistry();
  const ctx = runnerContext(loaded, registry, new ScriptedModel([]), undefined);
  assert.ok(await websiteTool(loaded, ctx, READ_ACTION));
});
