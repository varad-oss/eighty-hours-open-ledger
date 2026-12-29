// A site may publish a network that is meant to fail validation (the counterfeit's "broken" network, which
// shows the runtime's own error). The site lists it in `expected-invalid.json` with the exact errors the
// skill's build must report. build-networks and check-all then assert the failure instead of skipping the
// network: a fixture that quietly became valid, or fails for a new reason, fails the check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildNetworks, loadExpectations } from "../build-networks.mjs";
import { main as checkAll } from "../check-all.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const BASE_SITE = path.join(REPO, "sites", "riverbend-health");
const MISSING = "Runtime validation: Agent 'front_desk' references missing tool 'verification_desk'.";

/**
 * Copy the Riverbend site and add a second network that names a tool no agent defines.
 *
 * @param {{ declare?: boolean, errors?: string[], repair?: boolean }} [options] - Whether to declare it expected-invalid, with which errors, and whether to repair it.
 * @returns {Promise<{ root: string, site: string }>} The temporary sites folder and the site inside it.
 */
async function makeSite({ declare = true, errors = [MISSING], repair = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "ohl-expected-invalid-"));
  const site = path.join(root, "riverbend-health");
  await cp(BASE_SITE, site, { recursive: true, filter: (source) => !source.includes(`${path.sep}node_modules`) });
  const hocon = (await readFile(path.join(BASE_SITE, "riverbend_health.hocon"), "utf8")).replace(
    /, "exemption_clerk"\]/,
    repair ? '$&' : ', "exemption_clerk", "verification_desk"]',
  );
  assert.equal(hocon.includes('"verification_desk"'), !repair);
  await writeFile(path.join(site, "broken_net.hocon"), hocon);
  const manifest = JSON.parse(await readFile(path.join(site, "agent-manifest.json"), "utf8"));
  manifest.networks.push({ ...manifest.networks[0], name: "broken_net", hocon: "./broken_net.network.json" });
  manifest.linking.exports.push({ network: "broken_net", front_man: "front_desk", aliases: ["broken_net"], url: "broken_net" });
  await writeFile(path.join(site, "agent-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  if (declare) {
    await writeFile(path.join(site, "expected-invalid.json"), `${JSON.stringify({ broken_net: { errors } }, null, 2)}\n`);
  }
  return { root, site };
}

test("loadExpectations is empty for a site with no file, and reads the declared errors", async () => {
  assert.deepEqual(await loadExpectations(BASE_SITE), {});
  const { root, site } = await makeSite();
  try {
    assert.deepEqual(await loadExpectations(site), { broken_net: { errors: [MISSING] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a malformed expectations file is an error, not an empty list", async () => {
  const { root, site } = await makeSite({ declare: false });
  try {
    for (const bad of ["not json", "[]", '{"broken_net": {}}', '{"broken_net": {"errors": []}}', '{"broken_net": {"errors": [1]}}']) {
      await writeFile(path.join(site, "expected-invalid.json"), bad);
      await assert.rejects(() => loadExpectations(site), /expected-invalid\.json/, bad);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a network that fails exactly as declared is written, then confirmed by --check, and says it failed as expected", async () => {
  const { root, site } = await makeSite();
  try {
    const written = await buildNetworks(site);
    const broken = written.find((result) => result.name === "broken_net");
    assert.equal(broken?.code, 0, broken?.output);
    assert.match(broken?.output ?? "", /EXPECTED FAILURE/);
    assert.ok((broken?.output ?? "").includes(MISSING));
    const file = JSON.parse(await readFile(path.join(site, "broken_net.network.json"), "utf8"));
    assert.ok(Array.isArray(file.tools), "the published file is the parsed HOCON, exactly what the runtime fetches");

    const checked = await buildNetworks(site, { check: true });
    assert.deepEqual(checked.map((result) => result.code), [0, 0]);

    await writeFile(path.join(site, "broken_net.network.json"), "{}\n");
    const stale = (await buildNetworks(site, { check: true })).find((result) => result.name === "broken_net");
    assert.equal(stale?.code, 1);
    assert.match(stale?.output ?? "", /out of date/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a network declared invalid that now builds is a failure, not a pass", async () => {
  const { root, site } = await makeSite({ repair: true });
  try {
    const broken = (await buildNetworks(site)).find((result) => result.name === "broken_net");
    assert.equal(broken?.code, 1);
    assert.match(broken?.output ?? "", /expected to fail validation but it builds/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a network that fails for a different reason than declared is a failure, naming both", async () => {
  const { root, site } = await makeSite({ errors: ["Runtime validation: Agent 'front_desk' references missing tool 'something_else'."] });
  try {
    const broken = (await buildNetworks(site)).find((result) => result.name === "broken_net");
    assert.equal(broken?.code, 1);
    assert.match(broken?.output ?? "", /does not fail as declared/i);
    assert.ok((broken?.output ?? "").includes("something_else"));
    assert.ok((broken?.output ?? "").includes("verification_desk"));
    await assert.rejects(() => readFile(path.join(site, "broken_net.network.json"), "utf8"), "a network that does not fail as declared is not written");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an invalid network nobody declared still fails, and the first network cannot be declared invalid", async () => {
  const undeclared = await makeSite({ declare: false });
  try {
    const broken = (await buildNetworks(undeclared.site)).find((result) => result.name === "broken_net");
    assert.equal(broken?.code, 1);
    assert.doesNotMatch(broken?.output ?? "", /EXPECTED FAILURE/);
    await writeFile(path.join(undeclared.site, "expected-invalid.json"), JSON.stringify({ riverbend_health: { errors: [MISSING] } }));
    await assert.rejects(() => buildNetworks(undeclared.site), /first network/i);
  } finally {
    await rm(undeclared.root, { recursive: true, force: true });
  }
});

test("check-all passes a site whose declared-invalid network fails as declared, and fails one whose network was repaired", async () => {
  const good = await makeSite();
  const repaired = await makeSite({ repair: true });
  try {
    await buildNetworks(good.site);
    assert.equal(await checkAll([], good.root), 0);
    // Write the repaired site's files with the declaration removed, then declare it again: now the check must fail.
    await writeFile(path.join(repaired.site, "expected-invalid.json"), "{}\n");
    await buildNetworks(repaired.site);
    await writeFile(path.join(repaired.site, "expected-invalid.json"), JSON.stringify({ broken_net: { errors: [MISSING] } }));
    assert.equal(await checkAll([], repaired.root), 1);
  } finally {
    await rm(good.root, { recursive: true, force: true });
    await rm(repaired.root, { recursive: true, force: true });
  }
});

test("check-all fails, rather than skips, a site that has no runtime folder", async () => {
  const { root, site } = await makeSite();
  try {
    await buildNetworks(site);
    assert.equal(await checkAll([], root), 0);
    await rm(path.join(site, "runtime"), { recursive: true });
    /** @type {string[]} */
    const said = [];
    const error = console.error;
    console.error = (...words) => said.push(words.join(" "));
    try {
      assert.equal(await checkAll([], root), 1);
    } finally {
      console.error = error;
    }
    assert.ok(said.some((line) => /FAIL riverbend-health: no runtime folder/.test(line)), said.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
