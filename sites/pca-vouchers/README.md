# Juniper Primary Care Association (fictional): voucher-only origin

> **FICTIONAL ORGANIZATION: DEMO DATA.** The Juniper Primary Care Association is invented for the
> "Eighty Hours: Open Ledger" demonstration. Every EIN (`99-1000001`, `99-1000002`, `99-1000003`) is
> made up, and the signing key is a throwaway development key. No SSN or real identity appears here.

A static origin that publishes one public key and signed issuer-binding vouchers. It is design
origin 4b: Juniper's pinned anchor list names the Primary Care Association as one of the independent
voucher signers (design section 14, item 3).

## Why there is no agent network

There is deliberately no `agent-manifest.json`, no `.hocon`, no assistant and no signing service. A
trust anchor's statements must be fixed text signed once and then served as plain files. A network
here would only add something that could be prompted, argued with or made to sign on request, and a
verifier would have to trust it. A relying party checks each voucher against a key it pinned itself,
and never needs to talk to this origin's operators. `scripts/check-all.mjs` therefore skips this
folder for the agent-network checks (it looks for a manifest), and checks its vouchers with
`sign-vouchers.mjs --check` instead. A test enforces the absence of an agent manifest.

## Files

| Path | What it is |
| --- | --- |
| `index.html` | A small human page: what the origin is, why it has no agent network, and links to the two data files. No script. |
| `.well-known/attest-keys.json` | `{v: "attest-keys.v1", signer, name, publicJwk}`: the signer's public Ed25519 key. One signer, one key. |
| `signer-pin.json` | `{v: "signer-pin.v1", signer, x}`: the one public key (`x`) this origin's vouchers may be signed with, committed and reviewed. `--check` fails in every mode when the served key differs from it. T16 may read it (and `.well-known/attest-keys.json`, which holds the same `x`) to pin the signer. Served as a public file; it holds no secret. |
| `vouchers/index.json` | `{v: "pca-vouchers.v1", signer, keys, issued_at, expires_at, profiles}`: the list the trust-anchor builder reads. |
| `vouchers/<profile>/<network>.json` | One signed voucher, `{voucher, sig}`, exactly what `verifyBinding` takes. |
| `_headers` | Hosting rule for Cloudflare Pages: `Access-Control-Allow-Origin: *` on everything (every file here is public). Never served as a file. |
| `tests/` | `pnpm --filter @ohl/site-pca-vouchers test`. |

Everything else here (`README.md`, `package.json`, `tests/`, `_headers`) is not site content, and
`scripts/dev-world.mjs` answers 404 for it, as a real deploy that leaves it out would.

## What it vouches for

One **binding** voucher for every issuer instance config under `workers/issuer/instances/`
(Northgate Community Pantry, Riverside Community Kitchen, Riverbend Care Clinic). Each names
`issuer_origin`, **`issuer_network`** and `ein`. Every voucher names `issuer_network`, not just the
Tri-River ones: two pantries share the origin `tri-river-food`, so an origin-wide voucher would let
one pantry's voucher and EIN stand in for the other's (ledger ruling 13). A voucher for
`northgate_pantry` is ignored with `wrong_network` when presented for `riverside_kitchen`.

Two profiles of the same issuers are published, because a voucher binds one exact origin:

| Profile | `issuer_origin` is | Use |
| --- | --- | --- |
| `local` | the origin `scripts/world-config.mjs` serves the issuer on (`http://127.0.0.1:8082`, `:8083`) | the local demo world and end-to-end tests |
| `hosted` | the `origin` in the issuer's committed config (the `*.pages.dev` placeholders) | a deploy. A real deploy re-runs the script with its own key. |

**Binding is not capacity.** Design section 14, item 3 says the *umbrella's* voucher states each member
pantry's monthly capacity, so this origin issues no `capacity` vouchers: for the pantries that is
Tri-River's voucher, and the clinic has no hours to cap (its `capacityByPeriod` is empty). PCA also
issues no `umbrella_origin`. Who the umbrella is comes from the relying party's own pinned anchors
(`umbrellaOf`, ledger ruling 9), never from a voucher a submitter carries. A PCA voucher is also only
one of the at least two distinct pinned signers `verifyBinding` requires, so on its own it never
binds anything; the other comes from the state (and, for a pantry, the umbrella).

Dates are fixed: every voucher is `issued_at 2026-11-01T00:00:00Z`, `expires_at 2027-11-01T00:00:00Z`.
No clock is read.

## Contract for Task 16's make-trust-anchors

Everything a trust-anchor builder needs is in two public files, read over HTTP or from this folder.

1. **Pin the key.** Take the key from `.well-known/attest-keys.json` (its `publicJwk.x` equals `signer-pin.json`'s `x`; `--check` enforces it) and put `publicJwk` into the pinned signer
   table under the id in the file's `signer` (`primary-care-association`):
   `pinned["primary-care-association"] = { publicJwk }`. The signer id inside every voucher equals it.
   Only that pin is trust; the voucher files are untrusted input to `verifyBinding`. Pin the key out
   of band (commit it into the Juniper bundle with its hash), not by fetching it at verify time.
2. **Pick a profile.** Read `vouchers/index.json` and take `profiles.local` or `profiles.hosted`.
   Each entry is `{path, kind, issuer_origin, issuer_network, ein}`; `path` is relative to this
   origin's root. The entry fields are a convenience for matching. Trust nothing in them, and re-check
   against the signed `voucher` in the file.
3. **Attach vouchers to anchors by identity `(issuer_origin, issuer_network)`**, never by origin alone:
   for each issuer anchor, collect the `{voucher, sig}` files whose entry has that pair, and give them
   to the issuer's `vouchers` list (and to the relying party's presented-voucher list for
   `verifyBinding({issuerOrigin, issuerNetwork, ein, vouchers, bmf, pinned, now})`).
4. **The EIN must be in the relying party's registry** (the pinned BMF snapshot or the state provider
   registry). A voucher does not replace that check.
5. **Validity** is `issued_at <= now < expires_at` (fixed above). Rebuilding after a re-sign changes
   only `sig` (if the key changed) and `x` in the key file.
6. Keep the vouchers' files byte for byte as published: the signature is over
   `canonicalize(voucher)`, but a consumer that re-serializes may round numbers or reorder keys in
   its own copies and should not.

"Pinned in the Juniper bundle" is Task 16's work. This task publishes the key and the vouchers.

## Regenerate and check

```shell
node scripts/sign-vouchers.mjs            # write: reads the issuer configs and .dev-keys/, signs, writes this folder
node scripts/sign-vouchers.mjs --check    # verify only; writes nothing; exit 1 when stale (run by scripts/check-all.mjs)
```

The output is reproducible: the dates are fixed and Ed25519 signatures are deterministic, so one key
and one set of configs always give the same bytes. The private key is read from the git-ignored
`.dev-keys/primary-care-association.json` (created on first use, mode 0600), used in memory and never
printed or written anywhere else. Production keys are created at deploy time and held as secrets.

The signer's key is pinned in `signer-pin.json`, created by the first signing run. `--check` fails, in
every mode, when `.well-known/attest-keys.json` does not hold the pinned `x`, so replacing the key file
and re-signing every voucher is caught. Only `node scripts/sign-vouchers.mjs --rotate` changes the pin;
without it a signing run with any other key refuses and writes nothing. Changing the pin is a reviewed
commit.

`--check` compares every file byte for byte when this machine has the PCA dev key that matches the pin.
A fresh clone has no such key (keys are never committed), so `--check` then verifies that each
committed voucher still equals what the issuer configs demand and that its signature verifies against
the **pinned** key. It never creates a key. A fresh machine that signs gets a new random key that is
not the pinned one: the script refuses unless you pass `--rotate` (re-pin to your key, then commit all
the regenerated files); to keep the committed key, do not sign, and use `--check` only. A local key
that is not the pin also makes `--check` fail, with the same advice. Changing an issuer's EIN, network
or origin in its config makes `--check` fail until the vouchers are re-signed.

## Run it locally

```shell
node scripts/dev-world.mjs pca-vouchers
```

serves the folder at **http://127.0.0.1:8084/** with `Access-Control-Allow-Origin: *` on every served
file, as the `_headers` file asks of a deploy, so the wallet (`http://localhost:8080`) can fetch the
vouchers. It runs no issuer.
