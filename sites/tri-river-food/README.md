# Tri-River Food Network (fictional)

> **FICTIONAL ORGANIZATIONS: DEMO DATA.** The Tri-River Food Network, Northgate Community Pantry and
> Riverside Community Kitchen are invented for the "Eighty Hours: Open Ledger" demonstration. Every
> person, street address, phone number (`555-01xx`), EIN (`99-1000001`, `99-1000002`) and volunteer
> on this site is made up. None of it belongs to a real organization.

A regional food bank network website with two member sites, three agent networks and two
attestation issuers. It is the pattern for the other demo sites: a human page that works with no
assistant, an optional assistant in the visitor's browser on the demo's free model proxy or the visitor's own key, and, for the
pantries, a signing service that issues volunteer-hour statements to Hours Wallet.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `northgate/index.html`, `riverside/index.html`, `styles.css` | The human pages. Static HTML, no script except the assistant's on the home page. Each pantry page has its shift table, rules, how hours get confirmed and a "volunteer portal" explanation. |
| `pantries.js` | The facts the pages show, as data, and `getPantryInfo()`, the one function the action wraps. The tests check that pages and data agree. |
| `site-actions.js` | Registers the one action, `get_pantry_info` (read). |
| `site.js` | Mounts the assistant on the home page (from the skill's template). No irreversible action, so no confirmation dialog. |
| `tri_river_food.hocon`, `northgate_pantry.hocon`, `riverside_kitchen.hocon` | Sources of the three networks. |
| `*.network.json`, `agent-mcp.json`, `.well-known/`, `bridge/` | **Generated** by the build. Do not edit. |
| `agent-manifest.json`, `links.json` | The one origin-root manifest that publishes all three networks. |
| `runtime/` | The skill's browser runtime plus `patches/wallet`, built with `node scripts/sync-runtime.mjs sites/tri-river-food` (see `patches/wallet/README.md`). |
| (not in this folder) | The pantries' issuer configs are `workers/issuer/instances/tri-river-food/{northgate,riverside}.config.json`, outside the served folder (see "Issuers"). |
| `tests/` | Node tests (`pnpm --filter @ohl/site-tri-river-food test`, or `node --test "tests/*.test.mjs"` from this folder). |

No `ledger/` copy is included: this site verifies nothing in the browser.

## Run it locally

From the repository root:

```shell
node scripts/dev-world.mjs tri-river
```

This serves the site at **http://127.0.0.1:8082/** with the skill's own `serve_site.mjs` (CORS on the
public files only) and runs both pantry issuers in the same process under `/northgate/` and
`/riverside/`, with in-memory logs and throwaway keys from the git-ignored `.dev-keys/`. Ports and
host names for the whole demo world are in `scripts/world-config.mjs`; the wallet is
`http://localhost:8080`, on a different host name so the runtime's loopback key cookie does not
reach this site.

Codes are hidden. The fictional volunteer Maria has the fixed demo codes `4821`
(Northgate) and `7305` (Riverside); everyone else gets a random code each start. To print all of
them to the console:

```shell
DEV_SHOW_CODES=1 node scripts/dev-world.mjs tri-river
```

To rebuild the generated files after editing a `.hocon` or the manifest:

```shell
node scripts/build-networks.mjs sites/tri-river-food            # write
node scripts/build-networks.mjs sites/tri-river-food --check    # verify, writes nothing
```

`scripts/build-networks.mjs` runs the skill's `build_network.mjs` once per network. The skill's
script compares each `.hocon` with the manifest's *first* network, so it cannot check the other two
networks of a multi-network manifest directly. The wrapper builds the first network against the
real manifest (so the discovery files and the bridge are the skill's own output) and each other
network against a temporary copy of the manifest in which that network comes first.

To check from another site's point of view, with the site served:

```shell
node .claude/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:8082/tri_river_food
node .claude/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:8082/northgate_pantry
node .claude/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:8082/riverside_kitchen
```

## The networks

All three are published from the manifest at the origin root. A network's URL is the origin, then its
name.

| Network | URL (local) | Agents |
| --- | --- | --- |
| `tri_river_food` | `http://127.0.0.1:8082/tri_river_food` | `network_desk`. The assistant on this site's home page. |
| `northgate_pantry` | `http://127.0.0.1:8082/northgate_pantry` | `volunteer_desk` calls `hours_clerk` and the umbrella network. |
| `riverside_kitchen` | `http://127.0.0.1:8082/riverside_kitchen` | `volunteer_desk` calls `hours_clerk` and the umbrella network. |

Each pantry's `volunteer_desk` has one MCP tool, `statement_readiness({period})`, served by that pantry's
issuing service at `<origin>/northgate/.well-known/mcp` (or `/riverside/...`). It says whether the
month's roster is posted, whether the next month's is, the earliest day a statement can be requested and the coordinator to call:
facts only the pantry has. It reads nothing about any volunteer and writes nothing. It is public and
needs no login. The wallet asks the member before each call: in the chat, on a card with the tool and its arguments; for
the button in step 4, once, for exactly this tool and month.

Both pantry networks list `tri_river_food` as a partner tool on the **same origin** (the multi-hop
demo: "what other sites are in the network?"). The runtime gives a partner on the caller's own
origin no consent card, so when one pantry network asks the umbrella network there is no card. That
is expected. When Hours Wallet (another origin) runs a pantry network, the wallet's visitor does see a
card for the pantry; the hop to the umbrella is then judged against the pantry's own `allowed_peers`.
Peer runs get no `website_*` tools, so the pantry agents' instructions state a few stable facts that
also appear on the pantry's page (the weekdays and kinds of shift, the guardian-form rule, "no sign-up
form") and the tests check each against the page and `pantries.js`.

### What they can and cannot do

They can: say what the network and each member site do, read the shift schedule, the volunteer rules,
the coordinator's phone number and the declared monthly capacity, and explain step by step how a
volunteer gets hours confirmed.

They cannot, and say so: issue, look up, check or change anyone's hours, statements or codes (the
issuing service does that when **Hours Wallet** calls it with the coordinator's code, never
the assistant); take shift sign-ups or donations; see the roster. Their instructions contain no hours,
no names and no codes, and tests enforce it. The one action, `get_pantry_info`, is read-only and
returns only what the pages already show.

## Issuers

Issuer configs are kept in `workers/issuer/instances/<site>/<issuer>.config.json`, **not** in the site folder: a site folder is served as it is, and a roster with hours must never be published with it. Later sites copy this pattern and add a recipe to `RECIPES` in `scripts/dev-world.mjs`.

`workers/issuer/instances/tri-river-food/<pantry>.config.json` holds the issuer fields from `workers/issuer`'s `IssuerConfig` that are
not secret: `origin`, `network`, `ein`, `logId`, `basePath`, `roster`, `capacityByPeriod`,
`pointOfContact`, `allowedOrigins`, `vouchers` and `debug`.

* `origin` is the placeholder **`https://tri-river-food.pages.dev`**: replace it with the real
  origin when deploying. Likewise `allowedOrigins` holds the wallet's placeholder
  **`https://hours-wallet.pages.dev`**; replace it with the wallet's real origin.
* `vouchers` is empty. The trust-anchor script (a later task) fills it, for example with the umbrella's
  and the state office's signed vouchers. Because both pantries share one origin, **every voucher must
  name `issuer_network`** (`northgate_pantry` / `riverside_kitchen`): otherwise a sibling's voucher or an
  EIN claim could stand in. The dev world refuses to start against a voucher that does not.
* `debug` is `false`. The local harness sets it to `true` and nothing else.
* The **public key** (`publicJwk`) is added to the deployed `ISSUER_CONFIG` from the key made for the
  issuer. The **private key** (`ISSUER_PRIVATE_JWK`) and the **codes** (`ISSUER_CODES`, a JSON object
  of roster id to code) are secrets set at deploy time. None of them is in this repository; a test
  fails if one appears. The local harness uses throwaway keys from `.dev-keys/` and generated codes.
* Both pantries share one origin, so they share an attestation `issuer_origin`. They differ in EIN,
  `issuer_network`, base path, key and log. A verifier finds an issuer's key and umbrella by
  (origin, `issuer_network`), not by origin alone.

The issuer Worker routes to put on this origin when hosted are, for each pantry, `<basePath>/issue`,
`<basePath>/proof` and `<basePath>/.well-known/attest-*.json`. The pantry pages and everything else
are static.

## When hosted

Publish the site folder without `tests/`, `README.md`, `package.json`, `node_modules/` and the `*.hocon` sources. The local dev server (`scripts/dev-world.mjs`) already answers 404 for those, for dotfiles other than `.well-known`, and for any file type a static site does not serve, so a local run shows what a clean deploy serves.
Use HTTPS. Set these headers with the real file names (Netlify-style `_headers`):

```text
/agent-manifest.json
  Access-Control-Allow-Origin: *
/tri_river_food.network.json
  Access-Control-Allow-Origin: *
/northgate_pantry.network.json
  Access-Control-Allow-Origin: *
/riverside_kitchen.network.json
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

Do not add `Access-Control-Allow-Origin` to the issuer routes: the Worker answers CORS itself, `*` on its
public read routes and the wallet's origin only on `/issue`. Send no `X-Frame-Options` or
`frame-ancestors` for `bridge/`. If you add a Content-Security-Policy, allow the LLM router
(`https://api.otari.ai`) in `connect-src`.

**Before hosting, replace the local origin.** The two pantry `.hocon` files name
`http://127.0.0.1:8082/tri_river_food` in `tools` and in `link_labels`, and the manifest's
`allowed_peers` is `http://127.0.0.1:8082`. Each pantry's `volunteer_desk.tools` also names its MCP
address on that origin. Replace them all with the hosted
`https://tri-river-food.pages.dev` (or the real origin), run the build, then run `check_partner.mjs` on the
hosted URLs. The tool name comes from the URL's last path segment, so `tri_river_food` stays.

## Linked site

The two pantry networks call `tri_river_food` on this origin. The consent card (shown only when
the caller is on another origin) names "Tri-River Food Network" and the first 140 characters of the
request. **Always allow** skips the card for every partner on that host until the page is reloaded. A
request holds one or two short sentences and the assistant is told never to put a name, email, phone
number or code in it, though the runtime does not filter it, so the visitor checks it on the card. The
partner network runs in the visitor's browser on the visitor's key with none of this site's tools, so
it cannot give live data, and a call costs more than the card's token estimate. The build prints a
warning for `tri_river_food`: its `allowed_peers` entry is used by the pantry networks, not by that
network. That is why it stays.

## Privacy

With no key of the visitor's own, the assistant sends the visitor's messages, and the page data it reads, to the demo's
free model proxy (`workers/wallet-proxy`) and on to a model provider. With the visitor's own key they go to the provider
the visitor chooses, and the key never goes to the proxy. The pages themselves send nothing. To try your own key: use a
key with a low spending limit, then select **Delete setup** under **Advanced settings (optional)** and close the tab,
because the tab keeps using the key until it is closed. On `localhost` and `127.0.0.1` the runtime also saves keys in a
cookie any local site on that host name can read.

## Limits

* Static hosting only, with the skill's runtime plus `patches/wallet`.
* This site has no write and no irreversible action.
* Only the front agent is offered `website_*` tools.
* Callers get no `website_*` tools, so live availability and bookings stay on the site's own page.
* A partner call runs on the visitor's model (the free assistant, or the visitor's key) after the visitor agrees, at most
  4 per message and 1 per partner.
* Under another host name, a partner that names this site may show the visitor a card for this site and run this network
  once more (not re-checked since the patches).
* The free assistant is limited each month and per connection each day, shared with the other sites of the demo.
* The visitor's own LLM provider must allow CORS.
* The network files, including instructions, are public.
