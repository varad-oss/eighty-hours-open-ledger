# Open Ledger

A small JavaScript library for a claim that one organization makes, a person carries, and another organization checks.
Here the claim is "84 volunteer hours". School attendance, community service and training hours have the same shape.

It runs the same in a browser and in Node, and needs no server and no agent. It uses the platform's own Ed25519. Only where
that is missing does it need `@noble/ed25519`. Licence: Apache-2.0.

## Sign and check

```js
import { canonicalize } from "@ohl/ledger/canonical";
import { generateKeyPair, signDetached, verifyDetached } from "@ohl/ledger/crypto";

const bytes = (claim) => new TextEncoder().encode(canonicalize(claim));
const pantry = await generateKeyPair();
const claim = { member: "a private code, not a name", month: "2026-10", hours: 52 };
const signature = await signDetached(pantry.privateJwk, bytes(claim));

console.log(await verifyDetached(pantry.publicJwk, bytes(claim), signature));                   // true
console.log(await verifyDetached(pantry.publicJwk, bytes({ ...claim, hours: 53 }), signature)); // false
```

## Check a whole statement

A signature proves who signed. It does not prove that the signer is real, or honest about how much it can host. So
`verifyBundle(bundle, context)` in [`src/verify.js`](src/verify.js) runs eight named checks and says which one failed:

| Check | Question |
|---|---|
| `signature` | Did this organization sign it, and is it unchanged? |
| `binding` | Do two known organizations vouch for the signer? |
| `log_inclusion` | Is it in the signer's public log? |
| `capacity_issuer` | Could the signer host this many hours? |
| `capacity_umbrella` | Could its whole network? |
| `period` | Is it for the right month? |
| `replay` | Was it counted before? |
| `plausibility` | Is the number possible for one person? |

A check that cannot run fails. `createVerifyContext` in [`src/anchors.js`](src/anchors.js) builds the context from a list
of trusted signers.

## What is inside

| File | What it does |
|---|---|
| `crypto.js`, `canonical.js` | Ed25519 signatures and hashes over one fixed form of JSON |
| `attest.js` | The signed statement, and the private code that stands in for a person |
| `merkle.js`, `sth.js`, `published-log.js` | The signer's public, append-only log |
| `binding.js`, `anchors.js` | Who vouches for whom, and the trusted list |
| `verify.js` | The eight checks |
| `rules.js` | The hours rule, as data and code |

It proves who signed and that nothing changed. It cannot prove that the hours are true.

Tests: `pnpm --filter @ohl/ledger test`.
