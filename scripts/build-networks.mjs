// Build or check every network a site publishes, with the agentify-website skill's build script.
//
// Usage:
//   node scripts/build-networks.mjs <site-dir> [--check]
//
// The skill's `build_network.mjs <network>.hocon --manifest agent-manifest.json` assumes one
// network per manifest: it compares the .hocon with `networks[0]`, `agent_mcp` and the bridge
// manifest. A site that publishes several networks from one origin root manifest (the Tri-River
// site publishes three) would fail that comparison for every network but the first. This wrapper
// keeps the skill's checks and changes nothing in them:
//
//   * the first network is built against the real manifest, so it writes the discovery files
//     and the action bridge and checks them exactly as the skill does;
//   * every other network is built against a temporary copy of the manifest in which that
//     network is `networks[0]` and `agent_mcp` names it. Only its `<network>.network.json` is
//     kept (written next to the .hocon, or compared with it under --check).
//
// Nothing generated is edited by hand; the output files are the skill's own.
//
// A site may also publish a network that is meant to fail (the counterfeit "Helping Hands Hub" ships
// `helping_hands_broken`, which shows the runtime's own validation error). It lists that network in
// `<site>/expected-invalid.json`, with the exact errors the skill's build must report. This wrapper then
// asserts the failure instead of skipping the network: the build must fail with exactly those errors, or
// the result is a failure (the fixture quietly became valid, or broke for a new reason). The published
// `<network>.network.json` of such a network cannot come from the skill's build, which refuses to write
// a network with errors, so it is the runtime's own parse of the HOCON, written the way the skill writes
// it. The first network of a manifest can never be declared invalid.

import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Repository root, resolved from this file's location. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The skill's build script. */
export const BUILD_SCRIPT = path.join(REPO_ROOT, ".claude", "skills", "agentify-website", "scripts", "build_network.mjs");

/**
 * Run the skill's build script and collect its output.
 *
 * @param {string[]} args - The script's arguments.
 * @returns {Promise<{ code: number, output: string }>} The exit code and everything it printed.
 */
function runBuild(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BUILD_SCRIPT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

/** The file in a site folder that declares its intentionally invalid networks. */
export const EXPECTED_INVALID_FILE = "expected-invalid.json";

/**
 * Read a site's declaration of networks that must fail validation.
 *
 * @param {string} siteDir - The site folder.
 * @returns {Promise<Record<string, { errors: string[] }>>} Each declared network and the exact errors the skill's build must report for it (the text after "ERROR: "). Empty when the site has no such file. Throws Error when the file is malformed.
 */
export async function loadExpectations(siteDir) {
  const file = path.join(siteDir, EXPECTED_INVALID_FILE);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} must be an object that maps a network name to { "errors": [...] }`);
  }
  /** @type {Record<string, { errors: string[] }>} */
  const expectations = {};
  for (const [name, entry] of Object.entries(parsed)) {
    const errors = entry?.errors;
    if (!Array.isArray(errors) || errors.length === 0 || !errors.every((/** @type {unknown} */ line) => typeof line === "string" && line !== "")) {
      throw new Error(`${file}: "${name}" needs a non-empty "errors" list of the exact error texts`);
    }
    expectations[name] = { errors: [...errors] };
  }
  return expectations;
}

/**
 * The lines the skill's build printed as errors.
 *
 * @param {string} output - Everything the build printed.
 * @returns {string[]} Each text after "ERROR: ", in order.
 */
function errorLines(output) {
  return output
    .split("\n")
    .filter((line) => line.startsWith("ERROR: "))
    .map((line) => line.slice("ERROR: ".length));
}

/**
 * The published file for a network: the runtime's own parse of the HOCON, written as the skill writes it.
 *
 * @param {string} siteDir - The site folder, whose `runtime/hocon.js` does the parsing.
 * @param {string} hocon - The `.hocon` file.
 * @returns {Promise<string>} The JSON text.
 */
async function parsedNetworkText(siteDir, hocon) {
  const { parseHocon } = await import(pathToFileURL(path.join(siteDir, "runtime", "hocon.js")).href);
  const text = (await readFile(hocon, "utf8")).replace(/\r\n/g, "\n");
  return `${JSON.stringify(parseHocon(text), null, 2)}\n`;
}

/**
 * The result of building one network.
 *
 * @typedef {object} NetworkResult
 * @property {string} name - The network name.
 * @property {number} code - 0 when the skill's checks pass and the generated file is as expected.
 * @property {string} output - What the skill's build printed, plus this wrapper's own notes.
 */

/**
 * Decide the result for a network declared invalid: the build must have failed with exactly the declared
 * errors, and the published file must be the runtime's parse of the HOCON (written, or compared under check).
 *
 * @param {object} args - What the skill's build did.
 * @param {string} args.siteDir - The site folder.
 * @param {string} args.name - The network name.
 * @param {string} args.hocon - Its `.hocon` file.
 * @param {string} args.target - Its published `.network.json`.
 * @param {number} args.code - The skill's exit code.
 * @param {string} args.output - What the skill printed.
 * @param {string[]} args.expected - The declared errors.
 * @param {boolean} args.check - Whether nothing may be written.
 * @returns {Promise<NetworkResult>} The result: code 0 only when the network fails exactly as declared and its file is current.
 */
async function settleExpectedFailure({ siteDir, name, hocon, target, code, output, expected, check }) {
  if (code === 0) {
    return { name, code: 1, output: `ERROR: ${name} is declared invalid in ${EXPECTED_INVALID_FILE}: it is expected to fail validation but it builds. Remove the declaration or restore the fault.\n` };
  }
  const found = errorLines(output);
  if (found.length !== expected.length || found.some((line, index) => line !== expected[index])) {
    const list = (/** @type {string[]} */ lines) => (lines.length === 0 ? "  (none)\n" : lines.map((line) => `  - ${line}\n`).join(""));
    return { name, code: 1, output: `ERROR: ${name} does not fail as declared in ${EXPECTED_INVALID_FILE}.\nDeclared:\n${list(expected)}Found:\n${list(found)}` };
  }
  const fresh = await parsedNetworkText(siteDir, hocon);
  let note;
  let finalCode = 0;
  if (check) {
    const current = await readFile(target, "utf8").catch(() => null);
    if (current === null) {
      finalCode = 1;
      note = `ERROR: ${target} does not exist. Run without --check to create it.\n`;
    } else if (current.replace(/\r\n/g, "\n") !== fresh) {
      finalCode = 1;
      note = `ERROR: ${target} is out of date with the HOCON. Run without --check.\n`;
    } else {
      note = `${target} is up to date.\n`;
    }
  } else {
    await writeFile(target, fresh);
    note = `Wrote ${target}\n`;
  }
  const lines = expected.map((line) => `  - ${line}\n`).join("");
  return { name, code: finalCode, output: `EXPECTED FAILURE (declared in ${EXPECTED_INVALID_FILE}): the skill's build reports exactly these ${expected.length} error(s), as declared, so the runtime refuses this network:\n${lines}${note}` };
}

/**
 * Build (or check) every network in the site's manifest.
 *
 * @param {string} siteDir - The site folder: it holds agent-manifest.json, each `<network>.hocon` and `runtime/`.
 * @param {{ check?: boolean }} [options] - With `check`, nothing is written: the first network's files and each other network's
 *   `.network.json` must already be current.
 * @returns {Promise<NetworkResult[]>} One result per network, in manifest order.
 */
export async function buildNetworks(siteDir, { check = false } = {}) {
  const manifestFile = path.join(siteDir, "agent-manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const networks = Array.isArray(manifest.networks) ? manifest.networks : [];
  if (networks.length === 0) {
    throw new Error(`${manifestFile} lists no networks`);
  }
  const expectations = await loadExpectations(siteDir);
  for (const name of Object.keys(expectations)) {
    if (name === networks[0].name) {
      throw new Error(`${path.join(siteDir, EXPECTED_INVALID_FILE)} declares "${name}", the first network of the manifest, as invalid: the first network is the site's own and must build`);
    }
    if (!networks.some((/** @type {any} */ entry) => entry.name === name)) {
      throw new Error(`${path.join(siteDir, EXPECTED_INVALID_FILE)} declares "${name}", which the manifest does not list`);
    }
  }
  /** @type {NetworkResult[]} */
  const results = [];
  for (const [index, entry] of networks.entries()) {
    const name = entry.name;
    const hocon = path.join(siteDir, `${name}.hocon`);
    if (index === 0) {
      const { code, output } = await runBuild([hocon, "--manifest", manifestFile, ...(check ? ["--check"] : [])]);
      results.push({ name, code, output });
      continue;
    }
    const scratch = await mkdtemp(path.join(tmpdir(), "ohl-networks-"));
    try {
      const view = {
        ...manifest,
        networks: [entry, ...networks.filter((/** @type {any} */ other) => other !== entry)],
        agent_mcp: { ...manifest.agent_mcp, network: name, front_man: entry.front_man },
      };
      await writeFile(path.join(scratch, "agent-manifest.json"), `${JSON.stringify(view, null, 2)}\n`);
      const built = path.join(scratch, `${name}.network.json`);
      const { code, output } = await runBuild([hocon, "--manifest", path.join(scratch, "agent-manifest.json"), "--runtime", path.join(siteDir, "runtime"), "--out", built]);
      let note = "";
      let finalCode = code;
      const target = path.join(siteDir, `${name}.network.json`);
      if (Object.hasOwn(expectations, name)) {
        results.push(await settleExpectedFailure({ siteDir, name, hocon, target, code, output, expected: expectations[name].errors, check }));
        continue;
      }
      if (code === 0 && check) {
        const [fresh, current] = await Promise.all([readFile(built, "utf8"), readFile(target, "utf8").catch(() => null)]);
        if (current === null) {
          finalCode = 1;
          note = `ERROR: ${target} does not exist. Run without --check to create it.\n`;
        } else if (current.replace(/\r\n/g, "\n") !== fresh) {
          finalCode = 1;
          note = `ERROR: ${target} is out of date with the HOCON or the manifest. Run without --check.\n`;
        }
      } else if (code === 0) {
        await copyFile(built, target);
        note = `Wrote ${target}\n`;
      }
      // The skill lists the files it wrote into the temporary folder; only the network file is kept.
      const shown = output
        .split("\n")
        .filter((line) => !line.startsWith("  - /") && !line.startsWith("OK: wrote these files:"))
        .join("\n");
      results.push({ name, code: finalCode, output: shown + (code === 0 ? "OK: the network file builds and passes the skill's checks.\n" : "") + note });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const rest = args.filter((arg) => arg !== "--check");
  if (rest.length !== 1) {
    console.error("Usage: node scripts/build-networks.mjs <site-dir> [--check]");
    process.exitCode = 2;
  } else {
    try {
      const results = await buildNetworks(path.resolve(rest[0]), { check });
      for (const result of results) {
        console.log(`== ${result.name}: build_network${check ? " --check" : ""}`);
        console.log(result.output.trimEnd());
      }
      const failed = results.filter((result) => result.code !== 0);
      console.log(failed.length === 0 ? `all ${results.length} network(s) ${check ? "are up to date" : "built"}` : `${failed.length} network(s) failed: ${failed.map((r) => r.name).join(", ")}`);
      process.exitCode = failed.length === 0 ? 0 : 1;
    } catch (error) {
      console.error(`build-networks: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
    }
  }
}
