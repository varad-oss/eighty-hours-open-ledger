// Run the agentify-website checks on every site under sites/.
//
// Usage:
//   node scripts/check-all.mjs [--base <url>]
//
// A site is a folder `sites/<name>/` that contains an agent-manifest.json. For each site this
// runs scripts/build-networks.mjs --check, which runs the skill's build_network.mjs on every network in the manifest, so the
// published network JSON and discovery files must be current. With --base, it also runs
// check_partner.mjs on each site's network as served from `<base>/<name>/`, which needs the
// sites to be served already (see the skill's serve_site.mjs). With no sites it prints
// "no sites yet" and exits 0.
//
// Sites without a manifest are skipped by the loop above. The voucher-only origin
// `sites/pca-vouchers/` has none on purpose, so its signed JSON is checked separately: the run
// starts with `scripts/sign-vouchers.mjs --check`, which fails when the committed vouchers are stale.
// Likewise `scripts/make-trust-anchors.mjs --check` verifies Juniper's pinned trust anchors and the
// state and Tri-River umbrella vouchers; it runs right after the PCA step because it reads the PCA's vouchers.
// Both steps run only against the repository's own `sites/` folder, not a folder passed in by a test.
// The same run checks every site's runtime copy: it must be there, and must be the skill's runtime plus that site's
// patches (scripts/sync-runtime.mjs, patchDirFor), so a copy cannot drift from them or lose them.
// A site may declare a network that is meant to fail (`expected-invalid.json`, see scripts/build-networks.mjs).
// The build check then asserts that it fails with exactly the declared errors, and under --base, so does check_partner.

import { access, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadExpectations } from "./build-networks.mjs";
import { checkRuntime, patchDirFor } from "./sync-runtime.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SITES_DIR = path.join(REPO_ROOT, "sites");
const SKILL_SCRIPTS = path.join(REPO_ROOT, ".claude", "skills", "agentify-website", "scripts");

/**
 * Test whether a file exists.
 *
 * @param {string} file - The path to test.
 * @returns {Promise<boolean>} True when the file can be accessed.
 */
async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * List the sites: each folder under `sitesDir` that has an agent-manifest.json.
 *
 * @param {string} sitesDir - The folder that holds the sites. It may not exist.
 * @returns {Promise<string[]>} The site names, sorted.
 */
export async function findSites(sitesDir) {
  let entries;
  try {
    entries = await readdir(sitesDir, { withFileTypes: true });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const sites = [];
  for (const entry of entries) {
    if (entry.isDirectory() && (await exists(path.join(sitesDir, entry.name, "agent-manifest.json")))) {
      sites.push(entry.name);
    }
  }
  return sites.sort();
}

/**
 * Run one node script with inherited output.
 *
 * @param {string} script - The script path.
 * @param {string[]} args - The script arguments.
 * @returns {Promise<number>} The exit code.
 */
function runNode(script, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * Run one node script and keep what it printed (also shown), for a check that must read the reason.
 *
 * @param {string} script - The script path.
 * @param {string[]} args - The script arguments.
 * @returns {Promise<{ code: number, output: string }>} The exit code and everything printed.
 */
function runNodeCaptured(script, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        process.stdout.write(chunk);
      });
    }
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

/**
 * Check every site and report.
 *
 * @param {string[]} argv - The arguments after the script name.
 * @param {string} [sitesDir] - The folder that holds the sites. Defaults to `sites/` in the repository.
 * @returns {Promise<number>} The process exit code: 0 when every check passes or there are no sites, 1 otherwise.
 */
export async function main(argv, sitesDir = DEFAULT_SITES_DIR) {
  const baseFlag = argv.indexOf("--base");
  const base = baseFlag === -1 ? null : argv[baseFlag + 1]?.replace(/\/$/, "");
  if (baseFlag !== -1 && !base) {
    console.error("--base needs a URL, such as http://localhost:8080");
    return 2;
  }
  const sites = await findSites(sitesDir);
  let failed = 0;
  if (sitesDir === DEFAULT_SITES_DIR) {
    console.log("== pca-vouchers: sign-vouchers --check (committed vouchers are current)");
    if ((await runNode(path.join(REPO_ROOT, "scripts", "sign-vouchers.mjs"), ["--check"])) !== 0) {
      console.error("FAIL pca-vouchers: committed vouchers are stale");
      failed += 1;
    }
    console.log("== juniper-coverage: make-trust-anchors --check (pinned anchors and their vouchers are current)");
    if ((await runNode(path.join(REPO_ROOT, "scripts", "make-trust-anchors.mjs"), ["--check"])) !== 0) {
      console.error("FAIL juniper-coverage: committed trust anchors are stale");
      failed += 1;
    }
    console.log("== hours-wallet: sync-state-copy --check (the wallet's copy of the state's public files is current)");
    if ((await runNode(path.join(REPO_ROOT, "scripts", "sync-state-copy.mjs"), ["--check"])) !== 0) {
      console.error("FAIL hours-wallet: its copy of the state's files is stale");
      failed += 1;
    }
  }
  for (const name of sites) {
    const siteDir = path.join(sitesDir, name);
    if (!(await exists(path.join(siteDir, "runtime")))) {
      console.error(`FAIL ${name}: no runtime folder. Run node scripts/sync-runtime.mjs on the site.`);
      failed += 1;
      continue;
    }
    const patchDir = patchDirFor(name);
    console.log(`== ${name}: runtime is the skill's runtime${patchDir ? ` plus ${path.relative(REPO_ROOT, patchDir)}` : ""}`);
    const differ = await checkRuntime(siteDir, { patchDir });
    if (differ.length > 0) {
      console.error(`FAIL ${name}: runtime differs from the skill's runtime${patchDir ? " plus its patches" : ""}: ${differ.join(", ")}`);
      failed += 1;
    }
  }
  if (sites.length === 0) {
    console.log("no sites yet");
    return failed === 0 ? 0 : 1;
  }
  for (const name of sites) {
    const siteDir = path.join(sitesDir, name);
    const networks = (await readdir(siteDir)).filter((file) => file.endsWith(".hocon")).sort();
    if (networks.length === 0) {
      console.error(`FAIL ${name}: agent-manifest.json present but no .hocon network file`);
      failed += 1;
      continue;
    }
    // One wrapper run checks every network the site's manifest publishes (the skill's script
    // checks only the manifest's first network; see scripts/build-networks.mjs).
    console.log(`== ${name}: build_network --check (every network in the manifest)`);
    let code = await runNode(path.join(REPO_ROOT, "scripts", "build-networks.mjs"), [siteDir, "--check"]);
    if (code !== 0) {
      console.error(`FAIL ${name} (exit ${code})`);
      failed += 1;
      continue;
    }
    if (base) {
      const declaredInvalid = await loadExpectations(siteDir);
      for (const network of networks) {
        const stem = network.replace(/\.hocon$/, "");
        const mustFail = Object.hasOwn(declaredInvalid, stem);
        console.log(`== ${name}/${network}: check_partner${mustFail ? " (declared invalid in expected-invalid.json: it must be refused)" : ""}`);
        // A network's URL is the folder that holds the manifest, then the network name.
        const args = [`${base}/${name}/${stem}`, "--origin", base];
        let output = "";
        if (mustFail) {
          ({ code, output } = await runNodeCaptured(path.join(SKILL_SCRIPTS, "check_partner.mjs"), args));
        } else {
          code = await runNode(path.join(SKILL_SCRIPTS, "check_partner.mjs"), args);
        }
        // A declared-invalid network must be refused for its declared reason, not because the URL was wrong.
        const declaredReason = mustFail && declaredInvalid[stem].errors.every((line) => output.includes(line.replace(/^Runtime validation: /, "")));
        if (mustFail && code === 0) {
          console.error(`FAIL ${name}/${network}: declared invalid, but check_partner accepted it`);
          failed += 1;
        } else if (mustFail && !declaredReason) {
          console.error(`FAIL ${name}/${network}: check_partner refused it, but not for the declared reason`);
          failed += 1;
        } else if (mustFail) {
          console.log(`EXPECTED FAILURE ${name}/${network}: check_partner refused it (exit ${code}) for the declared reason`);
        } else if (code !== 0) {
          console.error(`FAIL ${name}/${network} (exit ${code})`);
          failed += 1;
        }
      }
    }
  }
  console.log(failed === 0 ? `all ${sites.length} site(s) pass` : `${failed} check(s) failed`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
