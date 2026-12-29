# Hosting the demo on Cloudflare

Six static sites on six `*.pages.dev` origins, and six small Workers: the model proxy of the sites' assistants, the simulated state,
and four issuers. All data is fictional.

**First hosted on 28 Dec 2026** at the addresses in `deploy/origins.json`. Checked there with the real clock and the real
model: the whole flow with buttons (two pantry statements counted, the state's receipt verified), the assistant reading the
state's records, asking a pantry over a consent card, and answering in Spanish. A new `pages.dev` project can answer
522 for its first minutes, and a Worker answers 500 until its secrets are set.

## Before you start

- A Cloudflare account. The free plan is enough for the demo (the Durable Objects used here are SQLite-backed).
- No AI key. The free assistant runs on Cloudflare Workers AI through the proxy Worker's `AI` binding.
- Node 22 or later and pnpm, with `pnpm install` done.

```sh
npx wrangler login
```

(wrangler is a dev dependency.) The account also needs a `workers.dev` name, chosen once in the dashboard under Workers & Pages.
Without it no Worker can be deployed, and `wrangler dev` cannot reach Workers AI.

## 1. Choose the addresses

Create one Pages project per site. Pick names whose `pages.dev` address is free, because the build takes each project's
name from its address:

```sh
for name in ohl-hours-wallet ohl-juniper-coverage ohl-tri-river-food ohl-riverbend-health ohl-pca-vouchers ohl-helping-hands-hub; do
  npx wrangler pages project create "$name" --production-branch main --force
done
```

`--force` keeps the classic Pages setup this build is made for; without it wrangler 4.177 tries to make a Worker of the
project and stops, because this repository is a workspace.

If Cloudflare gives a project a different address than its name (a suffix), delete that project and pick another name.

Then edit `deploy/origins.json`:

- `sites`: the six addresses from above.
- `workers.wallet-proxy`: `https://ohl-wallet-proxy.<your-subdomain>.workers.dev`
- `workers.juniper-state`: `https://ohl-juniper.<your-subdomain>.workers.dev`

(`npx wrangler whoami` and the Workers dashboard show your `workers.dev` subdomain.)

**Never deploy with an address you do not own.** The committed addresses are this demo's own. If you host a copy, replace
every one: your wallet would otherwise trust and call these sites. The build cannot tell.

## 2. Set the proxy's limits

Every site with an assistant (the wallet, Juniper, Tri-River and Riverbend; the counterfeit hub has no free assistant) uses this one proxy
when the visitor has no key, so they share one daily allowance. The build sets the proxy's `ALLOWED_ORIGINS` to the sites
whose manifest says `llm_router.keyless: true`. A visitor's own key never goes through the proxy.

`deploy/limits.json` holds the limits, counted in neurons (Cloudflare's unit) per UTC day:

- `daily_cap_neurons` (10000): all visitors together, the free plan's allowance. Raise it only on the Workers Paid plan.
  When it is reached, or Cloudflare says the allowance is used up, `/status` answers `available: false`
  (`daily_capped`) and the model is not asked again until 00:00 UTC.
- `ip_daily_cap_neurons` (2500): one connection (one IP address, or one IPv6 /64), so that one caller cannot use up the
  day for everyone: about eleven questions that ask a pantry. Each request reserves its estimated input and its
  `max_tokens` before the model runs, and is settled to the real cost when the answer arrives. Four connections can
  still use the whole day.

The build fails if the connection's share is above the shared limit. The `Origin` header plays no part: a script can send
any value. Each request is also held to 2048 output tokens (`MAX_TOKENS_CLAMP`).

The same file keeps a monthly cap in tokens, the brake if the account is moved to the paid plan. Put your real monthly
token budget in `monthly_budget_tokens` and, in `monthly_cap_tokens`, at most half of it. The build fails above half: each
request reserves an estimate that is never given back, and real usage can be up to twice that. Do not commit your numbers
if you would rather keep them private.

Only without the `AI` binding (an OpenAI-compatible provider with your own key) is the connection's day counted in tokens
(`IP_DAILY_CAP_TOKENS`, default 200000) and the shared daily limit not used.

## 3. Build with your own keys

```sh
node scripts/deploy.mjs build --keys-dir .hosted-keys
```

The first run creates the signing keys in `.hosted-keys/` (git-ignored). This signs the association's vouchers
(`sign-vouchers`) and the state's trust anchors and vouchers (`make-trust-anchors`) again, with those keys and your
addresses, into `dist/` only. The committed files are not changed. Keep `.hosted-keys/` backed up and private: anyone
who has it can sign as every organization in the demo. If you lose it, build again, and set every secret again.

The build rewrites every manifest, `links.json`, CSP, network file and the model proxy's address, writes each site's
`_headers`, and fails if a built file still names this computer, a placeholder, a private note or plain `http` (the few
vendored lines that may are listed in `deploy/reviewed-local-mentions.json`).

## 4. Deploy the Workers, then set their secrets

```sh
node scripts/deploy.mjs deploy --only workers
```

Then set each secret. The values are piped or typed at wrangler's prompt, never written to a file.

```sh
# Signing keys
for name in northgate riverside riverbend helping-hands; do
  node -e 'process.stdout.write(JSON.stringify(require(require("path").resolve(".hosted-keys", process.argv[1] + ".json")).privateJwk))' "$name" |
    npx wrangler secret put ISSUER_PRIVATE_JWK --config "dist/_workers/issuer-$name/wrangler.toml"
done
node -e 'process.stdout.write(JSON.stringify(require("./.hosted-keys/juniper-state-receipts.json").privateJwk))' |
  npx wrangler secret put JUNIPER_PRIVATE_JWK --config dist/_workers/juniper-state/wrangler.toml
```

The coordinators' codes, as JSON typed at the prompt (`npx wrangler secret put ISSUER_CODES --config
dist/_workers/issuer-<name>/wrangler.toml`):

| Worker | Value |
|---|---|
| issuer-northgate | `{"maria-alvarez-ng":"4821"}` |
| issuer-riverside | `{"maria-alvarez-rk":"7305"}` |
| issuer-riverbend | `{"maria-alvarez-rb":"5139","devon-okoro-rb":"6402"}` |
| issuer-helping-hands | `{"maria-alvarez-hh":"9917"}` |

These are the fictional demo codes the wallet's "Fill in Maria's demo values" button types, so anyone can use them. That
is intended for the demo.

The model proxy has no secret. Its model is `WORKERS_AI_MODEL` (`@cf/google/gemma-4-26b-a4b-it`, a free-plan model whose
tool calls Cloudflare documents). The free plan gives 10,000 neurons a day to all visitors together, reset at midnight
UTC; after that the proxy and Cloudflare refuse and the pages say so (the shared limit in section 2). At that model's rates (9,091 neurons per million tokens in, 27,273
out), measured on the real model: 55 to 125 neurons for a question about the member's own page, about 200 to 220 for one that asks
a pantry, so roughly 45 to 100 questions a day. The model's thinking step is switched off (it took 6 to 18 seconds a call instead of 1 to 4),
and a call that stalls for 12 seconds gets one second try, which is counted too. Beyond the free amount the Workers Paid plan is needed, billed at $0.011 per
1,000 neurons above the free amount (Cloudflare's pricing page, read 28 Dec 2026). On that plan, raise
`daily_cap_neurons`, or the proxy still stops at 10,000.

**Starting the demo's logs again.** Raise the number in `issuer_log_name` (`deploy/limits.json`), then build and deploy the
Workers. Every issuer then starts with an empty log. Statements issued before that stop verifying, so do not do it after
printing or filming a QR code. The old logs stay stored under their old names.

## 5. Deploy the sites

```sh
node scripts/deploy.mjs deploy --only sites
```

`tri-river-food`, `riverbend-health` and `helping-hands-hub` have a `_worker.js` that hands each issuer's `/issue`,
`/proof` and `/.well-known/` routes to its Worker over a service binding (`dist/_config/<site>/wrangler.toml`). Every
other path is a static file. The `/.well-known/` routes include the published log
(`attest-entries.json`, which the verifiers require) and each issuer's public MCP address (`mcp`, one read tool).

## 6. Rate limits

In the code, per client address: the proxy answers 20 requests a minute and stops at the connection's daily neuron
budget (`ip_daily_cap_neurons`); for everyone, it stops at the shared daily limit and the monthly cap; an issuer locks a
member after 5 wrong codes in 10 minutes (50 across all clients) and replaces one member's statement for a month at
most 2 times an hour per client, 3 an hour in all and 5 ever (never, for a month with a registered commitment); the state answers 30 calls a minute. The issuers'
public read routes, the MCP address included, have no limit of their own.

Cloudflare's own rate limiting rules (WAF) belong to a zone, a domain of yours, so they cannot be set on `pages.dev` or
`workers.dev` addresses. If you put the demo on your own domain, add these (the free plan has one rule: use the first):

| Path | Limit per IP | Action |
|---|---|---|
| `/v1/chat/completions` (proxy) | 5 requests in 10 seconds | block for 10 seconds |
| `*/issue` (issuers) | 5 requests in 10 seconds | block for 10 seconds |
| `/mcp` (state) | 10 requests in 10 seconds | block for 10 seconds |

Without your own domain, the limits in the code are the only ones. Also set a billing or usage alert, and watch the
Workers AI neurons in the Cloudflare dashboard.

## 7. Check the hosted site

```sh
curl -sI https://<wallet>/ | grep -i -E 'content-security|strict-transport'
curl -sI https://<tri-river>/agent-manifest.json | grep -i access-control
OHL_HOSTED=1 pnpm e2e
# One per network: the partner check of the agentify-website skill, against production
check=.claude/skills/agentify-website/scripts/check_partner.mjs
node $check https://<juniper>/juniper_coverage --origin https://<wallet>
node $check https://<tri-river>/northgate_pantry --origin https://<wallet>
node $check https://<tri-river>/riverside_kitchen --origin https://<wallet>
node $check https://<riverbend>/riverbend_health --origin https://<wallet>
curl -s https://<tri-river>/northgate/.well-known/attest-entries.json | head -c 200
curl -s https://<tri-river>/northgate/.well-known/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

`OHL_HOSTED=1` runs the check that the manifests are served on HTTPS from the addresses in `deploy/origins.json`. It only
reads public files.

Then, by hand:

1. Run the wallet's flow with the demo values: both pantry statements must count, and the state must give a receipt.
2. Ask the chat one question. Watch the proxy's logs for the request.
3. **Client addresses reach the issuers.** Type a wrong code five times for one member, then try from another network
   (a phone on mobile data). The second network must not be locked out. If it is, the service binding is not passing
   `CF-Connecting-IP`, and every visitor shares one lockout.
4. **The free assistant with the real model.** Ask it something that needs a tool ("what does the state already have?"), and
   ask it about a pantry. Check that it calls the tools. The error for
   a used-up day is matched by its likely codes and words and has not been seen for real.
5. The counterfeit hub's public log starts empty when hosted, so its own page does not show the far-over-capacity
   totals until someone issues from it. The wallet's saved example does carry them.

## 8. If something goes wrong

| What | What is lost | What to do |
|---|---|---|
| A bad site build | Nothing stored | Pages keeps earlier deployments: roll back in the dashboard, or check out the last good commit, build and deploy again |
| A bad Worker | Nothing stored | `npx wrangler rollback --config dist/_workers/<name>/wrangler.toml`. The Durable Objects keep their data |
| An issuer's log is damaged | Its statements stop verifying | Raise `issuer_log_name` (section 4), build, deploy. Members ask for their statements again. Cloudflare also keeps 30 days of point-in-time recovery for SQLite-backed Durable Objects, reached from the Worker's own code |
| `.hosted-keys/` is lost | The right to sign as the demo's organizations | Restore the backup. Without one: build again, set every secret again; earlier statements stop verifying |
| A key leaks | Trust in what that key signs | Delete its file, build (a new one is made), set the secret, deploy; earlier statements by that key stop verifying |
| A member's phone is lost | Everything in their wallet: there is no server copy | The member restores the encrypted backup saved on the "Your data" page, or asks the organizations again |

The restore paths for the wallet's backup are tested (`sites/hours-wallet/tests/features.test.mjs`). The Cloudflare ones have not been practised.
