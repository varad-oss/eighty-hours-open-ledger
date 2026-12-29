# Hours Wallet (fictional demonstration)

A member's own page for the fictional State of Juniper's Medicaid work-requirement notice. It reads the notice, asks the
state's (simulated) records service what it knows, collects signed hours statements from two fictional pantries and a
fictional clinic, checks each in code on the device, applies the published rules, and fills in the state's own form with
one QR code per statement. Everyone and everything here is made up. It is not an official government service.

The home page (`index.html`) loads the same assistant once the visitor comes near it (`ui/home-chat.js`). It shares the wallet's
storage, but forms and codes are only handled in the wallet itself, and the assistant is told to send people there.

**The AI explains. Code decides.** Every step works with buttons alone. The optional assistant (chat) can only explain, and
the tools it can call return short verdict lines, never a signed statement, salt, member secret, code or the
verifier's own text. What the member types in the chat, and those short results, do leave the device: they go to the page's free AI server
and on to a model provider, or to the member's own provider. The page says so and asks members not to type codes or the
whole notice there.

## Proof panel

`proof.html`, linked from the foot of the wallet, is for a reader who doubts the claims above. It lists, from this tab only:
the model server in use and whether a key is set (never the key); every request the wallet made, with the names of the
fields sent and never their values; the four fields an organization receives (`roster_id`, `code`, `period`,
`subject_commitment`); every confirmation or consent shown and the answer; what the wallet's network would let through to a
partner (nothing); and four error drills that run the real runtime against the counterfeit site with a script in place of a
model.

The list is written by `netlog.js` where requests are made (fetch, windows, links, navigation) and kept in this tab's
session storage, at most 250 entries. "Delete my data and keys" clears it. It does not include the browser loading this
site's own pages and scripts. `tests/netlog.test.mjs` fails if a shipped script gains another way to reach a site.
The "ask it to repeat what it got" button uses the issuer's `/debug/last-request`, which holds one request for everyone:
it is on in the local world only and **must stay off when hosted**.

## Run it locally

    node e2e/support/wallet-world.mjs     # from the repository root: wallet, state worker, issuers, Juniper and the hub
    open http://localhost:8080

Fixed demo codes (fictional) are in `scripts/world-config.mjs`; the page's "Fill in Maria's demo values" buttons use them.
The state's records service (`workers/juniper`) is not part of `scripts/dev-world.mjs`; `e2e/support/wallet-world.mjs` serves
the same handler at 127.0.0.1:8086.

## Tests

    pnpm --filter @ohl/site-hours-wallet test   # core, i18n, actions, files
    pnpm e2e                                    # browser tests; screenshots go to docs/screenshots/wallet/

## Before hosting

- Replace the placeholder hosts (`*.pages.dev`, `ohl-wallet-proxy.example.workers.dev`) in `index.html` (CSP), `agent-manifest.json`
  (`allowed_peers`, `llm_router`), `config.js` (hosted profile, with the drills' counterfeit site `drillOrigin`), `proof.html` (CSP) and `hours_wallet.hocon` (`tools`, `link_labels`), then
  `node scripts/build-networks.mjs sites/hours-wallet`.
- The free default model needs `workers/wallet-proxy` deployed with this origin in `ALLOWED_ORIGINS`, its address in
  `llm_router.base_url` and in the CSP's `connect-src`. The runtime in this folder is the skill's runtime plus the eight patches
  in `patches/wallet/` (see its README): with `llm_router.keyless: true` the chat calls that address with no key, and a key the
  member adds goes only to `llm_router.byok_router`. If the proxy is not deployed, the page says its free assistant could not be
  reached and the member can add their own key. Rebuild this folder's runtime with
  `node scripts/sync-runtime.mjs sites/hours-wallet --patches patches/wallet`; `node scripts/check-all.mjs` fails if it drifts.
- The Spanish strings (`i18n/es.json`) need a check by a native speaker.
- `third_party/qrcode-generator.js` is qrcode-generator 1.4.4 (MIT), see `third_party/README.md`.
- The CSP allows inline styles (`style-src 'unsafe-inline'`) because the assistant runtime injects a style element. Scripts stay `'self'`.
