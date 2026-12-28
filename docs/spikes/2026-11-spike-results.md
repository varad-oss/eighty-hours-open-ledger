# Day-one spike results (Task 2) - 19 Nov 2026

> **THROWAWAY.** Everything in `docs/spikes/` is spike code. It is labelled, never imported by product code, and may be
> deleted. The decisions below are what survives. The skill runtime (`.claude/skills/agentify-website/runtime/`) was
> read, not modified.

## Result table

| # | Step | Result | Evidence |
|---|---|---|---|
| 1 | Ed25519 (WebCrypto) + RFC 6962 inclusion proof in real browsers | **PASS** on chromium 159.0.8154.6, firefox 159.0, webkit 27.2 (Playwright 1.65.1 builds) | `ed25519-run.log` |
| 1b | `@noble/ed25519` 2.3.0 fallback in the same three engines (informational) | **PASS**, and cross-verifies WebCrypto signatures both ways | `ed25519-run.log` |
| 2 | Peer-run MCP `tools/call` with CORS, page on another origin, preflight | **PASS locally** (Node http server standing in for the Worker, different origin and port). **Not on real `*.workers.dev`: re-verify in Task 21** | `cors-run.log` |
| 3 | Model drives 3 sequential `website_*` reads then 1 confirmed irreversible write | **Structure PASS** with `ScriptedModel` through the real `engine.js`/`runner.js`/`actions.js`: 1/1 deterministic wiring check (structure PASS); model success rate UNVERIFIED. **Real model (`alibaba/qwen3.8-flash`, >= 8/10): UNVERIFIED** (no key in this environment) | `llm-chain-run.log` |
| 4 | Runtime patch points with file:line | **DONE**, see section 4 | read of `runner.js`, `engine.js`, `remote.js`, `action-transport.js`, `actions.js`, `mcp.js` |

Reproduce (from the repo root, after `cd docs/spikes && npm install --no-package-lock && npx playwright install chromium firefox webkit`):

```
node docs/spikes/run-ed25519.mjs     # step 1; also cross-checks vectors with Node crypto
node docs/spikes/run-cors.mjs        # step 2; three engines
node docs/spikes/run-abort.mjs       # supporting evidence for patch 2 (AbortSignal)
node docs/spikes/llm-chain.mjs       # step 3 (scripted)
```

`docs/spikes/package.json` is a nested, non-workspace package (playwright 1.65.1, @noble/ed25519 2.3.0 exact). The root
workspace and `pnpm-lock.yaml` are untouched. Playwright browsers were installed with `npx playwright install chromium
firefox webkit` (an allowed tool install; they live in `~/Library/Caches/ms-playwright`).

---

## 1. Ed25519 + RFC 6962 in the browser

`ed25519.html` runs, in each engine:

- WebCrypto `generateKey({name:"Ed25519"})`, sign and verify a JSON payload, tampered payload rejected.
- `exportKey("raw")` (32 bytes) then `importKey("raw", ...)` and verify. This is the shape the library will use for keys
  published in `/.well-known/attest-keys.json`.
- JWK `{kty:"OKP", crv:"Ed25519", x}` export and import (`importKey("jwk", ...)` with only `kty, crv, x`).
- JWS compact `EdDSA` sign and verify (`header.payload.signature`, base64url).
- RFC 8032 section 7.1 TEST 2 vector (public key import + known signature verifies; altered message rejected). The same
  vector is verified by Node `crypto` in `run-ed25519.mjs`.
- RFC 6962 inclusion proofs, verified with the RFC 9162 section 2.1.3.2 algorithm over WebCrypto SHA-256. The vectors
  are hard-coded in the page: the 8-leaf Certificate Transparency reference tree, all 36 audit paths for tree sizes 1..8.
  They were computed independently by `gen-merkle-vectors.mjs` with Node `crypto`, and `run-ed25519.mjs` re-derives
  them and asserts they equal the hard-coded ones. Roots for sizes 1, 7 and 8 equal the published CT reference values
  (`6e340b9c...`, `ddb89be4...`, `5dc9da79...`), so the hashing is not merely self-consistent.
- Negative cases all return false: wrong leaf, wrong index, one flipped proof byte, wrong tree size, truncated proof,
  wrong root.
- `@noble/ed25519` 2.3.0 with `etc.sha512Async` bound to `crypto.subtle.digest("SHA-512")`: sign, verify, RFC 8032 vector,
  and WebCrypto-signature-verified-by-noble and noble-signature-verified-by-WebCrypto, in all three engines.

Result: every check true in chromium, firefox and webkit. `secureContext` was true (page served from `localhost`).

Caveats worth knowing:

- Playwright's WebKit is a WebKit build, not shipping Safari. Real Safari (macOS 14+/iOS 17+) supports WebCrypto Ed25519
  per vendor documentation but was **not** tested here.
- An inclusion proof alone cannot detect a lie about tree size when the leaf follows the same path in both trees (leaf 3
  in a 7- and 8-leaf tree). The signed tree head binds size to root; the verifier must take the size from the verified
  STH, never from the proof or the attestation. (This is what the spec's "against a fresh STH" already says.)
- WebCrypto needs a secure context (https or localhost). Pages opened from `file://` will not work; fine for deployed
  static sites.

## 2. Peer-run MCP with CORS (local stand-in)

Deviation from the brief, by instruction: Cloudflare is not set up, so nothing was deployed. `cors-worker/worker.js` is
written against the Web-standard `Request`/`Response` API (it can be pasted into a Worker as
`export default { fetch }`), served by `cors-worker/server.mjs` on `127.0.0.1:PORT_A`. The caller page is on
`http://localhost:PORT_B`. Different host and port, so cross-origin in every engine. The caller page uses the **real**
runtime `McpClient` (`runtime/mcp.js`), so the header set is the one the runtime really sends. **Re-verify on a real
`*.workers.dev` URL in Task 21.**

### Request headers the runtime sends

First request (`initialize`) is preflighted with:

```
OPTIONS /mcp
Origin: http://localhost:PORT_B
Access-Control-Request-Method: POST
Access-Control-Request-Headers: content-type,mcp-protocol-version
```

(`Accept: application/json, text/event-stream` is CORS-safelisted, so it is not listed.) After the server returns a
session id, every later request's preflight asks for `content-type,mcp-protocol-version,mcp-session-id`. The POST itself
carries `Content-Type: application/json`, `Accept: application/json, text/event-stream`,
`MCP-Protocol-Version: 2025-06-18` and (after initialize) `Mcp-Session-Id: <uuid>`.

### Response headers that worked (all three engines)

Preflight response, `204 No Content`:

```
Access-Control-Allow-Origin: http://localhost:PORT_B     (exact origin, echoed only if on the allowlist)
Vary: Origin
Access-Control-Allow-Methods: POST, OPTIONS
Access-Control-Allow-Headers: Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id
Access-Control-Max-Age: 600
```

Actual `POST` responses (200, 202 for `notifications/initialized`) repeat `Access-Control-Allow-Origin`, `Vary`, and add:

```
Access-Control-Expose-Headers: Mcp-Session-Id
```

Negative findings (each proven, all three engines):

| Variation | Effect |
|---|---|
| `Expose-Headers` omitted | Request succeeds but `resp.headers.get("Mcp-Session-Id")` is `null`; `McpClient.sessionId` stays null; the next call fails server-side with "missing Mcp-Session-Id". **Silent failure shape.** |
| `Mcp-Session-Id` missing from `Allow-Headers` | `initialize` works, the second request's preflight fails: `TypeError: Failed to fetch` (chromium), `NetworkError when attempting to fetch resource` (firefox), `Load failed` (webkit). Chromium console says "Request header field mcp-session-id is not allowed by Access-Control-Allow-Headers in preflight response". |
| Origin not on allowlist | Worker answers the preflight 403 with no `Access-Control-Allow-Origin`; a POST gets no ACAO either; the browser blocks. |
| `Access-Control-Allow-Origin: *` with the explicit header lists above | Works in all three engines (no credentials involved). |
| `*` for `Allow-Headers` and `Expose-Headers` as well | Also works in all three engines (current builds). Prefer the explicit lists anyway; they are the more widely supported form. |

`McpClient` has **no timeout**: a `tools/call` that never answers leaves `callTool` pending (verified: still pending after
4000 ms in all three engines). See patch 2.

### Notes for Task 10 (issuer Worker)

- Browsers send `Origin` on every cross-origin POST; the Worker must answer `OPTIONS` itself (204) before any auth or
  routing.
- Public, unauthenticated, read-only endpoints (`/.well-known/attest-keys.json`, `attest-log.json`, inclusion and
  consistency proofs) can use `Access-Control-Allow-Origin: *`. State-changing endpoints (issuance, the `tools/call`
  endpoint) should use the exact-origin allowlist plus `Vary: Origin`. With `*`, never combine credentials.
- If the Worker stays stateless and never issues `Mcp-Session-Id`, the session header requirements disappear; the
  runtime then never sends it. If it does issue one, both `Allow-Headers` (request side) and `Expose-Headers`
  (response side) are mandatory.
- `Access-Control-Max-Age: 600` was sent in all runs; preflight caching was not measured separately.
- Not covered by this local run: Cloudflare's own behaviours (automatic `OPTIONS` handling is off for Workers; the
  Worker must do it), custom-domain vs `workers.dev`, and any `Access-Control-Allow-Private-Network` oddity (not
  expected for public Workers).

## 3. Model drives a chain (scripted only)

`llm-chain.mjs` builds a real `Engine` (from `engine.js`) with a real `ActionRegistry`, injects the top network and the
`ScriptedModel` from the skill's `templates/tests/scripted_model.mjs` (a template file, not part of `runtime/`) as `llm`, and calls `engine.runTurn(...)`, so the path is
`runTurn -> _makeCtx -> runAgent -> runAgentManual -> buildToolTable -> executeToolCalls -> dispatchToolCall ->
ActionRegistry.prepare/execute -> confirm callback`. `loadTop()` is skipped (its network I/O is not under test).

Chain: `website_read_notice`, `website_fetch_attestation(northgate)`, `website_fetch_attestation(riverbend)`, then
`website_submit_verification` (`effect: "irreversible"`), then a text answer.

- **The scripted chain completes** (a deterministic wiring check: the script is repeated 10 times, but identical runs carry no rate information, so this is 1/1, not 10/10), with the effects in order and exactly one confirmation callback invocation. This
  proves structure only; it says nothing about whether a real model chooses this chain. **UNVERIFIED for
  `alibaba/qwen3.8-flash`. The >= 8/10 criterion and the Opus 5.5 escalation (< 5/10) have not been evaluated.**
- Declining the confirmation: the write never runs; the model sees
  `{"status":"cancelled","message":"Customer declined; nothing was submitted."}`.
- With no UI hook attached, the engine's default `onActionConfirm` is decline-all (`engine.js:118`), so an unconfigured
  engine cancels irreversible writes (fail closed).
- Reads and `effect:"write"` actions run with no confirmation (see patch 1; confirmation callbacks requested: 0).

### What the model is given vs. what stays out of its context

Given on every model call (measured on the 5-tool scripted site, `cruse` enabled):

- System prompt: the agent's instructions plus runtime notes, 2153 characters here. Because `cruse` is on and website
  tools exist, `runAgent` appends "Website operations are connected as website_* tools..." (`runner.js:498-501`).
- Tool definitions, 2144 characters for 6 tools: `website_<name>` for each `actions.agentTools` entry whose action is
  `availability: "local-only"` (the three reads, the reversible write, the irreversible write) plus `render_cruse`.
  Each carries only `description` and `inputSchema` from the action definition (`runner.js:208`).
- Prior conversation turns for the top front agent, then the user text.
- Each tool result as a message: the receipt `{action, requestId, status, result}`, where `result` is whatever the
  action's `execute` returned (`actions.js:145`). Failure: `{status:"unknown", error}`, `{status:"not_started"}`;
  decline: `{status:"cancelled", message}` (`runner.js:359`); validation failure: a plain "Error from tool ..." string
  (`runner.js:312`).

Kept out of the model's context (asserted by the script over every message of every model call):

- `sly_data` keys and values: the vault (`legal_name`, `case_ref`, `member_secret`) lives in `ctx.slyData`, which is never
  serialised into `messages`.
- Anything an action keeps inside its closure: a JWS the action fetched and verified in code never appears unless the
  action returns it. The design's rule (return verdicts such as "verified 42 h, Northgate, log #17") is enforceable
  because the model only sees `execute`'s return value.
- The confirmation dialog contents (arguments shown to the user) do not go to the model; only the outcome does.
- Coded-tool and peer internals (not exercised here).

Structural facts that matter for Task 18's instructions:

1. **Siblings in one assistant turn run sequentially, in the model's order** (website tools are `parallelSafe:false`,
   `runner.js:207`; `executeToolCalls` then uses concurrency 1, `runner.js:282-284`). A model that emits
   `submit` before the read it depends on in the same turn gets the submit executed first. The template's rule
   "in the turn you call the irreversible action, first call the read action and wait for its result" is the right shape;
   keep it and keep it short.
2. Step budget: `max_steps` default 12 model round trips per agent invocation (`runner.js:553`); a 3-read + 1-write chain
   plus the final answer is 5 model calls, comfortably inside it.
3. The model's only handle on "needs the user's yes" is the receipt status; the template already tells it not to ask in
   chat. Patch 1 makes `write` do the same as `irreversible`, so the instruction text can say "any write asks the
   visitor in the browser".
4. For a real-model run (when a key exists): replace `ScriptedModel` with `new LlmClient({baseUrl, apiKey, trace})` from
   `runtime/llm.js` (`chat({model, messages, tools, ...})` is the same interface); run 10 times; record the failure shape.
   Nothing else in `llm-chain.mjs` changes.

## 4. Runtime facts and patch points (runtime commit pinned in `runtime/README.md`: nsdeploy `53a787c` + agentic-web edits)

Paths are under `.claude/skills/agentify-website/runtime/` unless prefixed "skill templates/" (those are under `.claude/skills/agentify-website/templates/`). Line numbers are as of this commit (`build/p0`).

### Patch 1: confirm `write` effects like `irreversible` ones (show destination + arguments)

Current behaviour: only `irreversible` model-tool calls are confirmed.

| Where | What to change |
|---|---|
| `runner.js:356-357` | `const confirm = registered.effect === "irreversible" ? ctx.confirmWebsiteActions : async () => true;` becomes `registered.effect !== "read"`. **This is the gap**: a `write` receives `async () => true` and runs unconfirmed. |
| `runner.js:203-204` | Tool-visibility gate: `(action.effect === "irreversible" && typeof ctx.confirmWebsiteActions !== "function")` becomes `action.effect !== "read" && ...`. |
| `runner.js:349-352` | Same condition inside the call-time guard (`registered.effect === "irreversible" && ...`). |
| `runner.js:495-497` | Same condition in `proposalCatalog` (decides whether a non-callable action is offered as a CRUSE proposal instead). Keep all three in step. |
| `actions.js:130-132` | `ActionRegistry.execute` already calls `confirm(items)` with `{action, description, origin, effect, arguments}` for every plan and runs nothing before it resolves. `origin` is `new URL(entry.base).origin`, i.e. the **wallet's own origin**, not the third party being contacted. To show the real destination, add a `destination` field. |
| `actions.js:70` (destructure of the definition), `:80` (entry), `:85` (catalog), `:132` (confirm items) | Plumb an optional `destination` (string URL/origin) from the action definition to the confirm items. `:85` is serialised into the model's catalog; `destination` there is harmless and arguably useful. |
| `action-transport.js:45` | `reviewActions` renders `${i.action} - ${i.origin} (${i.effect})\n${description}\n${JSON.stringify(arguments)}`. Add the destination line. **But** the site template replaces the dialog (`engine.onActionConfirm = AssistantMount.review`, skill `templates/site.js:54`, `ui.js:601` is the default), so the wallet's own `site.js` dialog must also render `destination` (wallet-owned code, not a runtime patch). |

Facts that reduce the work: the chat-form submit path (`engine.js:476`, `submitActions`) already confirms **every** effect
via `actions.execute(plan, this.onActionConfirm, ...)`, and the bridge executor (`action-transport.js:216`) already
reviews every non-read effect. Only the model-tool path (`runner.js:356`) skips `write`. The patch is small.

Third-party MCP calls are a separate consent path and need attention too (design §7.4 says issuer MCP calls are
confirmed with destination and arguments):

- `runner.js:41-52, 149, 392`: `requiresThirdPartyApproval(ref, ctx.baseOrigin)` skips MCP consent entirely (discovery and call) for same-origin MCP, so this whole consent path would not fire if an issuer were ever hosted on the wallet origin; keep issuers on separate origins.
- `runner.js:392-407`: the call-time consent card is `ctx.requestConsent({kind:"mcp", phase:"call", peerOrigin: host,
  requestText})`. `host` is only the hostname (`runner.js:396`, `hostOfUrl`), the tool name is not included, and
  `requestText = argsToText(args)` returns `args.request`, then `args.input`, then `args.input_string`, and only then
  `JSON.stringify(args)` (`runner.js:20-27`), so an MCP tool with a `request` argument shows just that string.
  Patch: pass `tool: entry.mcpName`, full `entry.client.url`, and `JSON.stringify(args)`.
- `engine.js:132, 135`: choosing "always" stores a per-origin approval that skips every later prompt for that origin.
  For `write` MCP tools this must not apply.
- `engine.js:133`: **with no `onConsent` hook, `requestConsent` returns "allow"** (headless default). Fine for
  tests, dangerous if the wallet ever boots without the dialog; the wallet's Proof panel/test should assert the hook is
  attached.
- MCP tools carry no `effect` metadata in the runtime (`runner.js:164`, only name/description/schema), so the runtime
  cannot tell read from write for MCP; the issuer MCP tools must all be treated as `write` (as the design says), or tagged
  in the wallet's manifest.

### Patch 2: fetch timeout (AbortSignal) on partner manifest / network / links fetches

None of these fetches has a timeout today. They all return the browser's default (effectively unbounded) wait.

| Call | Location | Partner-controlled? |
|---|---|---|
| `fetchManifest`: `fetch(url)` | `remote.js:9` (used by `engine.js:154` own site, `:284` link validation, `:419` partner) | yes (`:419`, `:284`) |
| `fetchText`: `fetch(url)` | `remote.js:16` (used for the partner HOCON at `engine.js:194`) | yes |
| `/links.json` | `engine.js:243` (inside `_loadPublishedLinks`, called from `_compile` at `engine.js:197`, so also for every partner) | yes |
| link persistence POST | `engine.js:265` (own origin) | no |
| coded-tool bundle | `sandbox.js:24` | yes (partner bundle) |
| MCP JSON-RPC | `mcp.js:38` (`fetch(this.url, {method:"POST", ...})`; `callTool` at `mcp.js:89-95`) | yes |
| REST toolbox | `runner.js:619` | configured backend |
| router check (own mock router) | `engine.js:44` | no |
| action bridge handshake and requests | `action-transport.js:101` (10 s / 120 s popup) and `:121` (15 s / 180 s) | already bounded |
| own-origin bridge manifest | `action-transport.js:179` | no |
| LLM | `llm.js:123` already takes an external `signal`; no timeout of its own | provider |

Suggested patch: add one helper in `remote.js`, e.g. `export function timedFetch(url, init = {}, ms = 8000)` using
`AbortSignal.timeout(ms)` (merged with `init.signal` via `AbortSignal.any` when present) and use it at the rows marked
yes, converting the abort into an `Error("<host> did not respond within 8 s")` so `engine.js:437-440` (`resolveRemote`'s
catch: `trace.fail` then rethrow) and `Session.invoke`'s `return "Error from <host>: ..."` (`engine.js:610-613`) surface a
visible error rather than a hang. For MCP writes, a timeout after send must be reported as **unknown outcome and never
retried** (design §7.4): `ActionRegistry.execute` already does this for site actions (`actions.js:147-149`, receipt
`status:"unknown"`, default `timeoutMs` 180000, range 100-300000 at `:70/:74`); the MCP path (`runner.js:408`) has no
equivalent and its failure is a plain "Error from tool ..." string the model may retry (`runner.js:312`). Wrap
`callTool` and return an explicit "outcome unknown, do not retry" string.

Evidence (`abort-run.log`, all three engines): `AbortSignal.timeout` and `AbortSignal.any` exist; aborting a hung
cross-origin `fetch` rejects after ~1.5 s. **Engine difference:** chromium and firefox reject with
`TimeoutError`, **webkit rejects with `AbortError`** for a timeout. Detect timeouts with `signal.aborted`, not
`error.name === "TimeoutError"`.

Also note: the 90 s composition deadline (`runner.js:65, 78`, set at `engine.js:533`) is only *checked* when a new agent
or remote call starts. It does not interrupt an in-flight fetch or model call, so it is not a substitute for patch 2.

### Patch 3: manifest-configurable bounds within runtime maxima

| Bound | Hard-coded at | Notes |
|---|---|---|
| 24 agent invocations per query | `engine.js:532` (`maxAgentCalls: 24`); enforced `runner.js:76-84` | |
| 4 remote (third-party) calls per query | `engine.js:529` (`maxRemoteCalls: 4`); enforced `runner.js:63-74` | |
| 1 call per peer per query | `engine.js:530` (`maxCallsPerPeer: 1`) | |
| 90 s deadline | `engine.js:533` (`Date.now() + 90_000`); checked `runner.js:65, 78` | |
| depth 5 | `remote.js:29` (`maxDepth = 5`); checked `remote.js:54`, called from `engine.js:406`; the registry is constructed at `engine.js:104`, before the manifest is loaded | the constructor never receives a value, so it is never configurable today |
| model steps per agent | `runner.js:553` (`spec.max_steps \|\| network.config.max_steps \|\| 12`, and for partners `min(..., ctx.maxSteps)` from `engine.js:378, 396-398`) | already configurable per network in the HOCON; partner cannot raise it |

Patch: in `loadTop` after the manifest is known (`engine.js:157`) read a new optional manifest block
(for example `limits: {max_depth, max_agent_calls, max_remote_calls, deadline_ms}`) from **`this.top.manifest` only** (never a
partner manifest), clamp each with `Math.min(runtimeMax, value)` and `Math.max(1, ...)`, and use the clamped values
at `engine.js:526-534` and by assigning `this.registry.maxDepth` (`remote.js:30`). A lower bound in the wallet manifest is what
makes the over-budget check demonstrable (e.g. `max_remote_calls: 1`), and the runner's existing skip messages
(`runner.js:442, 483`) are what the model and the Proof panel will show.

### `allowedUpstreamSly` and sly_data over MCP (design §14.1 check)

- **`allowedUpstreamSly` is truly unused.** It is defined at `kernel.js:57-59` (reads `allow.to_upstream.sly_data`) and
  referenced nowhere else in the repo (checked with a repo-wide search: only `kernel.js` and the design doc). Only
  `allowedDownstreamSly` is used: for coded tools (`runner.js:373`) and for the peer-network request
  (`runner.js:454`).
- **Peer networks cannot return sly_data.** `Session.invoke` returns the parsed text/presentation result (`engine.js:607,
  612`); `runner.js:460-462` hands that back to the model as a tool result. The peer's own `slyData` is a copy
  (`engine.js:602`) that dies with the invocation. Coded-tool results merge sly_data back only *within* the same
  context (`runner.js:383`, `mergeToolSlyData` at `:235-246`). So §14.1's "no structured upstream return" is **confirmed**.
- **MCP tool-call arguments cannot carry sly_data: confirmed.** `callTool` sends exactly
  `{name, arguments: args}` (`mcp.js:91`), where `args` is the model's own JSON arguments (`runner.js:408`); the context's
  `slyData` is not merged in, and `filterSlyData` is not applied on this path. The MCP result is flattened to text
  (`mcp.js:92-94`), so any structured data returned by an MCP tool reaches the model as text.
- **Correction/nuance to §14.1:** sly_data *can* reach an MCP server as **HTTP headers**: `engine.js:451`
  (`slyData.http_headers[url]`) is passed to `new McpClient({headers})` and sent on every request (`mcp.js:34`). That map
  is read from the `slyData` given to `_makeCtx` at the *first* resolution of that URL and cached per URL
  (`engine.js:449-454`), and it is not filtered by any `allow` block. The model cannot write it. The wallet must simply
  never put secrets under `sly_data.http_headers`, and the Proof panel's "sly_data allowed fields" view should show
  that key as a channel. This does not change the design's conclusion (issuer calls are in-code site actions).
- REST toolbox calls also read `ctx.slyData.backend_token` without an allow filter (`runner.js:611`); unused by the
  wallet.

## 5. Decisions

**Task 3 (library crypto): use WebCrypto Ed25519 as the primary path.** It passed in all three engines (including
webkit); Node's own `crypto` (`verify`, `createHash`) independently confirmed the RFC 8032 vector and the Merkle vectors. Running WebCrypto `crypto.subtle` Ed25519 under Node (for the library's unit tests) was not exercised in this spike; Task 3 should check it first. Structure the signature module with a small injectable
`{verify(publicKeyRaw32, sig, bytes)}` seam, and feature-detect (`importKey` in a try/catch) so a failing browser falls back
to `@noble/ed25519` pinned at **2.3.0** with `etc.sha512Async` bound to `crypto.subtle.digest`. Do **not** vendor noble
into the shipped bundle by default; it was proven compatible both ways, so vendoring is a one-file addition if a real
Safari/iOS check (not done here) fails. Use RFC 9162 section 2.1.3.2 for inclusion verification, take the tree size from the
verified STH, and reuse the hard-coded CT reference vectors in `ed25519.html`/`gen-merkle-vectors.mjs` as T3's golden
tests (sizes 1..8, all audit paths, plus the negative set).

**Task 10 (issuer Worker CORS):** answer `OPTIONS` with 204; echo the exact caller origin from an allowlist with
`Vary: Origin` for state-changing and `tools/call` endpoints; `*` is acceptable for public read-only well-known and proof
endpoints; `Access-Control-Allow-Headers: Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id` (the last only if
the Worker issues sessions; the runtime sends it only after receiving one); `Access-Control-Expose-Headers: Mcp-Session-Id`
whenever it is issued; `Access-Control-Allow-Methods: POST, OPTIONS` (add `GET` for proof endpoints);
`Access-Control-Max-Age: 600`. Prefer a stateless Worker with no session id. Include these headers on every response,
including 202, 4xx and 5xx. **Re-verify on real `*.workers.dev` in Task 21.**

**Task 18 (instruction shaping):** keep the template's rules that the model reads before it writes, in separate turns,
and that it must not ask for confirmation in chat; add "any write is confirmed by the browser" once patch 1 lands;
instruct on the receipt statuses (`succeeded`, `cancelled`, `unknown`, plain "Error from tool"). Keep tool descriptions
short and action-shaped (schemas and descriptions are the whole tool interface; ~2.1k chars for 6 tools is cheap).
Return **verdicts, never JWS bytes or commitments**, from every action `execute`: that is the enforcement point and it
holds (leak checks pass). Consider `cruse: {version: 1}` carefully: it adds `render_cruse` and a long CRUSE paragraph
to every call. **The real-model chain rate is UNVERIFIED: Task 18 (or the first task with a key) must run
`llm-chain.mjs` with `LlmClient` for 10 runs and apply the >= 8/10 / Opus-escalation rule.**

**Task 19 (runtime patches):** patch points in section 4. Order: (1) write confirmation including `destination` plumbing and
the MCP consent card; (2) `timedFetch` plus MCP unknown-outcome handling; (3) manifest `limits` read from the top manifest
only. Mark each edit with a clear "Changed by Open Ledger" comment (the runtime README convention) and offer them upstream.
Add tests with `ScriptedModel`: a `write` tool now invokes the confirm callback and is cancelled when declined (current
behaviour is the `writeUnconfirmed` case in `llm-chain.mjs`), a hung partner fetch yields a visible error within the
timeout, and over-budget skip messages appear with a lowered manifest limit.

## 6. Open risks

1. **Real-model chain reliability is unmeasured** (no key). The scripted pass proves wiring, not model behaviour. If
   `qwen3.8-flash` fails the 3-read-then-write chain, the fallbacks are Opus-class model or collapsing the three reads into
   one composite read action (fewer steps for the model, same trust story since actions run code anyway).
2. **Real Safari/iOS Ed25519 is unverified** (Playwright WebKit used); keep the noble fallback seam.
3. **CORS on real Workers** is unverified; Cloudflare-specific behaviour (preflight handling, `workers.dev` vs custom
   domain, caching of `OPTIONS`) is for Task 21.
4. **WebKit throws `AbortError`, not `TimeoutError`,** on `AbortSignal.timeout`. Patch 2 must not key on the error name.
5. **Headless consent default is "allow"** (`engine.js:133`) and "always" sticks per origin (`engine.js:132, 135`);
   both weaken the "every third-party write is confirmed" promise unless the wallet changes them.
6. **Runtime deadline is advisory** (`runner.js:65, 78`): it does not interrupt in-flight work, so total latency is
   bounded only once patch 2 exists.
7. **`sly_data.http_headers` is an unfiltered channel to MCP servers** (`engine.js:451`). Never store secrets there.
8. **Dialog fidelity:** the confirm items' `origin` is the wallet's own origin (`actions.js:132`), so without the
   `destination` plumbing the dialog would claim the wrong place. Easy to miss in review.
9. **Local servers are not real hosts:** localhost counts as a secure context and `127.0.0.1` vs `localhost` as different
   origins here; both hold on the real Worker, but mixed-content and https-only rules are not exercised.
10. **Playwright installed browsers** (chromium 1255, firefox 1572, webkit 2388 builds) are an environment change outside
    the repo; no repo dependency was added to the root workspace.

## 7. Files

All under `docs/spikes/` (throwaway):

- `ed25519.html`, `run-ed25519.mjs`, `gen-merkle-vectors.mjs`, `ed25519-run.log`
- `cors-worker/worker.js`, `cors-worker/server.mjs`, `cors-worker/caller.html`, `run-cors.mjs`, `cors-run.log`
- `run-abort.mjs`, `abort-run.log`
- `llm-chain.mjs`, `llm-chain-run.log`
- `package.json` (nested, non-workspace), `2026-11-spike-results.md` (this file)
