// What "a two-agent network with its manifest on HTTPS" asks of a site, checked from its public files only.
import { expect } from "@playwright/test";

/**
 * @param {(url: string) => Promise<{ status: number, headers: Record<string, string>, text: string }>} get - One public file.
 * @param {Record<string, string>} sites - Origin by site folder name.
 * @returns {Promise<Array<Record<string, unknown>>>} What was found, site by site. The voucher-only site has no agents.
 */
export async function checkManifests(get, sites) {
  // Side by side: against the hosted sites, one request after another took longer than a test may.
  return Promise.all(
    Object.entries(sites)
      .filter(([site]) => site !== "pca-vouchers")
      .map(async ([site, origin]) => {
        expect(origin.startsWith("https://"), origin).toBe(true);
        const url = `${origin}/agent-manifest.json`;
        const [reply, links] = await Promise.all([get(url), get(`${origin}/links.json`)]);
        expect(reply.status, url).toBe(200);
        expect(reply.headers["access-control-allow-origin"], url).toBe("*");
        expect(links.status, `${origin}/links.json`).toBe(200);
        const networks = await Promise.all(
          JSON.parse(reply.text).networks.map(async (/** @type {{ name: string, hocon: string }} */ network) => {
            const at = new URL(network.hocon, url);
            const file = await get(at.href);
            expect(file.status, at.href).toBe(200);
            expect(file.headers["access-control-allow-origin"], at.href).toBe("*");
            return { name: network.name, url: at.href, agents: JSON.parse(file.text).tools.map((/** @type {{ name: string }} */ t) => t.name) };
          }),
        );
        expect(Math.max(...networks.map((n) => n.agents.length)), `${site} publishes a network of at least two agents`).toBeGreaterThanOrEqual(2);
        return { site, origin, manifest: { url, status: reply.status, cors: reply.headers["access-control-allow-origin"], hsts: reply.headers["strict-transport-security"] ?? null }, networks };
      }),
  );
}
