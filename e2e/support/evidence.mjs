// What the interoperability checks leave behind in docs/evidence/: excerpts of what was sent, and screenshots. Saved for
// the chromium and phone projects only. Every key, code and credential in these tests is made up, and they are still
// taken out before anything is written.
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { DEMO_CODES } from "../../scripts/world-config.mjs";

const EVIDENCE = fileURLToPath(new URL("../../docs/evidence/", import.meta.url));
const KEEPS = new Set(["chromium", "phone"]);

/**
 * @param {unknown} value - Anything that goes into an evidence file.
 * @param {string[]} [secrets] - Further strings to take out.
 * @returns {unknown} A copy without credentials, one-time codes or the given strings.
 */
export function redact(value, secrets = []) {
  const hidden = [...secrets].filter(Boolean);
  const codes = new RegExp(`(?<![0-9a-f])(${Object.values(DEMO_CODES).join("|")})(?![0-9a-f])`, "g");
  const clean = (/** @type {string} */ text) => hidden.reduce((t, secret) => t.split(secret).join("<redacted>"), text).replace(codes, "<code>").replace(/Bearer [^\s"\\]+/g, "Bearer <redacted>");
  const walk = (/** @type {any} */ v, /** @type {string} */ name) => {
    if (typeof v === "string") {
      return name === "authorization" ? "<redacted credential>" : name === "code" ? "<code>" : clean(v);
    }
    if (Array.isArray(v)) {
      return v.map((entry) => walk(entry, name));
    }
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, entry]) => [k, walk(entry, k.toLowerCase())]));
    }
    return v;
  };
  return walk(value, "");
}

/**
 * @param {import("@playwright/test").TestInfo} info - The test.
 * @param {string} name - The file's name, starting with the check it belongs to.
 * @param {Record<string, unknown>} data - What was seen.
 * @param {string[]} [secrets] - Strings to take out.
 */
export async function evidence(info, name, data, secrets) {
  if (!KEEPS.has(info.project.name)) {
    return;
  }
  await mkdir(EVIDENCE, { recursive: true });
  await writeFile(`${EVIDENCE}${name}.${info.project.name}.json`, `${JSON.stringify(redact(data, secrets), null, 2)}\n`);
}

/**
 * @param {import("@playwright/test").Page | import("@playwright/test").Locator} target - What to photograph.
 * @param {import("@playwright/test").TestInfo} info - The test.
 * @param {string} name - The file's name.
 */
export async function photo(target, info, name) {
  if (!KEEPS.has(info.project.name)) {
    return;
  }
  await mkdir(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.${info.project.name}.png` });
}
