// Where Hours Wallet's neighbours are. The local profile names the demo world's fixed ports
// (scripts/world-config.mjs); the hosted profile names the *.pages.dev placeholders that
// scripts/make-trust-anchors.mjs also uses. Replace them together when hosting.

/** The local demo world (the wallet itself is http://localhost:8080). */
export const LOCAL = Object.freeze({
  profile: "local",
  juniperOrigin: "http://127.0.0.1:8081",
  stateEndpoint: "http://127.0.0.1:8086/mcp",
  // The counterfeit test site. Only the proof page's error drills ever name it.
  drillOrigin: "http://127.0.0.1:8085",
});

/** The hosted placeholders. */
export const HOSTED = Object.freeze({
  profile: "hosted",
  juniperOrigin: "https://juniper-coverage.pages.dev",
  stateEndpoint: "https://juniper-state.pages.dev/mcp",
  drillOrigin: "https://helping-hands-hub.pages.dev",
});

/**
 * The demo's published identity. PUBLIC AND FICTIONAL, not a secret: every visitor is the same made-up member with
 * the same public codes, so for the sample notice's case every browser uses this value in place of its own private
 * secret. All of them then send one commitment, which the demo's organizations have registered (scripts/demo-identity.mjs).
 * Any other case number uses the browser's own random secret.
 */
export const DEMO_IDENTITY = Object.freeze({
  caseRef: "JNP-2026-0041873",
  secret: "0123456789abcdef".repeat(4),
});

/** The longest statement a member may paste, in characters. */
export const MAX_PASTE_CHARS = 65_536;

/** The most statements the wallet keeps (the state's receipt takes at most 20). */
export const MAX_STATEMENTS = 20;

/**
 * @param {string} hostname - The page's host name.
 * @returns {"local" | "hosted"} "local" for localhost and 127.0.0.1, otherwise "hosted".
 */
export function profileFor(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" ? "local" : "hosted";
}

/**
 * Make the wallet's configuration from the page's address and the manifest's `allowed_peers`.
 *
 * @param {{ hostname: string, allowedPeers: string[] }} input - The page's host name and the manifest's allowed peers.
 * @returns {{ profile: string, juniperOrigin: string, stateEndpoint: string, drillOrigin: string, demo: typeof DEMO_IDENTITY, allowedPeers: string[] }} The configuration.
 */
export function buildConfig({ hostname, allowedPeers }) {
  const base = profileFor(hostname) === "local" ? LOCAL : HOSTED;
  return { ...base, demo: DEMO_IDENTITY, allowedPeers: [...allowedPeers] };
}
