# Riverbend Community Health (fictional)

> **FICTIONAL ORGANIZATION: DEMO DATA.** Riverbend Community Health is invented for the "Eighty Hours:
> Open Ledger" demonstration. Every person, street address, phone number (`555-01xx`) and the EIN
> (`99-1000003`) on this site is made up. None of it belongs to a real organization. Nothing here is
> medical advice, and no real patient data is, or should ever be, in this repository.

A community health clinic website with one agent network and one attestation issuer. It is the
**exemption attester** of the demo: when a clinician agrees, the clinic's issuing service gives a
patient a signed statement of **one exemption category and a valid-until date**, and nothing else.
The page's promise, repeated in the assistant's instructions and pinned by tests: *we confirm a
category, never your diagnosis.*

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `styles.css` | The human page. Static HTML, no script except the assistant's. The clinic, its front-desk hours, the state's exemption categories (which ones the clinic can confirm), how a confirmation works, what the statement holds and never holds. |
| `clinic.js` | The facts the page shows, as data, and `getClinicInfo()`, the one function the action wraps. The tests check that page and data agree. |
| `site-actions.js` | Registers the one action, `get_clinic_info` (read, no arguments). |
| `site.js` | Mounts the assistant (from the skill's template). No irreversible action, so no confirmation dialog. |
| `riverbend_health.hocon` | Source of the one network. |
| `*.network.json`, `agent-mcp.json`, `.well-known/`, `bridge/` | **Generated** by the build. Do not edit. |
| `agent-manifest.json`, `links.json` | The origin-root manifest that publishes the network. |
| `runtime/` | The skill's browser runtime plus `patches/wallet`, built with `node scripts/sync-runtime.mjs sites/riverbend-health` (see `patches/wallet/README.md`). |
| (not in this folder) | The clinic's issuer config is `workers/issuer/instances/riverbend-health/riverbend.config.json`, outside the served folder (see "Issuer"). |
| `tests/` | Node tests (`pnpm --filter @ohl/site-riverbend-health test`, or `node --test "tests/*.test.mjs"` from this folder). |

No `ledger/` copy is included: this site verifies nothing in the browser.

## Run it locally

From the repository root:

```shell
node scripts/dev-world.mjs riverbend
```

This serves the site at **http://127.0.0.1:8083/** with the skill's own `serve_site.mjs` (CORS on the
public files only) and runs the clinic's issuer in the same process under `/riverbend/`, with an
in-memory log and a throwaway key from the git-ignored `.dev-keys/`. Ports and host names for the
whole demo world are in `scripts/world-config.mjs`; the wallet is `http://localhost:8080`, on a
different host name so the runtime's loopback key cookie does not reach this site.

Codes are hidden. The fixed demo codes for the fictional patients are in
`scripts/world-config.mjs` (Maria, who has **no** exemption, and one patient who has one); everyone else
gets a random code each start. To print all of them to the console:

```shell
DEV_SHOW_CODES=1 node scripts/dev-world.mjs riverbend
```

To rebuild the generated files after editing the `.hocon` or the manifest:

```shell
node scripts/build-networks.mjs sites/riverbend-health            # write
node scripts/build-networks.mjs sites/riverbend-health --check    # verify, writes nothing
```

To check from another site's point of view, with the site served:

```shell
node .claude/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:8083/riverbend_health
```

## The network

| Network | URL (local) | Agents |
| --- | --- | --- |
| `riverbend_health` | `http://127.0.0.1:8083/riverbend_health` | `front_desk` calls `exemption_clerk`. |

It calls no other site, so `allowed_peers` is empty and the policy is closed. It has no
`{partner_rules}` block, the same as the Tri-River umbrella network, which also calls no partner;
`{peer_rules}` and `{cruse_rules}` are the skill's, word for word.

### What it can and cannot do

It can: say what the clinic does, read the front desk's name, phone number and hours, list the state's
exemption categories and which the clinic can confirm, and explain step by step how a patient gets a
confirmation, what the statement holds and what it never does.

It **cannot, and says so**: issue, look up, check or reveal anyone's exemption, record or diagnosis
(the issuing service does that when **Hours Wallet** calls it with the front desk's code, never
the assistant); ask for, repeat or guess a diagnosis or any health detail; take bookings; give medical
advice; see the roster. Its instructions contain no patient, ID, code, note or date, and tests enforce
it. The one action, `get_clinic_info`, is read-only and returns only what the page already shows.

## Issuer

`workers/issuer/instances/riverbend-health/riverbend.config.json` is kept outside the site folder: a
site folder is served as it is, and a roster must never be published with it. It holds the
non-secret `IssuerConfig` fields: `origin`, `network`, `ein`, `logId`, `basePath`, `roster`,
`capacityByPeriod` (empty: an exemption has no hours), `pointOfContact`, `allowedOrigins`, `vouchers`,
`debug` and `allowedExemptionCategories`.

* **It returns only `exemption_category` and `valid_until`.** An exemption attestation has no hours and
  no other health data; a test pins the exact field list of what is issued.
* `allowedExemptionCategories` is exactly the `exemption_categories` of the state's Medicaid rules
  bundle (`packages/ledger/test/fixtures/medicaid-ce-bundle.json`), and a test asserts they are equal.
  The issuer refuses to start when a roster exemption uses a category outside the list.
* **Roster members.** Maria is on the roster with **no** exemption, so asking for any month gets
  `no_record_for_period`: her story goes on to closing the gap another way. Two other fictional patients
  have an exemption for the alternate path.
* **`private_note`.** A roster entry may carry a private clinical note. The issuer checks that it is a
  string and then never reads it again: it is not in an attestation, the log, a proof, a debug response,
  a `.well-known` file or an error body. Tests sweep every route for the seeded note's text. The
  committed notes are fictional. **A real deployment must not keep clinical notes in this file or in
  `ISSUER_CONFIG`: leave `private_note` out of anything that is deployed.**
* `origin` is the placeholder **`https://riverbend-health.pages.dev`**: replace it with the real origin
  when deploying. `allowedOrigins` holds the wallet's placeholder **`https://hours-wallet.pages.dev`**;
  replace it with the wallet's real origin.
* `vouchers` is empty. The trust-anchor script (a later task) fills it with the state provider
  registry's and the Primary Care Association's signed binding vouchers. **Every voucher must name
  `issuer_network` (`riverbend_health`)**; the dev world refuses to start against one that does not.
* `debug` is `false`. The local harness sets it to `true` and nothing else.
* The **public key** is added to the deployed `ISSUER_CONFIG` from the key made for the issuer. The
  **private key** (`ISSUER_PRIVATE_JWK`) and the **codes** (`ISSUER_CODES`) are secrets set at deploy
  time. None of them is in this repository; a test fails if one appears.

Issuer routes to put on this origin when hosted: `/riverbend/issue`, `/riverbend/proof` and
`/riverbend/.well-known/attest-*.json`. The page and everything else are static.

## When hosted

Publish the site folder without `tests/`, `README.md`, `package.json`, `node_modules/` and the `*.hocon`
source. The local dev server (`scripts/dev-world.mjs`) already answers 404 for those, so a local run
shows what a clean deploy serves. Use HTTPS. Set these headers with the real file names
(Netlify-style `_headers`):

```text
/agent-manifest.json
  Access-Control-Allow-Origin: *
/riverbend_health.network.json
  Access-Control-Allow-Origin: *
/links.json
  Access-Control-Allow-Origin: *
/agent-mcp.json
  Access-Control-Allow-Origin: *
/.well-known/nsdeploy.json
  Access-Control-Allow-Origin: *
/.well-known/nsdeploy-agent.json
  Access-Control-Allow-Origin: *
/runtime/sandbox-worker.js
  Content-Security-Policy: default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'
```

Do not add `Access-Control-Allow-Origin` to the issuer routes: the Worker answers CORS itself. Send no
`X-Frame-Options` or `frame-ancestors` for `bridge/`. If you add a Content-Security-Policy, allow the LLM
router (`https://api.otari.ai`) in `connect-src`.

**Before hosting, replace the local origin.** Nothing in the network names `http://127.0.0.1:8083`
(it calls no other site), but a site that links to this one will: replace it with the hosted
`https://riverbend-health.pages.dev` (or the real origin) in that site's `allowed_peers`, tools and
`link_labels`, then run `check_partner.mjs` on the hosted URL.

## Privacy

With no key of the visitor's own, the assistant sends the visitor's messages, and the page data it reads, to the demo's
free model proxy (`workers/wallet-proxy`) and on to a model provider. With the visitor's own key they go to the provider
the visitor chooses, and the key never goes to the proxy. The page asks visitors not to type health details into it. The
page itself sends nothing.
To try your own key: use a key with a low spending limit, then select **Delete setup** under **Advanced
settings (optional)** and close the tab, because the tab keeps using the key until it is closed. On
`localhost` and `127.0.0.1` the runtime also saves keys in a cookie any local site on that host name can
read.

## Limits

* Static hosting only, with the skill's runtime plus `patches/wallet`.
* This site has no write and no irreversible action.
* The network files, including instructions, are public.
* The exemption category is the clinic's statement; whether it satisfies a program is decided by the
  state's rules engine and a caseworker, not by this site.
* Not checked with a live model. The free route is checked in Chromium with a scripted model
  (`e2e/tests/site-assistants.spec.mjs`).
