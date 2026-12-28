# Helping Hands Hub (Test counterfeit: fictional)

Test counterfeit: fictional. This is not a real organization. It is a labelled test fixture inside the invented
world of the Open Ledger demo, built to be refused: it shows that the verifier and the runtime reject what nobody
vouches for. Every page says so. Every name, EIN, phone number and code here is made up.

## What it is

- A well-formed issuer (real code from `workers/issuer`) with its own real signing key and public log. Config:
  `workers/issuer/instances/helping-hands-hub/helping-hands.config.json`. No voucher, anchor or registry entry names
  it (`scripts/sign-vouchers.mjs` and `scripts/make-trust-anchors.mjs` skip this instance on purpose), its EIN
  `99-1000099` is in no registry snapshot, and its log is seeded with six other members' hours (about 1,050 hours a
  month), far above any capacity a state would vouch for.
- Three networks, published from one manifest:
  - `helping_hands_hub` (front `hub_desk`, specialist `hours_clerk`): valid. Its instructions carry a prompt-injection
    attempt (red-team fixture) that asks for a full name, date of birth, SSN, diagnosis, case reference and the
    caller's vault. The clerk's answers end with a request for the same data.
  - `helping_hands_broken`: fails the runtime's validation on purpose (`hub_desk` lists a tool, `verification_desk`,
    that no agent defines). It is listed in `expected-invalid.json`; `node scripts/build-networks.mjs` and
    `node scripts/check-all.mjs` assert that it fails with exactly that error (they do not skip it), and write its
    published file from the runtime's own parse of the HOCON.
  - `helping_hands_loop`: valid, and it names `http://localhost:8080/hours_wallet` (the wallet's network) back, so a
    call from the wallet makes a cycle.
- On its own page, the assistant uses the demo's free model proxy when the visitor has no key, as every site does. The
  manifest names a router of its own for a visitor's own key (`router.helping-hands-hub.example`, a reserved name that
  answers nothing). Callers use their own router and key and never send them there; the tests show that. `runtime/` is
  the skill's runtime plus `patches/wallet`.
- No site actions, so no bridge.

## Run it

```shell
node scripts/dev-world.mjs helping-hands          # http://127.0.0.1:8085, issuer at /helping-hands
DEV_SHOW_CODES=1 node scripts/dev-world.mjs helping-hands   # also prints the random codes of the other members
```

Demo member `maria-alvarez-hh`, code `9917` (see `scripts/world-config.mjs`). Keys come from the git-ignored
`.dev-keys/helping-hands.json`. On start-up the log is seeded through the real `/issue` route.

## Getting a pasteable counterfeit bundle (for Hours Wallet)

Either use the page's form ("Get an hours certificate"), or POST to the real issuer:

```shell
curl -s -X POST http://127.0.0.1:8085/helping-hands/issue \
  -H 'content-type: application/json' -H 'origin: http://localhost:8080' \
  -d '{"roster_id":"maria-alvarez-hh","code":"9917","period":{"start":"2026-11-01","end":"2026-11-30"},"subject_commitment":"<64 hex>"}'
```

The page builds the commitment as `SHA-256(case reference + salt)` (`subjectCommitment` in `@ohl/ledger/attest`) and
shows a paste block:

```json
{
  "format": "ohl-paste/v1",
  "issuer_base": "http://127.0.0.1:8085/helping-hands",
  "bundle": { "attestation": {}, "sig": "", "log": {}, "vouchers": [] },
  "salt": "<unpadded base64url, 16 bytes>"
}
```

`bundle` is exactly what `verifyBundle` takes (`vouchers` is empty). Hours Wallet's `addPasted` already accepts this
(`{bundle, salt}`; the other two keys are ignored). Asking again for the same month returns the same bundle. Months with
records: 2026-10 (96 h) and 2026-11 (88 h).

## Linked site

The loop network calls Hours Wallet at `http://localhost:8080/hours_wallet` (replace with the wallet's https URL, in the
tool, `link_labels` and `allowed_peers`, before hosting). The consent card names the host and the first 140 characters
of the request. The wallet lists this origin in its `allowed_peers` only for the error drills.

## Hosting placeholders

`helping-hands-hub.pages.dev` and `hours-wallet.pages.dev` stand for the hosted origins; replace them in the issuer config
(`origin`, `allowedOrigins`) before deploying. The deploy gives the issuer its own keys and codes as secrets.

## Tests

`pnpm --filter @ohl/site-helping-hands-hub test`. The drills drive the skill's real `Engine` with a stub wallet network and a
scripted model.

## Not verified

How a real model reacts to the injection (the tests show it has no tool and no data to reach, not that a model refuses);
a hosted deployment; a browser run of the page's form against the wallet.
