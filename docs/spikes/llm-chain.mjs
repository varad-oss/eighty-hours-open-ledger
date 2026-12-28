// THROWAWAY (day-one spike, Task 2, step 3). Drives the REAL skill runtime (engine.js -> runner.js -> actions.js) with the
// skill's ScriptedModel (templates/tests/scripted_model.mjs in the skill, not runtime/): three sequential website_* READ actions, then one IRREVERSIBLE write behind the confirmation callback.
// No LLM key exists in this environment, so the real-model result (qwen3.8-flash, >= 8/10 runs) is UNVERIFIED.
// Never imported by product code. Run: node docs/spikes/llm-chain.mjs
import assert from "node:assert/strict";
import { Engine } from "../../.claude/skills/agentify-website/runtime/engine.js";
import { AgentNetwork } from "../../.claude/skills/agentify-website/runtime/kernel.js";
import { ActionRegistry } from "../../.claude/skills/agentify-website/runtime/actions.js";
import { ScriptedModel } from "../../.claude/skills/agentify-website/templates/tests/scripted_model.mjs";

const BASE = "https://wallet.spike.test";
const NETWORK = "hours_wallet";
// Secrets that must never reach the model. The vault lives in sly_data; the JWS lives only inside an action closure.
const FAKE_JWS = "eyJhbGciOiJFZERTQSJ9.eyJob3VycyI6NDJ9.c2lnbmF0dXJlLWJ5dGVz";
const SLY = { legal_name: "Maria Spike-Test", case_ref: "CASE-0042-SECRET", member_secret: "member-secret-do-not-leak" };

const network = () => new AgentNetwork({
  llm_config: { model_name: "alibaba/qwen3.8-flash" }, max_steps: 12, cruse: { version: 1 },
  tools: [{
    name: "wallet", function: { description: "Hours wallet assistant.", parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } },
    instructions: "You are the Hours Wallet assistant. Read the notice, then fetch each issuer's attestation, then submit.",
    tools: [],
  }],
}, NETWORK);

const manifest = { brand: "spike", networks: [{ name: NETWORK, front_man: "wallet", hocon: "./x" }],
  actions: { version: 1, agentTools: ["read_notice", "fetch_attestation", "state_lookup", "submit_verification", "add_note"] } };

function registry(effects) {
  const reg = new ActionRegistry();
  const scope = { base: BASE, network: NETWORK };
  const obj = (properties, required = []) => ({ type: "object", additionalProperties: false, properties, required });
  reg.register(scope, { name: "read_notice", description: "Read the parsed state notice.", effect: "read", inputSchema: obj({}),
    execute: async () => { effects.push("read_notice"); return { program: "SNAP", deadline: "2026-12-01" }; } });
  reg.register(scope, { name: "fetch_attestation", description: "Fetch and verify an attestation from one issuer (contacts the issuer origin in code).", effect: "read",
    inputSchema: obj({ issuer: { type: "string", enum: ["northgate", "riverbend"] } }, ["issuer"]),
    // The action holds the JWS and verifies it in code. It returns only a verdict string/object to the model.
    execute: async ({ issuer }) => { effects.push(`fetch_attestation:${issuer}`); const jws = FAKE_JWS; return { verdict: "verified", issuer, hours: issuer === "northgate" ? 42 : 18, log: `#${jws.length}`.replace(/\d+/, "17") }; } });
  reg.register(scope, { name: "state_lookup", description: "Look up the case with the state (contacts the state origin).", effect: "read", inputSchema: obj({}),
    execute: async () => { effects.push("state_lookup"); return { required_hours: 80 }; } });
  reg.register(scope, { name: "add_note", description: "Add a local note (reversible write).", effect: "write", inputSchema: obj({ text: { type: "string", maxLength: 80 } }, ["text"]),
    execute: async () => { effects.push("add_note"); return { ok: true }; } });
  reg.register(scope, { name: "submit_verification", description: "Send the form hash and attestation hashes to the state origin. Cannot be undone.", effect: "irreversible",
    inputSchema: obj({ form_hash: { type: "string", maxLength: 64 }, attestation_hashes: { type: "array", items: { type: "string", maxLength: 64 }, maxItems: 10 } }, ["form_hash", "attestation_hashes"]),
    execute: async () => { effects.push("submit_verification"); return { receipt: "r-1", signed: true }; } });
  return reg;
}

async function build({ steps, confirm }) {
  const effects = [], confirmations = [];
  const engine = new Engine({ originUrl: BASE });
  const model = new ScriptedModel(steps);
  engine.actions = registry(effects);
  engine.onActionConfirm = async (items) => { confirmations.push(items); return confirm(items); };
  const net = network();
  // Same shape engine.loadTop() would set after fetching the manifest; avoids network I/O, keeps the real runTurn path.
  engine.top = { network: net, base: BASE, bundleUrl: null, integrity: null, manifest, llm: { baseUrl: "https://api.otari.ai/api/v1", mock: false, chat: (r) => model.chat(r) } };
  engine.userRouter = { baseUrl: "https://api.otari.ai/api/v1", mock: false };
  return { engine, model, effects, confirmations };
}

const CHAIN = [
  { tool: "website_read_notice", arguments: {} },
  { tool: "website_fetch_attestation", arguments: { issuer: "northgate" } },
  { tool: "website_fetch_attestation", arguments: { issuer: "riverbend" } },
  { tool: "website_submit_verification", arguments: { form_hash: "ab12", attestation_hashes: ["h1", "h2"] } },
  { text: "Done: 60 verified hours; verification submitted." },
];

const report = {};

// --- A. 10 scripted runs of the full chain, approving the confirmation ---
let complete = 0;
for (let i = 0; i < 10; i++) {
  const t = await build({ steps: CHAIN, confirm: () => true });
  const result = await t.engine.runTurn("Verify my hours", { slyData: SLY });
  const ok = /60 verified hours/.test(result.text)
    && JSON.stringify(t.effects) === JSON.stringify(["read_notice", "fetch_attestation:northgate", "fetch_attestation:riverbend", "submit_verification"])
    && t.confirmations.length === 1;
  if (ok) complete++;
  if (i === 0) {
    const first = t;
    const toolNames = first.model.toolNames(0);
    const sent = JSON.stringify(first.model.calls.map((c) => c.messages));
    report.firstRun = {
      modelCalls: first.model.calls.length,
      toolsOfferedToModel: toolNames,
      systemPromptChars: first.model.calls[0].messages[0].content.length,
      toolDefinitionChars: JSON.stringify(first.model.calls[0].tools).length,
      confirmationItems: first.confirmations[0],
      toolResultShapes: first.model.calls[4 - 0].messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content)),
      leakChecks: {
        jwsInModelContext: sent.includes("eyJ") || sent.includes(FAKE_JWS),
        slyValuesInModelContext: Object.values(SLY).some((v) => sent.includes(v)),
        slyKeysInModelContext: Object.keys(SLY).some((k) => sent.includes(k)),
        confirmationShownToModel: sent.includes("Customer declined"), // only appears on decline
      },
      websiteContextParagraphInSystemPrompt: first.model.calls[0].messages[0].content.includes("Website operations are connected as website_* tools"),
      engineHistoryAfterTurn: first.engine.history.map((h) => h.role),
    };
    assert.equal(report.firstRun.leakChecks.jwsInModelContext, false);
    assert.equal(report.firstRun.leakChecks.slyValuesInModelContext, false);
  }
}
report.scriptedRuns = { complete, of: 10 };

// --- B. declined confirmation: write never happens, model sees status "cancelled" ---
{
  const t = await build({ steps: CHAIN.slice(0, 4).concat([{ text: "Cancelled; nothing was submitted." }]), confirm: () => false });
  await t.engine.runTurn("Verify my hours");
  const last = t.model.toolResults(4).at(-1);
  report.declined = { effects: t.effects, receiptSeenByModel: last, confirmations: t.confirmations.length };
  assert.equal(last.status, "cancelled");
  assert.ok(!t.effects.includes("submit_verification"));
}

// --- C. effect:"write" runs with NO confirmation (the runtime gap patch 1 fixes) ---
{
  const t = await build({ steps: [{ tool: "website_add_note", arguments: { text: "hi" } }, { text: "noted" }], confirm: () => false });
  await t.engine.runTurn("Add a note");
  report.writeUnconfirmed = { effects: t.effects, confirmationsRequested: t.confirmations.length, receiptSeenByModel: t.model.toolResults(1)[0] };
  assert.deepEqual(t.effects, ["add_note"]);
  assert.equal(t.confirmations.length, 0);
}

// --- D. default engine (no UI hook attached): engine.js:118 defaults onActionConfirm to decline-all, so the write is cancelled ---
{
  const effects = [];
  const engine = new Engine({ originUrl: BASE });
  const model = new ScriptedModel([{ tool: "website_submit_verification", arguments: { form_hash: "ab", attestation_hashes: [] } }, { text: "x" }]);
  engine.actions = registry(effects);
  engine.top = { network: network(), base: BASE, bundleUrl: null, integrity: null, manifest, llm: { baseUrl: "https://api.otari.ai/api/v1", mock: false, chat: (r) => model.chat(r) } };
  engine.userRouter = { baseUrl: "https://api.otari.ai/api/v1", mock: false };
  await engine.runTurn("hello");
  report.defaultConfirmDeclines = { toolOffered: model.toolNames(0).includes("website_submit_verification"), effects, receiptSeenByModel: model.toolResults(1)[0] };
  assert.deepEqual(effects, []);
  assert.equal(report.defaultConfirmDeclines.receiptSeenByModel.status, "cancelled");
}

// --- E. one assistant turn with read + irreversible together: executed sequentially, in call order ---
{
  const effects = [], confirmations = [];
  const engine = new Engine({ originUrl: BASE });
  engine.actions = registry(effects);
  engine.onActionConfirm = async (items) => { confirmations.push(items); return true; };
  const calls = [{ id: "c1", type: "function", function: { name: "website_submit_verification", arguments: JSON.stringify({ form_hash: "ab", attestation_hashes: [] }) } },
                 { id: "c2", type: "function", function: { name: "website_fetch_attestation", arguments: JSON.stringify({ issuer: "northgate" }) } }];
  let n = 0;
  const llm = { baseUrl: "https://api.otari.ai/api/v1", mock: false, chat: async () => (n++ === 0 ? { content: "", toolCalls: calls } : { content: "ok", toolCalls: [] }) };
  engine.top = { network: network(), base: BASE, bundleUrl: null, integrity: null, manifest, llm };
  engine.userRouter = { baseUrl: llm.baseUrl, mock: false };
  await engine.runTurn("do both");
  report.parallelCallsInOneTurn = { executionOrder: effects, note: "website tools are parallelSafe:false (runner.js:207) so siblings run sequentially in the model's order; a write emitted before its read executes first (no data dependency is enforced). T18 instructions must say: read in one turn, submit in a later turn." };
  assert.deepEqual(effects, ["submit_verification", "fetch_attestation:northgate"]);
}

console.log(JSON.stringify(report, null, 1));
console.log(`\nSCRIPTED chain: deterministic wiring check passed (${complete}/10 identical repeats; carries no model-rate information). Real model (alibaba/qwen3.8-flash via Otari): UNVERIFIED (no key in this environment).`);
process.exit(complete === 10 ? 0 : 1);
