# Juniper Coverage Office (fictional)

> **FICTIONAL STATE: DEMO DATA.** The State of Juniper and the Juniper Coverage Office are invented for
> the "Eighty Hours: Open Ledger" demonstration. The rules, form, organizations, registration numbers
> (`99-10000xx`) and case references on this site are made up. Nothing here is legal advice, and no real
> case data is, or should ever be, in this repository.

The **relying-party** site of the demo. It publishes what a member's device and a caseworker's browser
need, and decides nothing:

* the Medicaid community engagement **rules** as data (`/rules/medicaid-ce.json`), plus a SNAP stub;
* the state's **form template** (`/forms/community-engagement-report.html`);
* the **trust anchors** (`/trust/anchors.<profile>.json`): who Juniper trusts, with every voucher;
* the **caseworker verify page** (`/verify.html#<fragment>`), which runs the verifier in the browser;
* a human page and one assistant network, `juniper_coverage` (`coverage_desk` calling `rules_guide`).

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `styles.css` | The human page. Static HTML, no script except the assistant's. |
| `coverage.js` | The facts the page shows, as data, and `getCoverageInfo()`, the function the one action wraps. Tests check page, data, bundle and anchors agree. |
| `site-actions.js`, `site.js` | The one read action `get_coverage_info` (no write, no confirmation dialog) and the assistant mount. |
| `juniper_coverage.hocon` | Source of the network. `*.network.json`, `agent-mcp.json`, `.well-known/nsdeploy*.json`, `bridge/` are **generated**: `node scripts/build-networks.mjs sites/juniper-coverage [--check]`. |
| `agent-manifest.json`, `links.json` | The manifest. Beyond the skill's keys it has `rules`, `form` and `trust` (below). |
| `rules/`, `forms/` | The published rules bundles and the form template (copies of the ledger's test fixtures, which the tests pin). |
| `trust/` | **Generated** by `node scripts/make-trust-anchors.mjs` (never edit): anchors, vouchers, signer pin. `.well-known/attest-keys.json` is Juniper's state-registry public key. |
| `verify.html`, `verify.js`, `verify-core.js`, `verify-ui.js` | The caseworker page. |
| `ledger/`, `runtime/` | Copies, enforced by tests: `ledger/` is byte-identical (`node scripts/sync-ledger.mjs sites/juniper-coverage`); `runtime/` is the skill's runtime plus `patches/wallet` (`node scripts/sync-runtime.mjs sites/juniper-coverage`). With no key, the assistant uses the demo's free model proxy, limited each month; a visitor's own key goes only to their provider, never to the proxy. |
| `tests/` | `pnpm --filter @ohl/site-juniper-coverage test`. The browser test is in `e2e/` (`pnpm e2e`). |

## Run it locally

```shell
node scripts/dev-world.mjs juniper     # http://127.0.0.1:8081/
```

The caseworker check needs the organizations running too: `tri-river` (8082) and `riverbend` (8083). The
anchors' local profile names those fixed ports, and the page refuses an anchors file whose
`juniper_origin` is not the page's own origin.

## Contract for the manifest

```text
rules.medicaid / rules.snap : { path, program, version, status: "published"|"stub", bundle_hash, integrity }
form                        : { path, integrity }
trust                       : { anchors: { local, hosted }, verify_page }
```

`bundle_hash` is the ledger's `bundleHash` (SHA-256 over the canonical JSON, hex) of the served bundle;
`integrity` is `sha256-<base64>` of the exact served bytes. A test checks both against the served file.
A wallet pins `bundle_hash`, and asks the member again when it changes.

## The trust anchors (for the wallet, T18, and the verify page, T17)

`trust/anchors.local.json` and `anchors.hosted.json` are `trust-anchors.v1`, built by
`scripts/make-trust-anchors.mjs` (`--check` is part of `node scripts/check-all.mjs`). They hold the pinned
signers, the fictional BMF snapshot, one entry per issuer **keyed by (origin, network)** with its
`base_path`, `ein`, and its **vouchers**, and one entry per umbrella with its members, signer and
signed capacity voucher. `@ohl/ledger/anchors` has `validateAnchors`, `vouchersFor` and
`createVerifyContext` that turn them into a verifier context.

**Where vouchers come from.** The relying party's anchors are the source. A wallet or page attaches
`vouchersFor(anchors, origin, network)` to a bundle; it never trusts vouchers a submitter or an issuer
sends. Standalone copies, byte-identical to the embedded ones, are served at

* state binding: `/trust/vouchers/<profile>/<network>.json` on this site;
* PCA binding: `/vouchers/<profile>/<network>.json` on `pca-vouchers`;
* umbrella capacity: `/vouchers/<profile>/<network>.json` on `tri-river-food` (`tri_river_food.json` is the umbrella aggregate).

**Totals come from the published logs.** Each issuer publishes `/.well-known/attest-entries.json`: a signed
tree head and one entry per leaf (`leaf_hash`, `month`, `hours`, `supersedes`), with nothing about a person.
The verifier adds a month's hours from those entries, counting a replaced statement once, and compares that
with the vouched capacity; for an umbrella it sums its members. A signed total that disagrees with the
entries fails.

## The verify page

`verify.html#<fragment>` where `<fragment>` is `buildQrFragment(bundle, salt)` from `@ohl/ledger/qr`
(deflate-raw + base64url of the canonical `{v:1, bundle (without vouchers), salt}`). The page reads
`location.hash` in the browser, so the fragment is never sent. It fetches only the anchors file from its
own origin and, for issuers on the anchors, `/.well-known/attest-keys.json` and `attest-entries.json`. It
uses `credentials: omit`, `referrerPolicy: no-referrer`, `cache: no-store`, no cookies, no storage and no
analytics. The typed case reference is trimmed, compared with the statement's salted commitment
(`verifySubjectBinding`) and kept in the page. Every sentence on the result is fixed copy, written with
`textContent`; a verdict's own text is never shown. A passing result is evidence for a caseworker. It does
not decide eligibility.

## When hosted

Publish the site folder without `tests/`, `README.md`, `package.json`, `node_modules/` and the `*.hocon`
source (the local dev server already answers 404 for those). Use HTTPS and the `_headers` file in this
folder. **Replace the placeholders before hosting**: the site is `https://juniper-coverage.pages.dev`, the
wallet is `https://hours-wallet.pages.dev`, and the hosted anchors name `riverbend-health.pages.dev` and
`tri-river-food.pages.dev`. Next, replace them with your real origins in `scripts/make-trust-anchors.mjs`,
generate the signer keys for the hosted deployment (the demo keys are local), re-run it, update
`connect-src` in `verify.html` and re-run the tests. Vouchers expire on 2027-11-01.

The local demo world listens on `http://127.0.0.1:8081` (this site), `8082` (Tri-River), `8083`
(Riverbend) and `8084` (PCA vouchers); the wallet is `http://localhost:8080`.

## Limits

* The site and its assistant cannot look up, decide or change anyone's eligibility, case, coverage or
  exemption, and take no documents. The state's records lookup is a separate service.
* The caseworker page verifies **one statement per scan**: it does not track hours across several
  statements in a packet, nor repeats across scans. It shows reuse as "not checked".
* **The issuer does not check the case reference against the volunteer.** Whoever holds a volunteer's code
  chooses the case reference. A later request with another reference replaces the earlier statement, so at
  any time one statement per volunteer and month passes.
* **What the published log does not catch.** No monitor keeps earlier copies, so an issuer that shows
  different logs to different people, or drops entries later, is not caught. Hours that are false but
  within the vouched capacity are not caught by any check.
* The verifier reads at most 20,000 log entries (4 MiB): there is no paging.
* **An issuer may attest only the kind it is pinned for** (`kind` in the anchors: `hours` or
  `exemption`). The relying party's `issuerKind` hook supplies it, never the bundle; a mismatch, or no
  answer, fails the `binding` check with its own reason. The verdict still has the same eight checks.
* `packages/ledger/src/binding.js` is shared with the frozen v1 verifier. v1's source (`verify-v1.js`) is
  untouched, but the shared key counting became stricter: one key pinned under two ids counts once.
* The state registry's issuing worker is not mounted in the dev world; its vouchers are pre-signed.
