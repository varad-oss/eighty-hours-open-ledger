// §6 check 1: each agent site publishes a network of two or more agents, and its manifest is served over HTTPS.
//
// HTTPS cannot be proven before the sites are hosted. The first test is a REHEARSAL: the built files under their built
// headers, at made-up https addresses answered inside the test (support/hosted.mjs). The second asks the addresses in
// deploy/origins.json, and runs only with OHL_HOSTED=1.
import { expect, test } from "@playwright/test";

import { loadOrigins } from "../../scripts/origins.mjs";
import { evidence } from "../support/evidence.mjs";
import { hostedRehearsal, SITES } from "../support/hosted.mjs";
import { checkManifests } from "../support/manifests.mjs";
import { NOW } from "../support/wallet-world.mjs";

test("rehearsal (not hosted): every agent site's built manifest and networks, at https addresses, with CORS", async ({}, info) => {
  const hosted = await hostedRehearsal({ now: () => NOW });
  try {
    const report = await checkManifests(hosted.get, SITES);
    expect(report).toHaveLength(5);
    await evidence(info, "check-1-rehearsal-manifests", { note: "REHEARSAL: the built files and headers, answered inside the test. See check-1-hosted-manifests for the live addresses.", sites: report });
  } finally {
    await hosted.close();
  }
});

test("hosted: the manifests are on HTTPS at the addresses in deploy/origins.json", async ({ request }, info) => {
  test.skip(process.env.OHL_HOSTED !== "1", "not hosted: set OHL_HOSTED=1 to check the live sites in deploy/origins.json.");
  const { sites } = await loadOrigins();
  const report = await checkManifests(async (url) => {
    const reply = await request.get(url, { headers: { origin: sites["hours-wallet"] } });
    expect(reply.url().startsWith("https://")).toBe(true);
    return { status: reply.status(), headers: reply.headers(), text: await reply.text() };
  }, sites);
  await evidence(info, "check-1-hosted-manifests", { sites: report });
});
