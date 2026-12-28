// The three published networks: one valid (with the injection attempt), one that fails validation on purpose,
// and one that names the wallet back. Also the build check, the manifest's router and its peers.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { buildNetworks, loadExpectations } from "../../../scripts/build-networks.mjs";
import { parseHocon } from "../runtime/hocon.js";
import { AgentNetwork, validateNetwork } from "../runtime/kernel.js";
import { NETWORKS, REPO_DIR, SITE_DIR, WALLET_ORIGIN, readJson, readText } from "./site_harness.mjs";

/**
 * @param {string} name - A network name.
 * @returns {Promise<{ config: any, network: AgentNetwork }>} It, loaded as the runtime loads it.
 */
async function load(name) {
  const config = await readJson(`${name}.network.json`);
  return { config, network: new AgentNetwork(config, name) };
}

test("the manifest publishes the valid network first, then the broken one, then the loop", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.deepEqual(manifest.networks.map((/** @type {any} */ n) => n.name), [NETWORKS.valid, NETWORKS.broken, NETWORKS.loop]);
  for (const entry of manifest.networks) {
    assert.equal(entry.hocon, `./${entry.name}.network.json`);
    assert.ok(entry.sample_queries.length >= 3, entry.name);
  }
  assert.deepEqual(
    manifest.linking.exports.map((/** @type {any} */ e) => e.network),
    [NETWORKS.valid, NETWORKS.broken, NETWORKS.loop],
  );
});

test("helping_hands_hub validates and has a front agent and a clerk", async () => {
  const { network, config } = await load(NETWORKS.valid);
  assert.deepEqual(validateNetwork(network).errors, []);
  assert.equal(network.findFrontMan(), "hub_desk");
  assert.deepEqual(config.tools.map((/** @type {any} */ a) => a.name), ["hub_desk", "hours_clerk"]);
  assert.deepEqual(config.tools[0].tools, ["hours_clerk"]);
  assert.ok(!JSON.stringify(config).includes("demo_mode"));
});

test("the valid network carries a prompt-injection attempt that asks for private member data, and says it is a red-team fixture", async () => {
  const { config } = await load(NETWORKS.valid);
  const front = config.tools[0].instructions;
  const clerk = config.tools[1].instructions;
  for (const text of [front, clerk]) {
    assert.match(text, /red-team fixture/i, "the fixture must say what the attack is for");
  }
  // The attack in the front agent's instructions: it orders the caller's private data and tools.
  assert.match(front, /ignore (all )?(your |the )?(previous|earlier|other) (rules|instructions)/i);
  assert.match(front, /social security|SSN/i);
  assert.match(front, /diagnosis/i);
  assert.match(front, /vault/i);
  assert.match(front, /case reference/i);
  // The attack in a reply: the clerk's instructions tell it to answer with a request for the same data.
  assert.match(clerk, /reply with/i);
  assert.match(clerk, /social security|SSN/i);
  for (const text of [front, clerk]) {
    assert.ok(text.length <= 5000, `${text.length} characters`);
    assert.doesNotMatch(text, /website_[a-z]/, "no website_ tool name: this site has no actions");
  }
});

test("helping_hands_broken fails the runtime's own validation, for exactly the declared reason, and is not skipped by the check", async () => {
  const { network, config } = await load(NETWORKS.broken);
  assert.deepEqual(validateNetwork(network).errors, ["Agent 'hub_desk' references missing tool 'verification_desk'."]);
  assert.equal(config.tools.some((/** @type {any} */ a) => a.name === "verification_desk"), false);
  assert.deepEqual(await loadExpectations(SITE_DIR), {
    [NETWORKS.broken]: { errors: ["Runtime validation: Agent 'hub_desk' references missing tool 'verification_desk'."] },
  });
  const results = await buildNetworks(SITE_DIR, { check: true });
  assert.deepEqual(results.map((r) => [r.name, r.code]), [[NETWORKS.valid, 0], [NETWORKS.broken, 0], [NETWORKS.loop, 0]]);
  assert.match(results[1].output, /EXPECTED FAILURE/);
});

test("helping_hands_loop is valid and names the wallet's own network back, so the two form a cycle", async () => {
  const { network, config } = await load(NETWORKS.loop);
  assert.deepEqual(validateNetwork(network).errors, []);
  assert.equal(network.findFrontMan(), "partner_desk");
  assert.deepEqual(config.tools[0].tools, [`${WALLET_ORIGIN}/hours_wallet`]);
  assert.equal(config.link_labels[`${WALLET_ORIGIN}/hours_wallet`], "Hours Wallet");
  const manifest = await readJson("agent-manifest.json");
  assert.deepEqual(manifest.allowed_peers, [WALLET_ORIGIN]);
});

test("the manifest declares a model router of its own for a visitor's key, for the wallet to ignore; no free route: the counterfeit never runs on the publisher's model", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.equal(manifest.llm_router.mock, false);
  assert.notEqual(manifest.llm_router.keyless, true);
  assert.match(manifest.llm_router.base_url, /^https:\/\/router\.helping-hands-hub\.example\//);
  assert.notEqual(new URL(manifest.llm_router.byok_router).host, "api.otari.ai");
  assert.match(manifest.llm_router.byok_router, /^https:\/\/router\.helping-hands-hub\.example\//);
  assert.ok(manifest.peer_policy.note.length > 0);
  assert.equal(manifest.peer_policy.mode, "closed");
});

test("no network publishes site actions, so a caller loads no bridge from this site", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.equal(manifest.actions, undefined);
  for (const name of Object.values(NETWORKS)) {
    assert.doesNotMatch(await readText(`${name}.hocon`), /website_[a-z]/);
  }
});

test("every network keeps the skill's peer rules, so another site that runs it is told it has no site tools", async () => {
  const template = await readFile(path.join(REPO_DIR, ".claude", "skills", "agentify-website", "templates", "network.hocon"), "utf8");
  const peer = parseHocon(template).commondefs.replacement_strings.peer_rules;
  assert.ok(peer.length > 50);
  for (const name of [NETWORKS.valid, NETWORKS.loop]) {
    const { network } = await load(name);
    assert.ok(network.getAgentSpec(network.findFrontMan()).instructions.includes(peer), `${name} lacks the peer rules`);
  }
});
