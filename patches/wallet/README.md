# Runtime patches

Written for the wallet, and carried by every site with an assistant (`hours-wallet`, `juniper-coverage`,
`tri-river-food`, `riverbend-health`, `helping-hands-hub`), so all five carry the patched runtime; all but the counterfeit hub (whose page holds a labelled injection) have the free route, and none sends the runtime's
made-up token. Each site's `runtime/` is the agentify-website runtime (`.claude/skills/agentify-website/runtime`, never
edited here; it is the upstream repository's commit `c108374` of 28 December 2026) plus the nine patches in this folder, applied in file-name order by `scripts/sync-runtime.mjs`, which knows
each site's patches by its folder name:

    node scripts/sync-runtime.mjs sites/<site>          # rebuild
    node scripts/sync-runtime.mjs sites/<site> --check  # fail if the folder differs

The check fails on an edited, missing or extra file and on any symbolic link. `node scripts/check-all.mjs` runs it for
every site, and fails a site with no runtime folder. `sites/hours-wallet/tests/runtime-patches.test.mjs` drives the patched `Engine` (real handler,
scripted model, fake web) and fails if the committed runtime is not the source plus these patches. Every file a patch
changes carries a `Changed by Open Ledger` line.

Each patch is a plain `git diff` against the previous stage, so a reviewer can read them one at a time and each can be
offered upstream on its own. Paths are relative to the runtime folder.

Numbers 0005 and 0007 are not used any more. We had patched two things that the upstream runtime has since fixed itself, so
those patches were dropped when we moved to `c108374`: the question's deadline no longer runs while the member reads a card
(0005), and the chat no longer sends a made-up token (0007).

## 0001 write confirmation

**Gap.** The runtime asked before an action only when its effect was `irreversible`. Every `write` action
(`vault_write`, `fetch_state_records`, `request_attestation`) ran with a hard-wired yes (`runner.js`
`async () => true`), and a consent hook that was missing meant "allow".

**Change.**
- Every action whose effect is not `read` asks first, in all four places that decided this: the call-time guard, the tool
  visibility test, the proposals catalog and the chat-form submit. With no hook, or any answer that is not exactly `true`,
  the answer is no. A declined action runs nothing and the model is told: `Declined by the user. Nothing was run and
  nothing was sent.`
- A local action may declare `destination` (a string, or a function of its arguments). It is shown in the confirmation
  as `To:` and handed to the page's own dialog. A partner's action cannot set it: its confirmation names the partner's
  own origin. A destination that cannot be worked out, or is longer than 300 characters, stops the action before it runs.
- Partner networks and MCP calls: no consent hook is a decline; any answer other than `allow` or `always` is a decline.
  `always` is remembered only for a partner network, never for an MCP call and never for a write. Every MCP `tools/call`
  asks (same-site or not, because nothing says a tool only reads), with the full address, the tool and the exact
  arguments; the card has no "Always allow".
- The same call with the same arguments is made at most once per question (writes and MCP calls). A model that repeats
  it gets the first result, or the decline, and the member is not asked twice.
- The runtime's own dialog (`reviewActions`) prints `To:`. The consent card shows the full address, tool and arguments.
- The assistant panel's status line says the same thing the rule does ("You confirm each action that saves or sends
  something before it runs"), in the page's language (English or Spanish, following `<html lang>`).

**Risk.** Medium. More prompts than before for write actions. The other sites have none; a partner's or MCP tool they call
asks first. A page that wants a write without a dialog must now say so in its own hook. The dedupe key is the sorted JSON of the
arguments, so a model that changes a space in a string sends a new call; the member is asked again, which is the safe way.
Same-site MCP calls now ask (the unpatched runtime did not).

**Upstream.** Yes, all of it. This closes a real gap and has no wallet-specific parts (`destination` is optional).

## 0002 timeouts

**Gap.** `fetchManifest`, `fetchText`, `links.json`, the link POST, the MCP requests and the REST toolbox had no limit,
so a partner that never answers stopped a turn for ever.

**Change.** `remote.js` exports `timedFetch` (and `FetchTimeoutError`, `DEFAULT_FETCH_TIMEOUT_MS = 8000`). It limits the
answer and the reading of its body, combines with the caller's signal, and still stops when a `fetch` ignores its signal. A
timeout is told apart from the caller's abort by state, never by the error name (WebKit reports a timeout as `AbortError`).
The limit is the engine's `fetchTimeoutMs` option or the page's manifest `limits.fetch_timeout_ms`, at most 30 s. A timeout
reads `<host> did not respond within N s`, is shown to the member (`engine.onNotice`, a chat bubble in `ui.js`), and for a
partner network or an MCP server the turn goes on without it. After an action or an MCP call has started, a timeout is
reported as `Unknown outcome ... do not retry`, a notice is shown, and the same call is not sent again that turn. A failed
MCP start is not remembered, so the next turn tries again.

**Risk.** Low to medium. A legitimately slow MCP tool (over the limit, 8 s by default) is reported as an unknown outcome
while it may still finish. The page can raise the limit to 30 s.

**Upstream.** Yes. `timedFetch` is self-contained.

## 0003 bounds

**Gap.** The composition bounds (4 third-party calls, 24 agent invocations, 1 call per peer, a 90 s deadline, depth 5)
were constants, and reaching one was a line in the trace, not something the member saw.

**Change.** `resolveLimits(manifest.limits)` (exported, pure) reads the **page's own** manifest only, with keys
`max_remote_calls`, `max_agent_calls`, `max_calls_per_peer`, `deadline_ms`, `max_depth`, `fetch_timeout_ms`. A value that is
a whole number of at least 1 is cut down to the runtime maximum. A negative, zero, NaN, string, fraction, null, array or
object is ignored and the maximum stands. A partner's manifest is never read for any of this. A bound, a deadline and a
step limit reached without an answer are each shown to the member (`engine.onNotice`).

Since the upgrade, upstream's own deadline clock also stops a model call that is still running when the time is up. This
patch keeps that, and says the page's own limit in the message.

**Risk.** Low. Without a `limits` block nothing changes.

**Upstream.** Yes.

## 0004 keyless default

**Gap.** `LlmClient` refused a real router without a key, so a page could not offer a free assistant through a proxy that
holds the key.

**Change.** A page's own manifest may mark its router `llm_router.keyless: true` (exactly `true`, with a `base_url`, not a
mock). With no key from the member, and no router chosen or exactly that one, the page calls that router with no
`Authorization` header and ignores any leftover model choice. A real key goes only to `llm_router.byok_router`, never to
the free router, even when the saved router is the free one or on its origin. A router the member chooses is never keyless.
A partner's manifest cannot turn it on or choose a router (the partner runs on the top page's own choice). The proxy's error
codes are shown in words: monthly limit reached, conversation too long, too many requests (with the wait), not switched
on; and a server that cannot be reached names its host. The settings panel, the "key required" state and the "In use" line
know the free assistant. The wallet's own strings (`chat.intro`, `chat.status.free`, `inference.unreachable`) say what
is true.

The upstream runtime has since gained the same idea under the name `llm_router.publisher_funded`. The sites publish both
fields: `keyless` for this runtime, `publisher_funded` for other readers of the manifest, such as the challenge's own check.

**Risk.** Medium. The free route sends the conversation to the page's proxy (`workers/wallet-proxy`), which sends it on to
the model provider; the member should be told (the chat intro says it is free and limited each month). The wallet's proxy
address is a placeholder until it is deployed.

**Upstream.** Yes, as an opt-in manifest field. Suitable once the proxy contract is documented.

## 0006 review fixes

What an independent review of the assistant found.

- **Partners give answers only.** A partner's site actions are no longer looked for or run (`resolveRemote` does not call
  `registerRemoteActions`), so no bridge frame or window is opened for a partner and nothing about its actions can hold up
  or lose its answer. The page's own actions are unchanged.
- **Consent by full origin.** A consent card names the destination as scheme, host and port, and "Always allow" is kept for
  exactly that. Only what the member typed, a link already stored from that, or the page's own files may widen the list of
  sites that may be contacted; a partner's network or `links.json` cannot.
- **No card for a call that will not be made.** The peer list, cycles, depth and the question's limits are checked before
  the member is asked. Cards about other sites are put one at a time, and a no to a partner or an MCP tool holds for the
  rest of the question.
- **The member's key.** It is never sent to the free router's host, whatever the scheme, port, case, path or trailing dot,
  and never over plain `http` except to this computer (`localhost`, `127.*`, `[::1]`). The model list follows the same rule.
- **A form refused before anything ran** (the page's own review threw) can be sent again. After a yes it stays consumed.
- **Repeats of a local write** are recognized only while what it works on is unchanged: an action may give `stateKey`.
- **Hidden and direction-changing characters** (U+202E and the like) are named, as `[U+202E]`, on consent cards and in the
  runtime's own dialog (`visible.js`).

**Risk.** Medium. A page that relied on a partner's site actions loses them (the wallet never did). A member whose own
provider runs on the same host name as the page's free router can no longer use it with a key. A partner can still reach
its own onward peers (`allowed_peers` in its manifest), each behind a card that names the origin.

**Upstream.** The key, consent, card and form fixes, yes. "Partners give answers only" is the wallet's choice and would
need to be an option.

## 0008 partner answers only

**Gap.** A partner network is downloaded and run in this page. Its manifest could name a coded-tool bundle, which the
runtime fetched and ran, without asking, in a worker on the wallet's own origin: the worker has no network, but it has this
site's IndexedDB, so it could read the member secret and the name and rewrite the state's records (security finding S1,
reproduced in `e2e/tests/wallet-hostile-partner.spec.mjs`). A partner's REST tools ran without a card too. And every agent
of the page's own network, the helper that reads partner replies included, was given the page's `website_*` tools.

**Change.**
- A partner gives answers only: its coded tools and REST (`toolbox`) tools are not offered and, if asked for anyway, not
  run (checked again at call time). Its bundle address is never set, so nothing is fetched and no worker starts.
- In the page's own network an agent is offered the `website_*` tools its own `tools` list names (the upstream rule), and
  only the front agent is, when no agent names any. The wallet's helper that reads partner replies names none.
- A partner that is already in the call chain is still not offered; asking for it anyway now says it is already in the
  chain, not that there is no such tool (this is what the cycle drill shows).

**Risk.** Low for the wallet. A partner whose answers depended on its own code now answers without it. A partner's MCP
tools are unchanged: each call still asks (0001). A page whose helper agents used site actions would lose them.

**Upstream.** The first two, yes, as the default for any page that keeps personal data on its origin.

## 0009 page sly_data and daily limit

**Gap.** A page had no way to give the chat `sly_data` of its own. The free
assistant's server now also limits each connection per day, and the runtime had no words for that refusal.

**Change.**
- The chat passes what the page's `engine.chatSlyData()` hook returns, and nothing without the hook. The wallet returns the
  review month only (`sly.js`), and its network allows only `review_month` to a partner
  (`allow.to_downstream.sly_data`).
- The proxy's `client_daily_capped` is shown as "today's limit for your connection", with the own-key way out.

**Risk.** None for other pages (no hook, no change).

**Upstream.** Yes.

## 0010 shared daily allowance

**Gap.** The free assistant's model has a free allowance per day for all visitors together. The runtime had no words for
the refusal when it is used up.

**Change.** The proxy's `default_inference_daily_capped` is shown as today's shared allowance, with the own-key way out.

**Risk.** None. **Upstream.** Only with the proxy.

## 0011 ask the only partner

**Gap.** A helper whose one job is to ask a partner network could answer without asking it. On the live site the free model
did: it wrote the Chinese itself and the answer was credited to the translation partner, with no card and nothing sent.

**Change.** In the page's own network, a helper whose only tool is one partner network must call it on its first step
(`tool_choice` names it; the visitor is still asked on the card). If it answers without that call, its words are dropped and
the front agent is told the partner was not asked.

**Risk.** Low. A helper with no partner, with several tools, or in a partner's network behaves as before. A provider that
ignores `tool_choice` gets the plain "was not asked" message. **Upstream.** Yes.

## Not covered, on purpose

- `langchain-runner.mjs` and `generated/` are used only by non-static deployments. The wallet is `deployment.mode: static`.
- Coded tools (`sandbox.js`) and non-GET REST toolbox calls of the page's own network: the wallet has none, and since 0008 a
  partner's never run. The REST toolbox GET has the timeout; the coded-tool bundle fetch does not.
- The bridge page that a site serves for others (`serveActionBridge`) is not changed. The wallet serves one, which shares a single public read (`get_hours_rule`), and since
  0006 does not open a partner's.
