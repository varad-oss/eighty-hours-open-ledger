// Browser tests. Not part of `pnpm test`: run `pnpm e2e` from the repository root.
// The servers start inside the test files (fixed ports 8080 to 8086, the ones the local trust anchors and the site
// manifests name), so nothing else may be running on those ports, and only one run at a time.
// Every spec runs in Chromium. The interoperability checks, the pantry question and the home page's moving parts (CHECKS) also run at phone size, and in Firefox
// and WebKit when those browsers are installed (`pnpm exec playwright install firefox webkit`).
import { existsSync } from "node:fs";

import { defineConfig, firefox, webkit } from "@playwright/test";

const CHECKS = ["check-*.spec.mjs", "wallet-pantry-ready.spec.mjs", "home-motion.spec.mjs", "home-assistant.spec.mjs"];
const others = Object.entries({ firefox, webkit })
  .filter(([, type]) => existsSync(type.executablePath()))
  .map(([name]) => ({ name, testMatch: CHECKS, use: { browserName: /** @type {"firefox" | "webkit"} */ (name) } }));

export default defineConfig({
  testDir: "./tests",
  testMatch: "*.spec.mjs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  timeout: 30_000,
  use: { headless: true },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "phone", testMatch: CHECKS, use: { browserName: "chromium", viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true } },
    ...others,
  ],
});
