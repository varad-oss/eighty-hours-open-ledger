// The published rules, form and trust files: what is served, and that the manifest's hashes are the hashes of what is served.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";

import { renderAttestationRows, renderForm } from "@ohl/ledger/form";
import { bundleHash, evaluate, loadBundle } from "@ohl/ledger/rules";

import { startSite } from "../../../scripts/dev-world.mjs";
import { FIXTURE_DIR, SITE_DIR, readJson } from "./site_harness.mjs";

/** @type {any} */
let site;
before(async () => {
  site = await startSite({ dir: SITE_DIR, port: 0, publicCors: true });
});
after(async () => {
  await site.close();
});

/** @param {Uint8Array} bytes @returns {string} The SRI string "sha256-<base64>". */
const sri = (bytes) => `sha256-${createHash("sha256").update(bytes).digest("base64")}`;

/** @param {string} path @returns {Promise<{ res: Response, bytes: Uint8Array }>} What the server sends for a path. */
async function served(path) {
  const res = await fetch(`${site.origin}${path}`);
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

test("GET /rules/medicaid-ce.json is served as JSON with CORS, and the manifest publishes its hashes", async () => {
  const manifest = await readJson("agent-manifest.json");
  const entry = manifest.rules.medicaid;
  assert.equal(entry.path, "./rules/medicaid-ce.json");
  assert.equal(entry.status, "published");
  assert.equal(entry.program, "medicaid");
  const { res, bytes } = await served("/rules/medicaid-ce.json");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("content-type") ?? "", /json/);
  const bundle = JSON.parse(new TextDecoder().decode(bytes));
  // The ledger's own bundleHash of the served bundle is the manifest's hash...
  assert.equal(await bundleHash(bundle), entry.bundle_hash);
  assert.match(entry.bundle_hash, /^[0-9a-f]{64}$/);
  // ...and the SRI string covers the exact bytes served, so a consumer can pin either one.
  assert.equal(sri(bytes), entry.integrity);
  assert.equal(bundle.version, entry.version);
  assert.equal(bundle.program, "medicaid");
  const loaded = await loadBundle(bundle, entry.bundle_hash);
  assert.equal(loaded.changed, false);
  assert.equal(loaded.hash, entry.bundle_hash);
});

test("a changed bundle no longer matches the manifest's hash (the wallet would ask for consent again)", async () => {
  const manifest = await readJson("agent-manifest.json");
  const { bytes } = await served("/rules/medicaid-ce.json");
  const bundle = JSON.parse(new TextDecoder().decode(bytes));
  bundle.requirement_hours_per_month = 79;
  assert.notEqual(await bundleHash(bundle), manifest.rules.medicaid.bundle_hash);
  assert.equal((await loadBundle(bundle, manifest.rules.medicaid.bundle_hash)).changed, true);
  // The SRI notices a single changed byte.
  const changed = new Uint8Array(bytes);
  changed[changed.length - 2] ^= 1;
  assert.notEqual(sri(changed), manifest.rules.medicaid.integrity);
});

test("the served Medicaid bundle drives the engine: 80 hours meets it, 79 does not", async () => {
  const { bytes } = await served("/rules/medicaid-ce.json");
  const { bundle } = await loadBundle(JSON.parse(new TextDecoder().decode(bytes)));
  const input = (/** @type {number} */ hours) => ({ period: { start: "2026-10-01", end: "2026-10-31" }, verified: [{ kind: "hours", hours, activity_type: "community_service" }], stateRecords: {} });
  assert.equal(evaluate(bundle, input(80)).met, true);
  const short = evaluate(bundle, input(79));
  assert.equal(short.met, false);
  assert.equal(short.shortfall, 1);
});

test("the SNAP placeholder is a valid bundle, labelled a stub in the manifest, with its own hashes", async () => {
  const manifest = await readJson("agent-manifest.json");
  const entry = manifest.rules.snap;
  assert.equal(entry.status, "stub");
  assert.equal(entry.program, "snap");
  const { res, bytes } = await served("/rules/snap-abawd.json");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const bundle = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(await bundleHash(bundle), entry.bundle_hash);
  assert.equal(sri(bytes), entry.integrity);
  assert.equal((await loadBundle(bundle, entry.bundle_hash)).bundle.program, "snap");
  assert.notEqual(entry.bundle_hash, manifest.rules.medicaid.bundle_hash);
});

test("the state's form template is the ledger's, served with CORS, and its hash is in the manifest", async () => {
  const manifest = await readJson("agent-manifest.json");
  assert.equal(manifest.form.path, "./forms/community-engagement-report.html");
  const { res, bytes } = await served("/forms/community-engagement-report.html");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(sri(bytes), manifest.form.integrity);
  const fixture = await readFile(new URL("juniper-ce-form.html", `file://${FIXTURE_DIR}`));
  assert.equal(Buffer.from(bytes).equals(fixture), true, "the published form differs from the ledger's fixture");
});

test("the form template fills with the ledger's renderer, and a hostile value is escaped", async () => {
  const { bytes } = await served("/forms/community-engagement-report.html");
  const template = new TextDecoder().decode(bytes);
  const data = {
    legal_name: '<img src=x onerror="alert(1)">',
    case_ref: "JNP-2026-0041873",
    program: "Medicaid",
    period_start: "2026-10-01",
    period_end: "2026-10-31",
    attestation_rows: renderAttestationRows([{ organization: "Northgate", activity: "community_service", dates: "2026-10-01 to 2026-10-31", hours: 52, contact: "<b>x</b>" }]),
    total_hours: 52,
    qr_note: "Scan a QR code to check a statement.",
  };
  const html = renderForm(template, data, { rawFields: ["attestation_rows"] });
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.ok(!html.includes("<b>x</b>"));
  assert.ok(!html.includes("{{"));
  assert.match(html, /Fictional form for software testing/);
});

test("the trust files are served with CORS: the anchors for both profiles, the signer keys and pins and every voucher", async () => {
  for (const path of [
    "/trust/anchors.local.json",
    "/trust/anchors.hosted.json",
    "/trust/signer-pin.json",
    "/trust/vouchers/index.json",
    "/trust/vouchers/local/northgate_pantry.json",
    "/trust/vouchers/hosted/riverbend_health.json",
    "/.well-known/attest-keys.json",
  ]) {
    const { res } = await served(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("access-control-allow-origin"), "*", path);
  }
  const manifest = await readJson("agent-manifest.json");
  assert.deepEqual(manifest.trust, { anchors: { local: "./trust/anchors.local.json", hosted: "./trust/anchors.hosted.json" }, verify_page: "./verify.html" });
  const { validateAnchors } = await import("@ohl/ledger/anchors");
  for (const file of Object.values(manifest.trust.anchors)) {
    assert.deepEqual(validateAnchors(await readJson(/** @type {string} */ (file).slice(2))), { ok: true, errors: [] });
  }
});

test("the files that are not site content are not served", async () => {
  for (const hidden of ["/tests/rules.test.mjs", "/tests/site_harness.mjs", "/package.json", "/README.md", "/juniper_coverage.hocon", "/_headers", "/.env", "/node_modules/", "/trust/../package.json"]) {
    assert.equal((await fetch(`${site.origin}${hidden}`)).status, 404, hidden);
  }
});
