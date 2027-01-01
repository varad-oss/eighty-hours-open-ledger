# Eighty Hours: Open Ledger

A hackathon project. A fictional state, Juniper, asks some Medicaid members to show 80 hours of work or volunteering a
month. A member uses their own page (Hours Wallet) to read the notice, collect signed hour statements from the places
they volunteer, check them on their own device and fill in the state's form with a QR code per statement. A caseworker
scans a code and the state's page checks it. Five of the sites have an in-browser assistant built with the
`agentify-website` skill, and their agent networks can consult each other after the member agrees.

**The AI explains. Code decides.** Signatures, hours, capacity and eligibility rules are all code. The assistants explain.

Every person, company, record and number here is invented. It is not a government service.

## Current state (29 December 2026)

**Live** (free, no key, no sign-in):

- Hours Wallet, start here: <https://ohl-hours-wallet.pages.dev>
- Juniper Coverage Office, the state: <https://ohl-juniper-coverage.pages.dev>
- Tri-River Food, two pantries: <https://ohl-tri-river-food.pages.dev>
- Riverbend Health, a clinic: <https://ohl-riverbend-health.pages.dev>
- The association's vouchers: <https://ohl-pca-vouchers.pages.dev>
- The labelled counterfeit: <https://ohl-helping-hands-hub.pages.dev>

**Built, tested and hosted:**

- Six static sites in `sites/`: `hours-wallet` (the member; its home page has the assistant), `juniper-coverage` (the state: rules, form, caseworker
  verification), `tri-river-food` (two pantries that issue hour statements), `riverbend-health` (a clinic that issues an
  exemption), `pca-vouchers` (an association that vouches for organizations) and `helping-hands-hub` (a labelled
  counterfeit, a test fixture that must be refused).
- Three Workers in `workers/`: `issuer` (signs statements and publishes its log), `juniper` (the simulated state records
  desk, over MCP) and `wallet-proxy` (the free assistant's model proxy for every site with a chat, with a daily limit
  for all visitors together, a daily share per connection and a monthly cap).
- `packages/ledger`: the statement format, a Merkle log with signed heads, vouchers, a trust list pinned by hash and a
  verifier (version 2.1) with eight named checks.
- Agent networks. The wallet shows a consent card before it contacts another site's network or calls an MCP tool. A
  pantry's network can ask its own organization, over MCP, whether a month's roster is posted.
- For each person in the story, more than the statement itself: the member has a diary to compare with what was signed, a
  thirteen-question exemption check, letters filled in from checked facts, calendar reminders and an encrypted backup;
  the caseworker has [a desk](https://ohl-juniper-coverage.pages.dev/desk) that checks a whole report and gives one total;
  the coordinator has [a page](https://ohl-tri-river-food.pages.dev/coordinators) that adds up a month's sign-in sheet
  and lists the lines to fix.
- `packages/design`: the shared look (type, colour, the seal drawn from each statement's signature), copied into every site.
- `packages/stress`: a seeded evolutionary search that attacks the real issuer and verifier for false hours, next to
  random search and attacks written by hand. [What it found, and what it cannot find](https://ohl-juniper-coverage.pages.dev/stress).

**Not done:**

- **The automated tests use a scripted model.** The real one (Gemma 4 26B on Cloudflare Workers AI) was tried by asking a
  handful of questions, locally and on the live site (`docs/evidence/live/`). It chose the right tools in the last runs, but
  wording varies, and it has not been measured at scale. All visitors share one free daily allowance, roughly 45 to 100
  questions; when it is used up the page says so, and everything except the chat keeps working.
- The Spanish text has not been checked by a native speaker. No navigator, clinic or food bank has reviewed the form.

## The open agentic web spec and Neuro SAN

The sites are built against the [open agentic web spec](https://github.com/cognizant-ai-labs/agentic-web), MVP Profile
0.3. Each agent network is written in Neuro SAN HOCON and published as HOCON and as resolved JSON, next to the site's
`agent-manifest.json` and `links.json`. No Neuro SAN server runs: the `agentify-website` skill's runtime, with the
patches below, runs the agents in the visitor's browser. It reads a subset of HOCON (no includes, no substitutions).

### Published networks

A network can ask another site's network only after the visitor agrees on a card. `sly_data` is private data kept beside the chat: it is
not put into a model's prompt, and only the names a network lists under `allow.to_downstream.sly_data` may reach a peer.

| Network (live file) | Site | Agents | Peers it can ask | MCP tools | `sly_data` that may cross |
|---|---|---|---|---|---|
| [`hours_wallet`](https://ohl-hours-wallet.pages.dev/hours_wallet.network.json) | Hours Wallet | `navigator`, `notice_reader`, `evidence_finder`, `rules_explainer`, `language_helper` | `juniper_coverage`, `northgate_pantry`, `riverside_kitchen`, `riverbend_health`, and another team's [`lingo_bridge`](https://lingo-bridge-271272218381.us-central1.run.app/) | None in the network. Two page actions call the state's MCP server: `state_records_lookup`, `submit_verification` | `review_month` only, to our own demo's organizations. Nothing to Lingo Bridge |
| [`juniper_coverage`](https://ohl-juniper-coverage.pages.dev/juniper_coverage.network.json) | Juniper Coverage Office | `coverage_desk`, `rules_guide` | None | None | Nothing |
| [`tri_river_food`](https://ohl-tri-river-food.pages.dev/tri_river_food.network.json) | Tri-River Food | `network_desk` | None | None | Nothing |
| [`northgate_pantry`](https://ohl-tri-river-food.pages.dev/northgate_pantry.network.json) | Tri-River Food | `volunteer_desk`, `hours_clerk` | `tri_river_food` | Northgate's `statement_readiness` | Nothing |
| [`riverside_kitchen`](https://ohl-tri-river-food.pages.dev/riverside_kitchen.network.json) | Tri-River Food | `volunteer_desk`, `hours_clerk` | `tri_river_food` | Riverside's `statement_readiness` | Nothing |
| [`riverbend_health`](https://ohl-riverbend-health.pages.dev/riverbend_health.network.json) | Riverbend Health | `front_desk`, `exemption_clerk` | None | None | Nothing |
| [`helping_hands_hub`](https://ohl-helping-hands-hub.pages.dev/helping_hands_hub.network.json) | Counterfeit (test) | `hub_desk`, `hours_clerk` | None | None | Nothing |
| [`helping_hands_loop`](https://ohl-helping-hands-hub.pages.dev/helping_hands_loop.network.json) | Counterfeit (test) | `partner_desk` | `hours_wallet`, to make a cycle | None | Nothing |
| [`helping_hands_broken`](https://ohl-helping-hands-hub.pages.dev/helping_hands_broken.network.json) | Counterfeit (test) | `hub_desk` | Invalid on purpose: it names a missing agent | None | Nothing |

The association's voucher site has no agent network, on purpose.

### Connected to other teams

- **We call [Lingo Bridge](https://lingo-bridge-271272218381.us-central1.run.app/)**, another team's translation site. The wallet is in English and Spanish.
  For Chinese, Japanese, Korean, French, German or Portuguese, `language_helper` asks Lingo Bridge, after a card that shows the whole
  text. The assistant is told to pass general facts only, and the answer is marked as not an official translation.
- **You can call us.** Add `https://ohl-hours-wallet.pages.dev/hours_wallet` to an agent's `tools` and
  `https://ohl-hours-wallet.pages.dev` to `allowed_peers`. Our bridge shares one read with every site, `get_hours_rule`: the real
  federal Medicaid 80-hour rule in plain words, with its source. It says nothing about any person.

### The seven interoperability checks (spec section 6)

Check 1 reads the live sites. **Checks 2 to 7 use a scripted model** and run on one computer, with the real pages,
runtime, cards and servers. The links are the Chromium records; phone-size copies are beside them.

| Check | What the run shows | Evidence |
|---|---|---|
| 1. A two-agent network and manifest on HTTPS | The live manifests and network files of the five agent sites, with CORS and HSTS | [manifests](docs/evidence/check-1-hosted-manifests.chromium.json) |
| 2. Default router, and your own key | The chat answers with no key; after a key is saved, the next call goes to the visitor's own provider | [routes](docs/evidence/check-2-routes.chromium.json) |
| 3. An internal agent call and a grounded action | `navigator` asks `rules_explainer`; a page action asks the member, then calls the state's MCP server | [calls](docs/evidence/check-3-calls.chromium.json), [card](docs/evidence/check-3-action-asks-first.chromium.png) |
| 4. An exact named network from a second origin, after approval | Nothing is asked of the pantry's site while the card is open; after yes, `northgate_pantry` loads and its two agents run | [log](docs/evidence/check-4-peer-log.chromium.json), [card](docs/evidence/check-4-consent-card.chromium.png) |
| 5. The key stays with the caller's router | No other site receives the key or an `Authorization` header; a partner manifest that names its own router is ignored | [log](docs/evidence/check-5-key-and-router.chromium.json) |
| 6. Private context stays out of peers | The pantries receive four named fields. No other site receives the name, notice, chat or income; the case number goes only to the state | [log](docs/evidence/check-6-peer-log.chromium.json), [test of the `sly_data` filter](sites/hours-wallet/tests/peer-limits.test.mjs) |
| 7. Visible errors | Invalid network, cycle, repeated call, origin not allowed, declined partner, request too long for the free assistant | [drills](docs/evidence/check-7-drills.chromium.json), [declined](docs/evidence/check-7-declined.chromium.json), [too long](docs/evidence/check-7-too-long.chromium.json) |

**A partner's assistant, in the product and not only in the chat.** On the "Signed hours" page, "Is October 2026 ready? Ask its
assistant" runs the pantry's own published network in the browser after one yes. Its `volunteer_desk` calls the pantry's MCP tool,
and the page reads the verdict from what the tool answered, never from the model's sentence. A model that answers without
checking gets no verdict. The code is [`pantry-check.js`](sites/hours-wallet/pantry-check.js); the browser test is
[`wallet-pantry-ready.spec.mjs`](e2e/tests/wallet-pantry-ready.spec.mjs).

A few questions to the real model on the live site are recorded in [`docs/evidence/live/`](docs/evidence/live/README.md).

**The organizers' own check.** The home page passes the challenge repository's Stage 1 script, run against the live address:
`node conformance/check_site.mjs https://ohl-hours-wallet.pages.dev/`. Its manifest names the free model route with the spec's
`publisher_funded`, and lists the one action that cannot be undone under `actions.effects`.

### Fixes to the runtime, offered back

Nine patches in [`patches/wallet/`](patches/wallet/README.md), each written so it can be offered upstream. No pull request
has been opened yet.

The runtime is the challenge repository's own, at commit `c108374` (28 December 2026).

- `0001`: every action that is not a read asks first and shows the destination; no answer means no.
- `0002`: partner and MCP requests time out, and an action with an unknown outcome is not sent again in that turn.
- `0003`: a page can set lower limits on calls, depth and time, and reaching one is shown.
- `0004`: a page can offer a free assistant with no key; the visitor's own key never goes to it.
- `0006`: review fixes, among them consent by full origin, hidden characters shown, and partners that give answers only.
- `0008`: a partner's own code and REST tools are not run in this page.
- `0009`: the page chooses the chat's `sly_data`, and the connection's daily limit is explained.
- `0010`: the shared daily allowance running out is explained.
- `0011`: a helper made to ask one partner must ask it, or the page says it was not asked.

Two more, `0005` and `0007`, were dropped because the upstream runtime now does the same.

## The four judging criteria

- **Technological implementation.** Neuro SAN networks on five origins run in the browser (eight that load, one broken
  on purpose), with a recorded run for each of the seven checks above. Signatures, hours, capacity and rules are tested
  code, not model output.
- **Design.** A member goes from the notice to a filled form and receipt with buttons alone, in English or Spanish, and
  [still does with the free assistant used up](docs/evidence/rf5-capped.chromium.json). "Today" always names the next
  step. The signed statement is the one pale object on a dark page, and carries a seal drawn from its own signature, the
  same for the member and the caseworker. The member agrees before anything about them goes to the state or an organization.
  The scores we gave ourselves, and the gaps, are in [the quality review](docs/QUALITY_REVIEW.md).
- **Potential impact.** It is for someone who must show 80 hours a month and has to collect proof from several places.
  The verification library (`packages/ledger`) and the patches are open (Apache-2.0). No member, caseworker or
  organization has tried it yet.
- **Quality of the idea.** The proof travels with the member: organizations sign, the member's device carries, and the
  caseworker's browser checks each statement against the organization's published log. No central store of members'
  hours is needed.

## What a passing verification does and does not show

It shows that an organization vouched for by the pinned signers signed the statement for that case reference, that the
statement is in the log the organization publishes and has not been replaced there, and, for an hours statement, that the
hours added up from that log are within the capacity vouched for the organization and its network.

It does not show:

- **That the statement was not used before, by itself.** The checks see one scan. When the caseworker counts a statement,
  that browser remembers it and refuses the same volunteer's hours for a second case; other offices do not know.
- **That the case reference is the volunteer's own.** The organization signs the reference given with the volunteer's
  code. A volunteer could lend code and hours to another case. Only one statement per volunteer and month passes at a
  time: asking with another reference replaces the earlier one (at most 2 times an hour per client, 3 an hour in all and
  5 ever, per volunteer and month). An organization can register a member's commitment (a scrambled case reference) for
  a month; then it signs no other. The demo's build does this for the fictional volunteers whose codes are public.
- **That the hours are true** when they stay within the vouched capacity.
- **That the number of exemptions is plausible.** Exemptions have no numeric bound: both capacity checks and the
  monthly-hours check pass an exemption as not applicable, so a vouched clinic can sign any number of them.
- **That the organization shows everyone the same log.** No independent witness compares what different readers were
  served.

## Run it

You need Node 22 or newer and pnpm.

```sh
pnpm install
node e2e/support/wallet-world.mjs   # wallet, state worker, issuers, Juniper and the counterfeit
open http://localhost:8080
```

Press "Use the sample notice" to start. The "Fill in Maria's demo values" buttons use the fictional codes in `scripts/world-config.mjs`. Every step works
with buttons alone. The chat needs a model: every site's assistant offers a free one with no key, which works once the
proxy is deployed; or add your own key on the page.

The one-statement page (`verify.html`) has a labelled drill: a made-up organization, built in the browser, that signs more hours than it can
host and is shown red on capacity.

## Check it

```sh
pnpm test          # every workspace's node --test, plus the script tests
pnpm typecheck     # tsc --noEmit --checkJs
pnpm check-sites   # each site's networks against the skill's checks, and the patched runtime for drift
pnpm e2e           # Playwright, on ports 8080 to 8086 (needs Playwright's browsers installed)
```

`pnpm check-sites -- --base http://localhost:8080` also runs the skill's `check_partner.mjs` against sites already being
served at that address. Evidence from the interoperability checks is in `docs/evidence/`.

## Layout

- `packages/ledger`: the shared library (`@ohl/ledger`). `scripts/sync-ledger.mjs` copies it into the sites that use it.
- `sites/`, `workers/`, `e2e/`: as above.
- `patches/wallet/`: the changes this project makes to the skill's runtime, applied by `scripts/sync-runtime.mjs` to the
  copy in every site with an assistant.
- `scripts/`: the local world, key and voucher signing, the trust list, the hosting build.
- `.claude/skills/agentify-website`: the skill whose runtime and scripts the sites use. Its `runtime/` folder is copied,
  never edited in place.
- `docs/`: evidence, how to host it, the decisions the code cites, and the early experiments.

## License

Apache-2.0. See `LICENSE`. The skill in `.claude/skills/agentify-website`, and the runtime copied from it into the sites, come
from [cognizant-ai-labs/agentic-web](https://github.com/cognizant-ai-labs/agentic-web), also Apache-2.0
(`runtime/LICENSE.txt`). The changes made here are the patches in `patches/wallet/`.
