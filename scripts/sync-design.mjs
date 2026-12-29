// Copy the shared look (packages/design) into every site as design/.
//
// Usage: node scripts/sync-design.mjs          copy
//        node scripts/sync-design.mjs --check  exit 1 when a copy differs

import { cp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The sites that wear the shared look. */
export const DESIGN_SITES = Object.freeze(["hours-wallet", "juniper-coverage", "tri-river-food", "riverbend-health", "pca-vouchers", "helping-hands-hub"]);

/** The files each site gets. */
export const DESIGN_FILES = Object.freeze(["open-ledger.css", "assistant.css", "office.css", "icons.svg", "seal.js", "seal3d.js", "fonts/display.woff2", "fonts/sans.woff2", "fonts/sans-ext.woff2", "fonts/OFL.txt"]);

/** @returns {Promise<string[]>} The copied files that are missing or differ from their source. */
export async function designDrift() {
  /** @type {string[]} */
  const wrong = [];
  for (const site of DESIGN_SITES) {
    for (const file of DESIGN_FILES) {
      const source = await readFile(path.join(ROOT, "packages/design", file));
      const copy = await readFile(path.join(ROOT, "sites", site, "design", file)).catch(() => null);
      if (copy === null || !source.equals(copy)) {
        wrong.push(`sites/${site}/design/${file}`);
      }
    }
  }
  return wrong;
}

/** Copy the files into every site. */
export async function syncDesign() {
  for (const site of DESIGN_SITES) {
    const target = path.join(ROOT, "sites", site, "design");
    await rm(target, { recursive: true, force: true });
    for (const file of DESIGN_FILES) {
      await cp(path.join(ROOT, "packages/design", file), path.join(target, file));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const wrong = await designDrift();
    if (wrong.length > 0) {
      console.error(`These copies differ from packages/design. Run node scripts/sync-design.mjs\n${wrong.join("\n")}`);
      process.exitCode = 1;
    }
  } else {
    await syncDesign();
    console.log(`design copied into ${DESIGN_SITES.length} sites`);
  }
}
