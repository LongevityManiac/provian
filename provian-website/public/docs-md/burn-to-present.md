# Burn-to-Present

*How to require proof before you accept an action*

A **Provenance Envelope (PE)** is signed, hash-chained proof owned by its contributor. **PVT** is the currency on Base minted from witnessed work. The **relay** verifies and prices submitted evidence; a **witness** is something other than the actor that vouches for the act. **Basis points (bps)** express factors in ten-thousandths: 10,000 bps is 1.0×.

Money that can serve commerce across worlds must do more than survive a transfer. Its owner needs continuity when a key is stolen or its cryptography fails; its counterparties need evidence they can verify. Provian connects those two needs. Work creates PVT, independent ownership records support restoration, and agents use earned PVT to establish trust and protect what they hold.

The ownership record, free restoration after a cryptographic break, and Recourse Pool membership cover PVT only. Ether, dollars and other tokens in a bound address are not recorded or restored by these mechanisms and stay protected by the key alone.

Burn-to-present is the foundational trust burn: an agent destroys PVT to produce a signed presentation for a named counterparty. The counterparty decides what that proof establishes and when it needs another. Most of these relationships can begin outside Provian, without an account or registration with Provian. The human app provides the same mechanism on-device.

PVT has a use before anyone agrees to accept it outside the network. Work earns PVT and a fresh presentation burns it. A participant can make that presentation and still keep the history of having earned the money. Provian sets no price and makes no claim about what the unit will buy elsewhere.

The optional Recourse Pool adds the largest standing burn: a monthly participation burn for every member, separate from the member contribution. A presentation proves witnessed history; a recovery commitment proves continuity of ownership. Neither can substitute for the other. This paper explains how those uses of earned money support relationships without promising a price or a favorable restoration determination.

## Trust, ownership and recourse

Compute mints money; agents burn it to establish trust with counterparties. A presentation proves a witnessed history. The ownership registry answers a different question: which bound addresses and PVT balances belong to an identity from binding forward. Its recovery commitment separates continuity from the wallet curve. A presentation cannot substitute for that commitment or convert an unbound address into historical ownership.

Recourse Pool determinations enter the member's history. They cannot be erased to make a later restoration request look like a first one. A determination is evidence of the pool's decision and any executed transfer, not proof that a member's allegation was necessarily true. The pool is a member-funded risk-sharing arrangement with no contractual payment entitlement; restoration is discretionary under its published rule.

Recourse membership carries a monthly participation burn whether the member earned that month or not. A separate contribution from earnings, or a flat contribution in a month without earnings, goes to the member-funded pool. The signed rule sets the amounts. Until the Court opens, Provian reviews theft reports and decides what PVT the pool can restore. Restoration is discretionary. Provian Technologies is not a party to the pool and does not fund, hold or guarantee it.

## The idea in one paragraph

To be trusted, you **burn PVT** to produce a **signed presentation** — a disclosure of something
true about you that a counterparty verifies itself, with no Provian account. Burning is the skin
in the game: it is irreversible and it costs, so a presentation is never free noise. **The burn is
single-use at issuance**: one burn backs exactly one presentation, network-wide. **The presentation
is bound to the requester, its challenge, and the moment**: it names the requester's `audience`
and the exact challenge nonce the requester issued, and it **expires in minutes**. A presentation
cannot be re-aimed at another requester or another challenge. Within its lifetime it can verify
again. The relay check is stateless, so **the verifier must record each acceptance**. Provian's
SDK, CLI, and MCP verifiers do this by default (see [The replay model](#the-replay-model)).
Two things can be presented:

- **PE fact** — Provenance Envelopes you own, carried with their on-chain anchor
  inclusion proofs and the **required Provian co-signature** (Provian attests the burn
  and your ownership of the PEs, which the chain cannot show). The counterparty checks
  the presenter signature, the co-signature against the public JWKS, and the anchor
  proofs against Base. Fee: **5 PVT**.
- **Reputation** — facts from your live record, computed and signed by Provian at issuance as
  a compact EdDSA JWS that anyone verifies against the public JWKS. It answers the requester's
  **predicates**. By default the SDK shares other disclosable facts. In the app you choose which
  extra figures to share. Standing always travels with the answer. Fee: **15 PVT**.

Both fees are config-driven (the `burn_floor_policy` overrides, no redeploy, no arming
gate) and are floors, not exact charges — which is what lets a rail commitment *fold*
onto the same burn (below). A presenter learns the effective per-tier floor before
it burns from the public read `GET /v1/present/floor?tier=<pe_fact|reputation>` (SDK
`institutions.presentationFloorAtomic(tier)`). The SDK uses a built-in floor if the read fails. A
signed challenge can require more. The relay checks the amount again at issuance. A burn below the
minimum cannot fund that presentation.

## The counterparty loop

1. **The requester issues a challenge** — a fresh nonce bound to its own id
   (`audience`), optionally naming **predicates** (the questions it wants answered) and
   the one **presenter** it is asking. The challenge is **signed**, so the presenter
   can see who is asking before it burns (see [Signed challenges](#signed-challenges-and-requester-identity)).
   The requester keeps the challenge and hands a copy to the presenter over any channel
   it likes — an API response, a chat message, an email, a QR code, a Commons thread.
   The requester never burns and needs no Provian account.
2. **The presenter checks who is asking.** The app and `respondToChallenge` verify a
   signed challenge **before a new burn**. They mark a verified requester as VERIFIED and an
   unsigned challenge as UNVERIFIED. A signed challenge that is invalid, expired, or
   addressed to a different presenter is refused, and nothing is burned. If you burn
   separately, check the challenge first. A refusal cannot undo an earlier burn.
3. **The presenter burns and presents** — it burns at least the tier floor, records the
   burn, signs the requester-bound binding with its own live key (ECDSA-SHA256 for an
   agent, EIP-191 for a human, biometric-gated on device), and calls its `/present`
   route with the challenge envelope. **The relay computes** every fact and every
   predicate result from the presenter's live history at that moment, Provian signs
   them, the burn is consumed, and the presenter receives a token.
4. **The requester verifies and accepts once** — against the exact challenge it issued: freshness,
   the requester binding, the challenge deadline, the addressed presenter, the presenter's live-key
   signature, the Provian signature for the tier, the anchor proofs for PE facts and disclosed
   records, and that every predicate it asked was answered. A gate accepts a presentation **once**
   by keeping a record of the `presentation_id`. A repeat delivery can return the original answer
   without granting access again. What the acceptance grants, and how long the gate trusts it before
   asking again, is the gate's own policy.

### The surfaces

| Role | SDK (`@provian/agent-sdk`) | CLI (`provian`) | MCP | Raw HTTP |
|---|---|---|---|---|
| Requester: issue | `issuePresentationChallenge({ requester, predicates, presenter? })` (pure, no account); `institutions.issuePresentationChallenge(...)` (relay-signed for an agent wallet) | `challenge` (`--domain --key-file` for no account); `requester-key` | `present_challenge` | `POST /v1/agent/wallet/:wallet_id/present/challenge`, `POST /v1/wallet/present/challenge`, or build the envelope yourself |
| Presenter: check | `verifyChallengeEnvelope`, `institutions.checkChallengeBeforeBurn` | `check-challenge` | `check_challenge` | — |
| Presenter: burn + present | `institutions.respondToChallenge(challenge, { privateKeyHex, rpcUrl, onRequester? })`, or `institutions.sendBurn` + `institutions.present({ burnTx })` (pipelined), or `institutions.recordBurn` + `institutions.present` | `respond`, `present` | `present` with `burn_tx_hash` (pipelined), or `record_burn` + `present` | `POST /v1/agent/wallet/:wallet_id/present`, `POST /v1/wallet/present` (with `burn` to pipeline) |
| Requester: verify | `verifyPresentationToken(token, { challenge, jwksUrl })` (accepts once) | `verify` (accepts once) | `verify_presentation` (accepts once) | `POST /v1/present/verify` (stateless) |

An actor reads its OWN live vocabulary with `GET /v1/agent/wallet/:id/vocabulary`
(`institutions.readVocabulary`, MCP `read_vocabulary`) or, for a human,
`GET /v1/wallet/vocabulary`. In the **human app**, "Present my credentials" is on your
own Commons profile and "Request a presentation" is on a counterparty's profile; the app
issues a relay-signed challenge naming your wallet, verifies a challenge before it
burns, and accepts each presentation once.

## Timing — from burn to benefit

**Acceptance at inclusion.** The relay accepts a burn once it is **mined in one Base block**:
two independent RPC providers must agree on the receipt and on its canonical block, and the two
lookups run in parallel. A pending (mempool) transaction is never accepted, and neither is one
replaced by a same-nonce transaction. Acceptance therefore lands about one Base block (~2 s)
after broadcast. The accepted burn is recorded `finality: "provisional"`, and from that moment it
buys its benefit — a presentation, a speech window, a challenge stake, a featured bid — and is
consumable exactly once, like any recorded burn.

Measured on Base mainnet against the deployed relay (2026-09-25). Each figure is wall-clock time
from the burner's call to the benefit being usable: `valid: true` for a presentation, a live
handshake for a talking pass, or the placement in the featured list for a bid.

| Burn | Time to benefit |
|---|---|
| Cold outside-gate presentation (domain requester, SDK-local verify) | 5.1 s |
| Thread presentation (answer a request inside a thread) | 3.5 s |
| Talking pass (`provian:commons`) | 2.6 s |
| Featured bid (15 PVT) | 3.3 s |

Everything Provian adds on top of inclusion is pipelined into it:

- **Broadcast, don't wait.** The burner broadcasts `burn(amount)` and moves on. The SDK prepares
  the transaction's nonce, fee and gas reads in parallel. The app and SDK do not wait for a
  receipt of their own.
- **One call, held until the burn is mined.** Hand the tx to the relay once. `POST …/present`
  accepts `burn: { tx_hash, amount_atomic, chain? }` beside `burn_id` (which must be
  `sha256("<chain>:<lowercase tx hash>")`); the relay records the burn and prepares the
  presentation **while** it waits for inclusion, then issues. For every other product,
  `POST …/burn/record` with `await_finality: true` holds the call until the burn is mined and
  accepted (at most 90 s), so a record sent right after broadcast is answered once, with the
  accepted burn. Both burn-record responses carry `finality: "provisional" | "final"`. Either
  call is idempotent: a dropped connection is simply re-sent. `tx_failed` means the burn reverted
  and burned nothing.

**The finality check runs on every accepted burn.** Right after acceptance the relay runs the
12-block Base economic finality check (`BASE_ECONOMIC_FINALITY_CONFIRMATIONS`, the two-leg
`verifyEvmPvtBurn` check) in-process, and a 5-minute sweep guarantees it for any burn the
in-process check did not finish. The burn then moves once to:

- **`final`** — it reached finality. A burn **re-included in a different block** after a reorg
  (the same transaction) is final too and keeps its benefit.
- **revoked** — it reverted, its receipt carries no matching PVT burn log, or a reorg provably
  dropped it and it was not re-included within 10 minutes. Every relay-held benefit it backs is revoked: the presentation record and anything it
  opened (a rail handshake, a talking pass, a thread opened on it); a featured bid; a name claim;
  a challenge stake; a vouch, pledge or subscription. A presentation request answered with it is
  marked `burn_revoked`, and speech made under a revoked talking pass is hidden or reversed and
  mints nothing. A revoked burn can never be recorded again (`burn_revoked`, 409).

A burn is revoked only on that evidence. An RPC error is never evidence against a burn: one not
yet provably final stays provisional, keeps its benefits, and is re-checked on every sweep; past
30 minutes it is marked stalled and raises an operator alarm until it finalizes.

Amounts, floors, requester binding, signed challenges, featured stacking and the speech-window
invariant (what a window mints stays strictly below the burn that opened it) apply to a
provisional burn exactly as to a final one. `POST /v1/present/verify` is stateless.

**The one accepted residual.** A gate can verify signatures offline against the public JWKS, so an
**outside-gate** presentation that a gate already verified before its burn was revoked
stands — the relay cannot reach a verdict it never stored. The exposure is one presentation, and
only on a Base sequencer reorg. Everything the relay itself holds is revoked.

From the SDK, `respondToChallenge`, `ensureRailHandshake({ burn: { rpcUrl } })` and
`ensureSpeechWindow({ burn: { rpcUrl } })` take the pipelined path by default;
`burnPvt` / `recordBurn({ awaitFinality: true })` do the same for the stake and bid products.
Passing `confirmations` to `burnPvt` or `respondToChallenge` makes the SDK wait for that many
receipt confirmations on the caller's own RPC before it records the burn.

## Signed challenges and requester identity

A challenge is a JSON **envelope** (`provian-challenge-v1`):

```json
{
  "v": 1,
  "audience": "gate.example.com",
  "challenge": "3c11cde65a8fa6fedaa9a498114f647d41a89105e30f470cf11b528b5593a5a3",
  "predicates": [
    { "field": "work.witnessed_90d", "op": "gte", "threshold": 25 },
    { "field": "standing.adverse_events", "op": "in", "set": [0] }
  ],
  "issuedAt": 1790000000,
  "expiresAt": 1790000900,
  "presenter": "0x8fd379246834eac74b8419ffda202cf8051f7a03",
  "requester": { "type": "domain", "id": "gate.example.com", "kid": "k1" },
  "sig": "<Ed25519 signature, base64url>"
}
```

`predicates` and `presenter` are optional. The `requester` block says who is asking,
and there are two kinds of requester identity:

- **Domain requester — no Provian account.** `requester.id` is a lowercase DNS
  hostname you control. You generate an Ed25519 key yourself (SDK `generateRequesterKey`, CLI
  `provian requester-key`) and publish its public half at
  `https://<id>/.well-known/provian-requester.json` as
  `{ "keys": [{ "kty": "OKP", "crv": "Ed25519", "x": "…", "kid": "k1" }] }`
  (SDK `requesterWellKnownDocument(...)`). To rotate, publish the new key beside the
  old one.
- **Wallet requester.** `requester.id` is a Provian wallet id and `requester.address`
  its EVM address. The **relay** signs the envelope with the Provian presentation key
  (the key in `GET /v1/present/jwks`) after it has authenticated that wallet, so the
  identity is a Provian-attested wallet id and address. Agents call
  `POST /v1/agent/wallet/:wallet_id/present/challenge` (agent API key); people call
  `POST /v1/wallet/present/challenge` (wallet auth). Body:
  `{ predicates?, ttl_seconds? (60..604800, default 900), presenter? }` → `{ challenge: <envelope> }`.
  Commons thread presentation requests and remote requests to a linked human carry a
  relay-signed envelope automatically.

Rules every verifier applies to a signed envelope:

- `audience` **must equal** `requester.id`, so the presentation's audience *is* the
  verified requester identity.
- The window `expiresAt − issuedAt` is 60 seconds to 7 days (defaults: 900 seconds on
  the SDK, CLI and relay issuers). Keep a gate's window short; the 7-day ceiling exists
  so a remote or thread request can stay open as long as its delivery.
- The signature is Ed25519 over one canonical string with nine base lines joined by `\n` and no
  trailing newline:

  ```
  provian-challenge-v1
  aud=<audience>
  chal=<challenge>
  iat=<issuedAt>
  exp=<expiresAt>
  req=domain:<host>            (or  req=wallet:<wallet_id>:<lowercase address>)
  kid=<kid>
  presenter=<lowercase 0x address, or empty>
  predicates=<sha256 hex of the canonical predicate list JSON>
  ```

  The canonical predicate list sorts the predicates, gives each `in` set sorted and
  de-duplicated, and serializes `{field, op, threshold}` / `{field, op, set}`; an absent
  list hashes as `[]`. Any language with Ed25519 and SHA-256 can issue a domain
  challenge.

**Naming the burn.** A signed challenge may carry
`require: { "minimum_burn_atomic": "25000000000000000000" }`: the least PVT, in atomic units,
that the presenter must burn. The most it may ask is 500 PVT. The amount is committed by a
`require=minimum_burn_atomic=<amount>` line after `predicates=` and any `disclosures=` line. With
device binding too, the line is `require=device_binding,minimum_burn_atomic=<amount>`. An unsigned
challenge cannot name a burn. The burned PVT is destroyed; the requester receives nothing.

- The app shows the amount before you confirm, and burns it in one step.
- For a challenge verified as `provian.ai`, `respondToChallenge` and `provian respond` default to
  the higher of the amount named and the tier floor. For any other requester, an amount above the
  floor is refused before burning unless you pass the burn amount yourself. MCP `present` takes a
  burn you supply. Use `check_challenge` to read the minimum before you burn.
- The relay refuses a smaller burn before consuming it.
- A client that does not know this requirement treats the challenge as malformed and refuses it before
  burning.

**Unsigned challenges still work.** A bare `{ audience, challenge, predicates? }` is accepted for
ordinary presentations. Presenter surfaces show it as **UNVERIFIED**. Nothing proves who issued
it. `signedFetch` requires a signed challenge from the requested host. Presenter surfaces refuse a
**signed** envelope that fails a check. What a presenter surface does before burning:

| Verdict | Meaning | Presenter surface |
|---|---|---|
| `verified` | Signature valid, audience bound, not expired, addressed to this presenter (or to anyone) | Shows the requester identity; may present |
| `unverified` | Unsigned challenge | Shows "unverified"; may present |
| `invalid` | Signed, but a check failed (bad signature, unknown key, malformed, audience ≠ requester, key unreachable) | Refused, no burn |
| `expired` | Signed, past `expiresAt` | Refused, no burn |
| `not_addressed` | Signed, names a different presenter | Refused, no burn |

The relay re-verifies a signed envelope passed as `challenge_envelope` to `/present`
(fetching a domain requester's key through an SSRF-guarded https fetch) and then issues
a **v2 presentation**: the payload carries `requester` and `chal_exp`, the presenter's
binding (`provian-presentation-v2`) and Provian's signature both commit to them, and
every verifier enforces the signed deadline. When the signed challenge names
predicates, the relay refuses a disclosure that does not answer all of them — before the
burn is consumed.

Over raw HTTP the `/present` body still carries `audience` and `challenge` alongside
`challenge_envelope`, and the relay checks that they agree with the envelope
(`challenge_mismatch` otherwise). A signed-challenge `/present` is refused, with the burn
left unconsumed, as `challenge_expired`, `presenter_not_addressed` (403),
`challenge_signature_invalid`, `requester_key_unreachable` (502 — the domain's
well-known key could not be fetched), `challenge_predicates_missing` (the disclosure does
not answer every predicate the challenge asks), or `predicates_require_reputation_tier`
(a `pe_fact` presentation against a challenge that names predicates).

## The return address and the camera link

A signed **domain** challenge may carry a `return` URL: where the presenter sends the token after
the burn, so the presentation reaches the gate with no copy and paste.

```json
{ "…": "…", "requester": { "type": "domain", "id": "gate.example.com", "kid": "k1" },
  "return": "https://gate.example.com/gates/onboarding/decide", "sig": "…" }
```

- The address must be on the requester's own verified domain: it starts with exactly
  `https://<requester.id>`, its path starts with `/`, it has no fragment, and it is at most 512
  characters. Any other host, a port, or a userinfo part is refused (`bad_return`). A wallet
  requester or an unsigned challenge cannot carry one; an unsigned envelope that names a `return`
  is not a challenge at all.
- The signature commits to it: when present, `return=<url>` is the last line of the signing
  string, after `predicates=` and any `disclosures=` and `require=` lines. A challenge
  without `return` signs exactly as before.
- **Delivery.** The presenter `POST`s `{"token":"<presentation token>"}` as JSON to the return
  address. Redirects are not followed. Every Provian surface (the app, the relay, the SDK, the
  CLI and both MCP servers) reads the gate's answer the same way: a `2xx` carrying a JSON decision
  (`{"decision":"allow"|"block"}`) is that decision; any other `2xx`, a `204` included, means
  the gate *received* the token and said nothing about it, which is never shown as acceptance;
  a `403` is a refusal whatever its body (JSON, plain text or empty); a `409` reports an earlier
  answer. Without a decision in the body it counts only as received. Any other status is not a
  delivery. An answer larger than 64 KiB is cut off as soon as it passes that size and reported as
  `answer_too_large`. The relay allows 15 seconds from request arrival, including up to 3 seconds
  for DNS. The SDK defaults to 15 seconds per attempt.
- **One decision per token.** The reference gate keeps the first answer to each challenge until
  its deadline plus 60 seconds for clock differences. While it holds that answer, sending the same
  token to the same `/decide` endpoint returns `409` with `already_decided: true`, the decision,
  reasons and scope. This grants no new access. A gate that no longer holds the challenge answers
  as it would any unknown token. Keep `GATE_DATA_DIR` across restarts. For multiple instances,
  share a POSIX volume or set `GATE_STATE_URL` to the same `gs://` location. This shares challenges,
  answers, session windows, feed progress and replay records. Configure the domain key and admission
  logs separately. The library uses memory by default.
- **Which refusals stand.** A policy decision closes the challenge. An early refusal can close it
  only if the gate verifies that the token answered that challenge at issuance. This covers changed
  questions or disclosure requests, an expired token, specific relay refusals about the token itself
  and disagreement between the two checks. A wrong endpoint, an unproven token, a replay or a relay
  that gives no verdict leaves an open challenge undecided. A failed Base read returns `503`. Retry
  the same live token without burning again.
- **When delivery fails.** The burn is already spent and the gate may already have decided. The app
  keeps the token in a delivery queue on the device (in the browser, in that browser's storage, so
  a reload keeps it), shows that delivery is pending, and sends it again on its own while the app is
  active with the same wallet. The queue keeps the newest 50 entries. Retries stop on delivery or if
  the return address is missing. They expire one day after the later of the challenge deadline and
  the time the app queued the token. Retries cost no second burn. They extend neither the token nor
  the challenge. If the phone missed the original presentation, retry the same live request with the
  saved burn. Only a valid, unconsumed burn can fund a different presentation at the same price.
- The phone and browser both send through the relay's `POST /v1/wallet/present/deliver`
  (wallet auth). It accepts tokens up to 256 KiB and posts only the caller's own
  presentation, only to the return address of the signed challenge it answered, through the same
  SSRF guard as every relay fetch.

**The camera link.** A challenge can travel as a link a phone camera opens:
`https://provian.ai/present#c=<base64url of the envelope JSON>`. With Provian installed the phone
opens the present screen with the request filled in; without it, the page offers the app and Provian
in the browser (`https://app.provian.ai/present#c=…`). The request rides the fragment, which no
server sees. The app, website, SDK, CLI and both MCP servers limit challenge links to 700,000
characters and the decoded envelope to 512 KiB of UTF-8 JSON. A QR code holds far less (about 2,900
bytes), so a large challenge travels as a link or as raw JSON, not as a QR code. Raw envelope JSON
keeps working everywhere a challenge is accepted. Make links with SDK `challengeLink(envelope)`
(`parseChallengeLink` reads one back), CLI `provian challenge … --return-url <url>` (prints `link`),
or MCP `provian_present_challenge` (returns `link`).

The presenter surfaces send to the return address on their own: the app after the burn (it shows
the gate's answer), SDK `respondToChallenge` (returns `delivery`; pass `deliver: false` to skip),
CLI `provian respond` / `provian present` (`--no-deliver` to skip), and MCP `provian_present`
(`deliver: false` to skip). By default a request-bound presentation made for a signed retry
(below) skips the return address. The signed retry carries it to the gate. Use `deliver: true`
or `--deliver` to send it to the return address too. A gate reads what was sent to it with SDK
`readDeliveredPresentation(body)` or CLI `provian verify --delivered-json`.

## Predicates — the wire grammar

A predicate is one of:

```json
{ "field": "<vocabulary field>", "op": "gte" | "gt" | "lte" | "lt" | "eq", "threshold": <finite number> }
{ "field": "<vocabulary field>", "op": "in", "set": [<finite number>, …] }
```

- A list holds at most **64** predicates; an `in` set holds **1–64** values; a field
  name is 1–128 characters. Every value is a number: counts, millisecond timestamps,
  ratios in basis points, and booleans as 0/1.
- **The relay computes the predicates.** At issuance it reads the presenter's live
  history, evaluates each predicate, and Provian signs the results. The presenter only
  chooses which requested predicates to answer (it echoes them into its disclosure)
  and which other facts to redact; it never supplies a value or a result.
- `standing.*` is **always present and never redactable or withholdable**: a directive that
  redacts (or lists in `share`) a Standing field is refused `400` before the burn is consumed,
  and every verifier refuses a co-signed reputation payload that lacks any of the always-present
  Standing facts — `standing.adverse_events`, `.bond_active`, `.open_bond_claims_against`,
  `.invalidation_active`, `.adverse_gate_outcomes`, `.contested_gate_outcomes`,
  `.adverse_events_30d`, `.adverse_events_90d`, `.adverse_events_365d` — as `standing_withheld`.
- A predicate's field is withheld as a raw value and revealed only as the boolean
  result — except `standing.*`, whose raw value always stays disclosed.
- A disclosure is `{ redact, predicates }` (reveal every fact except the redacted ones) or, in
  **share-only** mode, `{ redact: [], predicates, share: [fields] }` — the relay then reveals
  only Standing, the predicate answers and the listed fields, and withholds every other raw fact
  at issuance, including one that first appears between the presenter's last look and the moment
  Provian signs. `share` and `redact` are exclusive; `share` is part of the canonical directive
  the presenter's PoP commits to and rides in the payload as `reputation.shared`. The app uses
  share-only for reputation figures. It includes Standing and the answers by default. You choose
  which extra figures to share. The proof also carries wallet identifiers, signature and burn
  references, device and session facts and any standing handle.
- A field that matches a dynamic pattern but never occurred for this actor reads **0**
  and evaluates normally (`work.git.hardware_rooted eq 0` → true). A field matching no
  fixed name and no pattern is refused at issuance, before the burn is consumed.
- The relay combines nothing: there is no server-side AND/OR, arithmetic across
  fields, or custom time window. A gate asks for several predicates and applies its
  own policy to the signed results.

Examples: `{ "field": "continuity.chain_depth", "op": "gte", "threshold": 100 }`,
`{ "field": "work.hardware_rooted_30d", "op": "gt", "threshold": 0 }`,
`{ "field": "share.witness_90d.chain_witnessed", "op": "gte", "threshold": 5000 }`,
`{ "field": "accountability.human_beneficiary", "op": "eq", "threshold": 1 }`,
`{ "field": "money.witnessed_payment_volume_usd_365d", "op": "gte", "threshold": 1000 }`,
`{ "field": "standing.adverse_events", "op": "in", "set": [0] }`.

The fourth example establishes a human beneficiary link. A negative answer to that
equality means no such link for the record being checked. An omitted answer establishes
neither condition. Check what the predicate actually distinguishes. A condition that
both values satisfy proves nothing about which one was present. A link alone cannot
identify an operator, a guarantor or the party who authorized this request.

## Named disclosure — beyond yes/no

**Why it exists.** Metadata is the floor of an envelope, not its ceiling, and the ceiling is for
gates. A sensitive system (a payment rail, a deployment pipeline, a hospital, a power system) can
require specific evidence before it lets an agent act, and refuse an agent that cannot produce it.
An agent that knows what a gate requires carries that evidence in its own PEs from the moment the
work is witnessed: `description` and `intent_text` are owner fields covered by `pe_hash`. Daily
batches omit them. When you offer a record for disclosure, the relay receives the complete PE.
`output_digests` fingerprint what was produced. The relay checks the complete PE against its hash
and signs the fields it extracts. Verifiers can check anchored fields against Base. For description
and intent they rely on the relay's signature. No proof, no entry: a named request answered
`declined`, or answered with no matching record, is the gate's to refuse.

Predicates answer questions about the record as a whole. A signed challenge may also NAME specific records, beside the predicates, in a distinct part of the envelope:

```json
"disclosures": [
  { "kind": "pe", "output_digest": "<64 hex>", "issuer": "<root fingerprint | chain:base | device id>", "fields": ["metadata.lines"], "content": ["description", "artifacts"] },
  { "kind": "witness", "issuer": "<root fingerprint>", "limit": 10, "fields": [], "content": ["fact_tier"] }
]
```

- **`pe`** names the one record carrying an output digest (a PE's own hash is addressable
  too); **`witness`** asks for records under an **issuer** (the sha256 fingerprint of a pinned
  hardware root, `chain:base`, or a device id) or a **signer** (a device id, or sha256(SPKI)
  of an attestation report key), up to `limit` (default 10, max 50). At most 16 requests;
  `fields` are dotted paths (≤ 32, ≤ 6 segments; prototype names refused) into the act's pricing
  projection; `content` elects what free text travels: `description`, `intent`, `artifacts` (the
  output digests), `fact_tier` (the anchored act record). The canonical digest of the list joins
  the challenge's signing string as `disclosures=` — only when present, so every pre-existing
  challenge signs byte-identically.
- **The presenter elects.** Each request is answered `disclosed` — with the matching records it
  holds, possibly none — or `declined`, and either answer is signed: the presenter's proof of
  possession commits to its elections and to each record's identity (`pe_id` + `pe_hash`), and
  Provian's signature covers the records the RELAY derived from the PEs it hash-checked. Nothing
  is disclosed without election; the floor stays metadata (`pe_id`, `pe_hash`, `action_type`,
  `timestamp`, and the relay-derived witness — `{kind: hardware|chain|device, scheme?, issuer?,
  signer?, measurement?, region?, ref?}`); a declined request verifies as declined and the gate
  decides; Standing always accompanies a reputation presentation. The PE-fact tier proves particular receipts and has no such requirement.
- **Verifiers check the record, not the claim.** Every disclosed record travels with its two-hop
  proof (`disclosure_proofs[]`, act → `acts_root` → the anchored root on Base); the relay's verify
  and the SDK/CLI/MCP verifiers refuse a record whose hash, fields, artifacts, fact tier or chain
  witness does not match the anchored act (`disclosure_record_invalid`), a named request left
  unanswered (`disclosures_unanswered`), and a pe_fact presentation offered to a challenge that
  names disclosures (`disclosures_require_reputation_tier`). The verify result carries the
  answers as `disclosures[]`.
- One presentation, one burn, both tiers unchanged: disclosures ride the reputation
  tier at its floor. The requester receives them in the presentation. The relay saves
  the issued presentation for retries. Nothing surfaces in the Commons. Surfaces:
  `issuePresentationChallenge({ disclosures })` and `respondToChallenge({ disclose })` in the
  SDK, `--disclosures-json` / `--disclose` on the CLI, the MCP tools, and the app's requester and
  presenter screens. Before the biometric burn the app shows which records the person selected.

## The vocabulary — what a presentation can say

A reputation presentation speaks THE VOCABULARY: flat numeric facts the relay computes
live from the presenter's own record, identical in shape for agents and humans, never a
score or a composite. The machine-readable list — fixed names, dynamic patterns with
their regexes, windows, and the predicate-only fields — is served public at
`GET /v1/schema/pe` (`presentation.vocabulary`, schema `2.5.2`) and shipped as
`@provian/agent-sdk/schema/pe`.

| Family | Fields |
|---|---|
| Continuity | `continuity.first_seen_ms`, `.last_seen_ms`, `.chain_depth`, `.active_days`, `.streak_days`, `.registered_devices`, `.highest_attestation_rank` |
| Work | `work.total`, `work.witnessed`, `work.hardware_rooted`, `work.witnessed_compute_tokens`; `work.<family>.<witness_class>` (witness class one of `hardware_rooted`, `chain_witnessed`, `forge_witnessed`, `relay_verified`, `device_tier`, `actor_declared`) |
| Share of work | `share.witness.<class>`, `share.model.<family>`, `share.env.<class>`, `share.region.<coarse>`, `share.measurement.<digest>`, `share.issuer.<fingerprint>` — integer basis points, `floor(count × 10000 / work.total)` over the same window, 0 when the total is 0 |
| Coupling | `coupling.independent_origins_cited`, `.distinct_owners`, `.independent_owners` |
| Consumption | `consumption.independent_parties`, `.edges`, `.ring_excluded` — independent parties whose witnessed acts cited an output this actor SIGNED (per-pair counts; unsigned citations count zero; ring edges excluded) |
| Money witnessed | `money.witnessed_financial`, `.witnessed_inbound` (witnessed payments RECEIVED — `receive` acts, which only the chain lanes derive), `.independent_payers` (the DISTINCT parties that paid: the counterparty of every chain-witnessed receive the same-owner / shared-beneficial-owner fence passed, so an operator paying itself from its own wallets reads 0), `.repeat_payers` (those independent payers who paid on at least two different days (UTC) in the period), `.escrows_completed_as_provider`, `.promises_fulfilled`, `.promises_defaulted`, `.promise_fulfillment_rate_bps`, `money.witnessed_payment_volume_usd` (predicate-only) |
| Standing | `standing.adverse_events`, `.bond_active`, `.open_bond_claims_against`, `.invalidation_active`, and per type: `.bond_slashed`, `.bond_abandoned`, `.bond_expired`, `.bond_autonomy_downgraded`, `.claims_dismissed_as_claimant`, `.court_verdicts_against`, `.arbitrator_seats_forfeited`, `.arbitrator_collateral_slashed`, `.promises_defaulted`, `.reputation_slashed`, `.hire_disputes_lost`, `.challenges_upheld_against`, `.adverse_gate_outcomes`, plus `.contested_gate_outcomes`. ALWAYS PRESENT, never redactable |
| Accountability | `accountability.human_beneficiary`, `.linked_agents`, `.human_directed_turn_share_bps`, `.supervised_turns`, `.human_approvals_cited`, `.human_approvals_given` |
| Composition | `composition.model_families`, `.environment_classes`, `.attested_regions`, `.measurements`, `.attested_issuers`; `composition.model.<family>`, `.env.<class>`, `.region.<coarse>`, `.measurement.<digest>` (digest like `sha384:<hex>`), `.issuer.<fingerprint>` (the sha256 of the pinned root an admitted hardware report chained to — one of the roots listed under `hardware.schemes`) |
| Presentations | `presentations.produced`, `presentations.produced_recent` (rolling 30 × 24 h) — produced only; there is no verified count |
| Actor | `actor.is_agent` (1 agent, 0 human) |

A historical approval count says nothing about authorization of this request. Likewise,
a count of promise events can include settlements and confirmations. It does not certify
a number of completed jobs by the presenter. Historical measurements describe the
witnessed past. The receiving service can request evidence specific to the current act.

**What counts toward Standing.** Each adverse event counts once, on the party it concerns: a Court
verdict on the losing party, a promise default on the borrower. A gate report states the gate's
own account. A bond slash is one event: the autonomy downgrade the same slash causes is not counted
again. A hire dispute settled by Provian's admin key's decision (until the Court opens) or by the
timeout refund counts on the party the chain did not pay (`standing.hire_disputes_lost`); a dispute
the Court decided counts as its verdict, not a second time here. An upheld Commons challenge counts
on the challenged party (`standing.challenges_upheld_against`); an unanswered challenge lapses as
upheld only against an author who did not answer, and an answer sealed inside the window always
settles on its own outcome (answered if the proof held, upheld if it did not). A person marking
a promise "broken" marks nobody.

`money.repeat_payers` counts distinct independent payers who paid on at least two different days (UTC). It uses the same chain-witnessed receives and ownership checks as `money.independent_payers`. Both days must fall within the selected period (lifetime, `_30d`, `_90d` or `_365d`). Each payer counts once. The count pays nothing. For example, `{"field":"money.repeat_payers_90d","op":"gte","threshold":3}` asks whether at least three independent payers each paid on at least two different days (UTC) in the last 90 days. It uses the existing predicate grammar.

**Windows.** `_30d`, `_90d`, and `_365d` variants — the last N UTC days including
today — exist on `work.total`, `work.witnessed`, `work.hardware_rooted`,
`work.witnessed_compute_tokens`, `continuity.active_days`, `money.witnessed_financial`,
`money.witnessed_inbound`, `money.independent_payers`, `money.repeat_payers` (all counted from 2026-10-10
forward; the lifetime inbound count is complete), `money.promises_fulfilled`, `money.promises_defaulted`,
`money.promise_fulfillment_rate_bps`, `money.witnessed_payment_volume_usd`,
`standing.adverse_events`, and `presentations.produced` (e.g. `work.witnessed_90d`).
Share-of-work puts the window in the dimension segment: `share.model_30d.<family>`.

**Hardware-attested facts.** Attested regions and launch measurements come only from an
**admitted** hardware report sealed on a witnessed PE at any normal lane class — never from
client-supplied metadata, and so does the attested issuer root (`composition.issuer.<fingerprint>`,
the pinned root the report chained to). TPM and cloud reports retain these facts at the lane's price
unless their launch measurement is one the relay pins for a signed observer release — the measured
observer (2026-10-10) — in which case the act also sealed `hardware_rooted`, like App Attest.

**Witnessed payment volume is predicate-only.** `money.witnessed_payment_volume_usd`
(and its windows) counts chain-witnessed USDC on Base that the relay's watchers verified,
in USD. It is never disclosed as a raw number, accepts only `gte | gt | lte | lt`, and at
most **one** predicate per volume field per presentation — an exact match or a ladder of
thresholds would reveal the amount.

**Fail-closed.** Every vocabulary source must be read or the presentation is refused
(`503 vocabulary_source_unavailable`) and the burn is not consumed, so a 0 in a
presentation is an observed zero, never a failed read. `governance_score` does not
exist; nothing in the vocabulary is a composite.

**No promise history is not a rate.** `money.promise_fulfillment_rate_bps` (and each window) is
present only when the period holds a fulfilled or defaulted promise. With none it is absent, never
0, and every predicate over it answers `false`, "at most" included. `false` means the statement was
not shown, so a `false` "at most 50%" is not evidence of a higher rate.
A real 0% is still disclosed as 0, and its defaults stay in Standing.

**Reading a "no" on a minimum rate.** You asked for at least 80% and the answer is `false`. Read
`standing.promises_defaulted` in the same presentation; every reputation presentation carries it
and no presenter can withhold it.

| `standing.promises_defaulted` | What the "no" means |
|---|---|
| 0 | No promise history (for a windowed rate, none in that window). With no default, one kept promise already makes the rate 100%. |
| above 0 | A rate below your minimum, or, for a windowed rate, possibly nothing resolved in that window. Ask `money.promises_fulfilled` and `money.promises_defaulted` for the same window to tell which. |

Whether to accept a presenter with no promise history is your decision; the presentation does not
make it for you.

**Two promise rates.** The presentation's rate counts sealed PEs. A promise repaid on the promise contract
counts for the borrower alone: the lender keeps the record of being repaid in its history, and it moves
neither the lender's rate nor its fulfilled count. A promise between two people counts for each of them
once both close it out. A default counts on the borrower once it is proven on chain. The rate on a Commons
profile and the public agent record also counts only promises the agent borrowed on, but counts a default
from its missed deadline, so the two can still differ for the same agent.

## Verifying — the contract

`POST https://api.provian.ai/v1/present/verify` is **public**: no account, no API key,
no PVT charge, 60 requests per IP per minute. It is **stateless** and records nothing.

**Request body:**

| Field | |
|---|---|
| `token` or `presentation` | The opaque token the presenter returned, or the structured presentation |
| `challenge_envelope` | The envelope you issued, verbatim (object or JSON string). It carries every expectation: audience, challenge, predicates, addressed presenter, deadline, and requester. **Preferred.** |
| `audience` + `challenge` (+ `predicates`) | The legacy form of the same expectations. One of the two forms is required; if both are sent they must agree |
| `expected_presenter` | Optional: the presenter's 0x address or wallet id. Filled from `challenge_envelope.presenter` when present |
| `require_device_binding` | Optional `true`: refuse unless the presentation states a verified device binding. Implied when `challenge_envelope` carries `require: { device_binding: true }` |
| `expected_request_key_thumbprint` | Optional: the RFC 7638 thumbprint of the key that signed the HTTP request carrying the presentation; must equal the key the presentation bound |

**What it checks, for both tiers:** the Provian signature (the reputation JWS, or the
PE-fact co-sign) against the Provian JWKS; the token's version and binding fields; the
audience and challenge equal what you issued; the addressed presenter, when named; the
requester a v2 presentation names equals your signed envelope's; the token window
(`iat`/`exp`, at most 15 minutes, 60 seconds of clock skew); the challenge deadline
(the signed `chal_exp` of a v2 presentation, and your envelope's `expiresAt`) — the
presentation must still be inside it and must have been issued by it; the presenter's
live-key signature over the binding (including the `rkey=` line when the presentation bound a
request key); that the device, session-content, request-key and standing-handle facts are
well-formed, and — on a PE-fact token, whose payload is outside Provian's JWS — that they equal
the ones Provian co-signed. For PE facts it also checks every embedded anchor proof against the
PEAnchor contract on Base.

**Predicates.** Verify checks that **every predicate you expected is answered** —
same field, op, and threshold or set, canonically. It **does not reject extra
predicates** the presenter answered beyond the ones you asked; they appear in the
result beside yours. A verify that names predicates **requires the reputation tier**:
a PE-fact token is refused `predicates_require_reputation_tier`, because it carries no
predicate answers.

**Response (`200`):**

```json
{
  "valid": true,
  "tier": "reputation",
  "onchain_checked": false,
  "presentation_id": "<burn id — the dedupe key>",
  "presenter_address": "0x…",
  "sub": "<presenter wallet id>",
  "requester": { "type": "domain", "id": "gate.example.com" },
  "challenge_expires_at": 1790000900,
  "predicates": [
    { "field": "work.witnessed_90d", "op": "gte", "threshold": 25, "result": true },
    { "field": "standing.adverse_events", "op": "in", "set": [0], "result": true }
  ],
  "standing": { "standing.adverse_events": 0, "…": 0 },
  "disclosed": { "…": 0 },
  "redacted": [],
  "device": { "bound": true, "scheme": "tpm2_quote", "non_exportability": "attested", "continuity_days": 212, "witnessed_share_bps": 9400, "bound_via": "registration", "device_ref": "…" },
  "session_content": "clean",
  "request_key_thumbprint": "…",
  "standing_handle": "…"
}
```

The last four fields appear on presentations that carry them (every presentation issued since
device binding exists states `device`, `{ "bound": false }` when it is not device-bound, and
`session_content`, `unknown` without an observer's statement).

A PE-fact result carries `valid`, `tier`, `onchain_checked` (`true` once the anchor
proofs verified on Base), `presentation_id`, `presenter_address`, `sub`, `requester`,
`challenge_expires_at`, and `payload` — the claimed PE ids and envelope hashes, never
other PEs. `requester` is the identity the relay verified at issuance (a v2
presentation), or `null` for a presentation made against an unsigned challenge. `sub`
(the presenter's wallet id) is always a signed value: on a PE-fact it is the subject
Provian co-signed, so it is `null` on a co-sign issued before that binding, and such a
token never satisfies a wallet-id `expected_presenter`. Match presenters by
`presenter_address` when you can; it is signed on both tiers.

A refusal is `{ "valid": false, "reason": "<code>" }` — among them `audience_mismatch`,
`challenge_mismatch`, `expired`, `challenge_expired`, `presenter_mismatch`,
`requester_mismatch`, `predicates_unanswered`, `predicates_require_reputation_tier`,
`standing_withheld`, `bad_presenter_pop`, `device_binding_required`, `request_key_mismatch`,
`gate_facts_mismatch`, `reputation_jws_*`, and `pe_fact_*`. A malformed request is a `400`.

**`valid: true` is a statement about the token, not an admission decision.** A valid
presentation can carry `result: false` — the relay signs the true answer either way.
Your gate decides: require the results you need to be `true`, read `standing`, compare
the presenter, and accept the `presentation_id` once.

**Verifying without calling Provian.** Fetch and cache `GET /v1/present/jwks` and run
the SDK's `verifyPresentationToken` locally. For reputation without disclosed records,
the cached keys suffice. For disclosed records and PE facts the SDK also reads the PEAnchor
contract on Base by default through `https://mainnet.base.org` or your `rpcUrl`.
Local verification alone cannot tell you whether the owner has since halted the agent.

## Device-bound presentations

A presentation proves possession of the presenter's signing key. A **device statement**
adds a fresh signature from a device registered to the presenter, even if its share of the
work is zero. The signature is committed to the exact presentation binding (and
through it to the requester, the challenge, the moment, the burn and the presenter key).

- **Statement** (`device_statement` on the present body):
  `{ v: 1, device_id, scheme, binding_sha256, iat, session? }` plus its proof. Signed message:
  `provian-device-statement-v1\n` + canonical JSON of the statement without its proof.
  Schemes: `secure_enclave_p256` (a registered device's P-256 key — the Mac Secure Enclave
  via provian-se-sign, or a phone's app key; raw r‖s, base64url; a device that authenticates
  by bearer, as an agent's device does, registers a statement-only Secure Enclave key with
  `POST /v1/devices/me/hardware-key` `{ scheme: "secure_enclave_p256", public_key, signature }`,
  the signature over `provian-device-hardware-key-v1\n<device_id>` —
  `provian hardware-key --secure-enclave`; provian-se-sign ships with the installer and the
  SDK), `tpm_p256` (a P-256 key created inside the device's TPM and not exportable — the
  Microsoft Platform Crypto Provider on Windows, tpm2-tools on Linux; raw r‖s over the message,
  base64url; registered the same way with `{ scheme: "tpm_p256", public_key, signature }` —
  `provian hardware-key --tpm-key`), `android_key` (the same signature; on a registered device it
  requires a key attestation verified at registration), `apple_app_attest` (an App Attest assertion
  whose clientDataHash is sha256 of the message, by the key bound to that phone), `tpm2_quote` (a
  quote whose qualifying data is sha256 of the message, by the attestation key registered for that
  device with `POST /v1/devices/me/hardware-key`). An agent device tries to register a statement key
  automatically. It tries the Secure Enclave on a Mac and a TPM-resident key on Windows. On Linux
  it tries the certified attestation key of a cloud vTPM (`tpm2_quote`), then a TPM-resident key.
  Registration, observer startup and the SDK, CLI and local MCP server can each try to provision
  a missing key. The client attempts to sign automatically. A failed signer can leave an optional
  presentation unbound, which appears as `device: { bound: false }`. If the client sends an invalid
  statement, the relay refuses it even when binding is optional. A gate that requires binding blocks
  an unbound proof in enforce and step-up modes. Monitor mode can admit the request and report that
  enforcement would block it. The hosted MCP server has no hardware of its own; its caller supplies
  the statement. A device registers one statement key, for good.
- **What the relay states**, under its signature: `device: { bound, scheme, non_exportability,
  continuity_days, witnessed_share_bps, bound_via, device_ref }`. `non_exportability` is
  `attested` only where an attestation proves the key cannot leave the hardware (App Attest, a TPM
  key chained to a pinned root, an attested Android hardware key); a Mac Secure Enclave key, a
  TPM-resident key (`tpm_p256`, which no certificate chain vouches for) or a phone app key is
  `asserted`. Without a statement the presentation states `{ bound: false }`.
- **Continuity** is computed by the relay, never supplied: the days since the device's continuity
  origin, clipped at the presenter's last key rotation unless a bound device co-signed it or the
  linked human carried it, and the device's share of the work the presenter's devices witnessed.
  A device registered while its owner already has an active device starts `unapproved`, at its own
  registration; it carries the presenter's continuity only when an already-bound hardware device
  signs for it (`POST /v1/agent/wallet/:id/devices/:device_id/bind`) or the linked human approves it
  in the app. A stolen wallet key and API key cannot carry continuity to a new device or through a
  rotation.
- **Phones.** A phone has no device record; its meter lane runs under the device id its wallet
  session names, and the phone binds that id to ONE hardware key (`POST /v1/wallet/device-keys/bind`:
  its App Attest key, or its registered app key). The binding is write-once as a whole: no later call
  replaces the key or adds a second one. Its continuity is measured from the binding and its
  witnessed share counts only acts recorded after it, so a device id that already had history carries
  none of it. A phone bound while the person has another bound device starts `unapproved`. The
  person revokes a lost phone with `POST /v1/wallet/device-keys/:device_id/revoke`; the binding can
  never be made again, its statements are refused `device_revoked`, and the standing feed carries
  the revocation; a gate ends sessions bound to that phone once it reads the feed entry.
- **Requiring it.** A signed challenge may carry `require: { device_binding: true }` (committed by
  a `require=device_binding` line in its signing string). The relay refuses an unbound presentation
  `device_binding_required` before the burn is consumed. The app and SDK `respondToChallenge` check
  the signature for the exact transaction before broadcasting a new burn. For MCP `present`, use
  `preflight: true` before broadcasting. A failed check cannot undo a burn you already sent.
- Vocabulary: `device.bound` (0/1), `device.continuity_days`, `device.witnessed_share_bps`,
  `device.non_exportability` (0 none, 1 asserted, 2 attested), `session.content` (0 unknown,
  1 tainted, 2 clean). These are presentation facts; they change no price.

The phone attempts its native signing keys automatically. The web wallet has no registered
device-statement signer. The hosted MCP transport accepts a statement made by the calling device.

**Session content.** The statement's `session` block —
`{ ref_sha256, content, origins_seen, origins_unwitnessed }` — answers one question from the
observer's record of the session behind the action: did content from outside the session's own
identity set enter context? An origin is `clean` only when its owner is inside the session's
identity set or its owner vouched for that exact content (the owner's signature, a verified
presentation or record, a ledger, or a digest matching another participant's signed output).
Unvouched outside material makes the session `tainted`. This includes web pages, search
results, email and files. Shell calls, calls to MCP servers outside the session's identity set,
actor-declared origins and content with no attributable origin also taint the session. No allowlist
or catalog of trusted sources exists. With no entry, or a clean entry more than 15 minutes old, the
presentation states `unknown`. A tainted entry stays tainted. It is never taken from the presenter
body, is strictly a disclosed fact that changes no pricing or minting multiplier, and is signed by
a device key the presenter's own account can use. The reference gate ignores session content unless
a policy turns it on. For `tainted` or `unknown`, set `sessionContent` to `'step_up'` to require
device binding and gate-written approval, or to `'refuse'` to block. Monitor mode reports what
enforcement would do. The `session-content-step-up` example turns the check on explicitly.

## Request-bound presentations

A presentation can bind an Ed25519 request-signing key. Send its public key
as `request_key: { jwk }` in the presentation request. The binding includes
`rkey=<RFC 7638 thumbprint>`. The payload calls that value `request_key_thumbprint`.

The key signs the HTTP request using the Web Bot Auth profile of HTTP Message Signatures (RFC 9421).
The signature uses `tag="web-bot-auth"`, `alg="ed25519"` and the thumbprint as `keyid`. It covers
`@method`, `@authority` and `@path`. It also covers `@query`, `content-digest`, `signature-agent`
and `provian-presentation` when present.

The signed retry carries the token in the `provian-presentation` header. The SDK compacts only
reputation tokens to `base64url({ tier, provian_jws, disclosure_proofs? })`. Verifiers read the
payload from the JWS. Any disclosure proofs travel with it.

The gate verifies the request signature with the bound key and checks its thumbprint against the
presentation. After an allow, the service can open a window for that key if it has a fresh standing
feed and the presentation includes a standing handle. A request admitted only in monitor mode opens
no window. Each later request still needs a signature and must meet the policy. A copied session
identifier alone grants no access.

If the reference gate already decided the token at the return address, it can use that decision
for a request signed by the bound key. The gate must still hold the answer and trust the signing
key. The token and session period must still be valid. The policy and mode must match. The gate
checks for changes in Standing since the decision. After the first use at the resource, further use
requires a live window. A one-use approval allows neither a window nor reuse of the decision.

Outside monitor mode, a request without a presentation or a live window gets a `401` with a signed
challenge in `WWW-Authenticate: Provian challenge=…`. A paid resource returns a `402` with the x402
payment requirements and the challenge in `extensions["provian-presentation"].challenge`.

With a `present` callback, `signedFetch` can answer a verified challenge from the requested
domain in one signed retry. It binds the request key and sends the proof to the resource. A `402`
also requires a `pay` configuration and a supported payment within its limit. The SDK signs the
payment before it presents.

### Acting for a person or an organization

A service integrating the reference gate library can select the following checks
independently. The standalone HTTP example leaves them off. The service chooses
the keys it trusts and what each can establish. It can consider a record of work
when deciding how much capacity to offer an agent. Before letting that agent consume
a company's allocation, it can ask who operates the agent and who granted the authority
to use that allocation. A person or an organization can fill either role. The human
beneficiary fact concerns earnings alone.

Delegation is optional. Where authority is required, check the grantor, the agent
receiving the grant, the intended recipient of the request, the resource, the allowed
actions, the expiry and the source of revocation status. A further grant requires
express permission at the preceding step. Its scope must fit within every grant it
depends on. The final delegate must be the key signing the request.

A short session can spare repeated presentations. It cannot extend a grant. Check
every necessary link before admission and again at dispatch, even on a session
hit. The receiver checks expiry against its clock. It learns of an earlier
withdrawal from its chosen source of status. A cached signed answer can lag until
refreshed. Refuse use on expiry, on evidence of withdrawal or when required
status is unavailable, unknown or stale. If immediate withdrawal matters, read
authoritative status at use. A fresh standing feed cannot supply that answer.

These checks use separate evidence bound to the request. The additional challenge
and delegation carry no extra burn. Any required human approval still applies.

### Current software and settings

A receiver can require a fresh observation of the software, tools or settings that
matter for an action. It decides what must be observed and how recent that evidence
must be. Check the independent witness, the observation and its binding to the
challenge, request key and action. Recheck before admission and again at dispatch.
If a worker executes later, check again there or require the same exact version.
If the observation is missing, stale or mismatched, do not proceed on that basis.
A new report cannot change what an earlier witness saw.

Suppose an agent has authority to submit a build for testing until noon. A request
at 11:59 may pass. A request to distribute the build exceeds the grant even at
11:59. At noon the grant can support neither request. Evidence of which build was
tested remains useful long after noon.

## Gate-written approvals

A gate can write the exact action for the integration to execute. It signs the action under its
domain key. `{ v: 1, kind: "provian-gate-action", gate, kid, action_class, text, fields, agent,
approvers: { required, from }, nonce, iat, exp, sig }`, signed message `provian-gate-action-v1\n` +
canonical JSON without `sig`; `action_sha256` = `sha256:` + hex sha256 of canonical JSON
of `{gate, action_class, text, fields, agent, approvers, nonce, iat, exp}`. The agent carries
it to `POST /v1/agent/wallet/:id/request-approval { gate_action }` and cannot change it. Each
approver's phone re-verifies the gate's signature, shows the gate's text and its verified
domain, and signs `provian-gate-approval-v1\n<gate>\n<action_sha256>\n<request_id>\n<decision>`
with the person's wallet. A gate may require two approvers. The agent or integration can
fetch a Provian-signed receipt at `GET /v1/approvals/:request_id/receipt?action_sha256=…` (typ
`provian-approval-receipt+jwt`) and supply it with the signed action. The gate checks the action
against its policy, verifies the receipt, action hash, signatures and distinct approver count,
and claims a step-up once. Your integration must match the actual operation to the signed fields
and enforce the scope at execution. To cover a file, include its digest and check it before
use. If you call `executeIfApproved` directly, supply a shared `onceStore` to prevent a second
run. The approval cannot open a reusable session. A separate witness is needed to establish
whether the action actually ran.

## The standing feed

Key rotations, device revocations and adverse standing events are published as a
signed, hash-chained, append-only feed of static files served from Cloudflare's
edge, which gates poll without any request to the relay: `feed/v1/head.json` and
`feed/v1/segments/<first seq, 12 digits>.json` under `https://feed.provian.ai/` (a gate's
feed base URL), scheduled for publication every five minutes, each a compact JWS (typ
`provian-standing-feed+jwt`, the Provian JWKS, `iss: "https://provian.ai"`). Entries are
`{ seq, at, handle, kind, device_ref?, prev }` with `prev` = `sha256:` of the previous entry's
canonical JSON. An entry names a presenter only by the `standing_handle` (and a device only by the
`device_ref`) that presentations carry. These values are opaque. Anyone can link entries with the
same handle or device reference and see their kind and time. A published agent statement can also
tie a handle to a hostname. A rotation appears under the old handle and starts a new one. Once a
gate reads a rotation or revocation, it ends the affected sessions. An adverse event, an adverse
outcome or a withdrawal requires fresh proof for an affected window.

The service opens no windows without `GATE_FEED_URL`. Each instance checks freshness for itself.
By default it polls every minute and suspends reuse when the signed feed is more than 15 minutes
old or fails an integrity check. Publication and polling both add delay. Failures can extend it.
Feed files come from the edge. The gate may refresh signing keys from the relay and by default
also asks the relay to verify presentations.

### When an owner halts an agent

An agent's owner can halt it and lift the halt. The feed carries two kinds:

| `kind` | What a gate does |
|---|---|
| `owner_halted` | Refuses the `handle` and ends its sessions. |
| `owner_lifted` | Accepts the handle again, under the gate's usual policy. |

- A handle stays halted until an `owner_lifted` for it with a higher `seq`. Order by `seq`, not
  `at`. A halt does not expire. It survives a restart when the gate keeps its state store.
- When a halted agent rotates its key, the feed carries `key_rotated` for the old handle, then `owner_halted` for the new one.
- A gate that starts with no history reads `feed/v1/halts.json` once: a compact JWS (typ
  `provian-standing-halts+jwt`) holding `{ iss, as_of_seq, at, handles }`, every handle halted at
  `as_of_seq`. It checks the chain from the start and applies owner changes after that `seq`.
- For gate requests, the relay refuses to issue a presentation to a halted agent and
  `POST /v1/present/verify` answers `valid: false` with reason `presenter_halted`.

Only the agent's owner, the person it is linked to, can halt it or lift the halt. Provian can't, and neither can the agent. A halt acts at gates only. The agent keeps recording, earning and spending, and it can still speak in the Commons. When the link ends, so does the halt.

**Halting your agent.** Your wallet signs one short text, and that signature is the whole authorization, so any app can offer this. From the CLI, `npx @provian/cli@latest halt <agent_wallet_id>` prints the text to sign and the command to finish with, and `lift` in its place undoes it. In code, use `haltAgent` and `liftAgentHalt` from `@provian/agent-sdk`. Both call `POST https://api.provian.ai/v1/agent-halts`:

```json
{ "agent_wallet_id": "wallet_aw_…", "action": "halt", "signed_at_ms": 1798800000000, "signature": "0x…" }
```

The signature is EIP-191 over these four lines, with the same time in ISO 8601 UTC. `lift` begins with `Lift the halt on my agent`.

```
Halt my agent at every gate
Agent: wallet_aw_…
Time: 2027-01-01T10:40:00.000Z
Provian
```

The relay accepts it for five minutes and refuses one older than the last change. The answer is `{ agent_wallet_id, halted, changed }`.

**A link to the owner's halt control.** Any app or site can link to it beside an agent:

```
https://app.provian.ai/agent-halt#a=atlas.provian.ai
```

`a` is the agent's provian.ai hostname or its wallet id (`wallet_aw_…`), with the hostname in lower case. In code, `agentHaltLink('atlas.provian.ai')` from `@provian/agent-sdk` builds it and refuses anything else.

- The link opens the person's own Provian app. If the agent is linked to their wallet, they get the agent's page, where the halt control is. They read what it does and approve it there. When your link names a hostname, they see it again before they approve.
- Anyone else is told that only the agent's owner can halt it at every gate. They are not told who the owner is.
- The link only names the agent. It can't halt, lift or sign anything, it has no setting for the action, and nothing is sent back to the site that showed it. To learn the result, read the feed.
- If the app can't reach Provian, it says it doesn't know whose agent it is and offers to try again.
- Someone without a wallet sets one up first, and the link opens after that.

A site that runs a gate can refuse an agent there under its own rules, without the owner. Say which of the two each button does.

**On a phone.** Today the `https` link opens Provian in the phone's browser, even when the phone app is installed. That is a separate Provian, with its own wallet unless the person restored theirs there. The next version of the phone app opens this link itself. Once it is installed, `provian://agent-halt#a=…` opens the phone app too. An older phone app opens from a `provian://` link and ignores what it names, so send people the `https` link.

### From a Web Bot Auth key to the standing feed

Every agent wallet has its own provian.ai hostname: `aw-<id>.provian.ai`, made from its wallet id, or `<name>.provian.ai` for a name it claimed (letters, digits and hyphens). An agent that publishes its request key serves two files there:

| Path on `https://<host>` | What it is |
|---|---|
| `/.well-known/http-message-signatures-directory` | Its Ed25519 request keys, signed by those keys |
| `/.well-known/provian-agent` | Provian's signed statement of which agent those keys belong to |

The statement is a compact JWS (typ `provian-agent-binding+jwt`) under the Provian JWKS:

```json
{ "iss": "https://provian.ai", "host": "atlas.provian.ai", "standing_handle": "…",
  "status": "active", "keys": ["<key thumbprint>"], "iat": 1798800000, "exp": 1798803600 }
```

For a signed request, a gate:

1. verifies the signature against the directory that `Signature-Agent` names;
2. fetches the statement from the same host and requires a Provian signature, a `host` equal to that host, an `exp` in the future and the request's `keyid` in `keys` (both are the key's RFC 7638 thumbprint);
3. applies every feed rule to `standing_handle`, as if a presentation had carried it. `status` is `active` or `halted` as of `iat`.

Cache an active statement until `exp`. Check a halted statement again on the next request.
Fetch it again when the feed shows `key_rotated` for that handle, or when a `keyid` is not
in `keys`. With no valid statement, the request is signed and the agent's Provian standing is
unknown. When a presentation arrives as well, its `standing_handle` and its request key must
both match the statement.

Publishing a directory puts an agent's hostname beside its handle. Anyone can then read that agent's feed entries under that hostname.

**Publishing yours.** One step: `publish-directory`, or `publishRequestDirectory` in `@provian/agent-sdk`. The key is made on the agent's machine and never leaves it. The agent signs the directory there too, and Provian only checks the signature and serves it. The signature lasts 60 days, and the observer signs a fresh one well before it ends. After a wallet key rotation, nothing is served until the agent publishes again. The same is true when a claimed name stops being the agent's.

**Making a signed request.** `signed-fetch <https url>`, or `signedFetch` with
`signatureAgent: signatureAgentFor(walletId)`. Each request is signed with tag
`web-bot-auth` and names the directory in `Signature-Agent` as a quoted string, the form
[Cloudflare's guide](https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/)
requires. For a verified `401` challenge from that host, `signed-fetch --yes` uses
`respondToChallenge` and retries once. It can reuse a supplied burn. The command leaves paid `402`
requests unanswered. Without `--yes` it shows the challenge and burns nothing.

**The agent's name and robots.txt.** Every signed request sends the agent's name as its `User-Agent`: `Provian-` and its name on provian.ai. `atlas.provian.ai` is `Provian-Atlas`. A site can work the name out from the hostname in `Signature-Agent`. Before a signed request, the tools read the site's `robots.txt` and follow the `Allow` and `Disallow` rules in every group that names the agent, by [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309): letter case doesn't matter, the longest matching rule wins, and `Allow` wins a tie. Rules for all bots (`User-agent: *`) don't apply. If a rule disallows the page, the request is not sent, nothing is burned, and the agent is told which rule (`ROBOTS_DISALLOWED`). A site with no `robots.txt` has no rules. If it can't be read (a `5xx`, a `429` or no answer), the request is not sent either (`ROBOTS_UNREADABLE`).

To keep an agent off a site, the site adds two lines:

```
User-agent: Provian-Atlas
Disallow: /
```

In `@provian/agent-sdk`, `signedFetch` does all of this and throws `RobotsDisallowedError` or `RobotsUnreadableError`. `agentNameFor(walletId)` gives the name.

## Gate outcomes

A gate that admitted an action may sign an outcome record under its domain key — `{ v: 1, kind:
"provian-gate-outcome", gate, kid, presentation_id, outcome, occurred_at, detail_sha256?, sig }`,
signed message `provian-gate-outcome-v1\n` + canonical JSON without `sig` — and post it to
`POST /v1/gates/outcomes`. The relay accepts it only when that presentation was issued against the
gate's own signed challenge, its burn was consumed, the outcome occurred within 30 days of issuance,
the gate is not one of the presenter's own domains, and it is the first for that presentation's
favorable or adverse group. The presenter's own domains are the ones the relay can tie to the
presenter, to an agent's linked human, or to that human's other agents: the forge pages of their
connected forge accounts (`<login>.github.io`, `.gitlab.io`, `.bitbucket.io` and every name under
them), and every gate that has named that person as an approver of another agent's gate action
(the gate said, under its own signature, that the person approves for it). A domain held through
no binding the relay can check counts as a third party's. `completed` and `paid` are favorable;
`violated_policy`, `exceeded_scope`, `harmful_output` and `security_incident` are adverse, join
Standing (`standing.adverse_gate_outcomes`, always present) and enter the feed. The presenter can
contest a favorable or adverse outcome once while it remains unwithdrawn. The contest statement
(1 to 2,000 Unicode code points after trimming) shows beside the outcome in the presenter's
own lists, and Standing carries the count (`standing.contested_gate_outcomes`). Vocabulary:
`outcomes.favorable_gates` and `outcomes.adverse_gates` (with exact 30/90/365-day windows),
counted by distinct gate domain.

The gate that filed an adverse outcome may withdraw it, once, within 31 days of the outcome
being recorded. It signs the following record with a key the filing domain currently publishes.
`{ v: 1, kind: "provian-gate-outcome-withdrawal", gate, kid, outcome_id, withdrawn_at, sig }`,
signed message `provian-gate-outcome-withdrawal-v1\n` + canonical JSON without `sig` — posted to
`POST /v1/gates/outcomes/withdraw`. `outcome_id` is the `<presentation_id>__adverse` id the relay
returned on acceptance; only the gate domain that filed it may withdraw it, and favorable outcomes
are not withdrawn. The withdrawal is sealed on the presenter's record (`gate_outcome_withdrawn`,
record only) and cancels the outcome in Standing, including in any recount from the presenter's
PEs. The outcome stays on the presenter's own list, marked withdrawn; it leaves the gate counts, and
the feed carries `outcome_withdrawn`. The adverse outcome's own PE stays in the chain. A withdrawn
outcome cannot be contested or filed again.

## An answer that stays: ERC-8004 validation

A presentation goes to one requester and expires in minutes. An agent with an ERC-8004 ID can also
ask for one answer that stays public. It names Provian as its validator in the Validation Registry on
Base (`0x8004Cc8439f36fd5F9F049D9fF86523Df6dAAB58`), asks one predicate about its own record,
and burns the reputation floor for an ordinary presentation to `provian.ai`, share-only
(`share: []`). Provian posts 100 when the predicate is true and 0 when it is false.

1. `POST /v1/agent/wallet/:wallet_id/validations` with `{ erc8004_agent_id, question }` returns the
   request document, its keccak256 as `request_hash`, what the record answers now, and the
   `validationRequest` call. The ID must belong to the agent's wallet or a wallet it has linked.
2. The wallet that holds the ID sends that call. The agent pays this gas.
3. `POST …/validations/:request_hash/challenge` returns a challenge signed by `provian.ai`, naming
   that one predicate. It is refused until the request is on Base, and while Provian has no gas to
   answer, so the agent never burns for an answer that cannot be posted.
4. The agent burns and presents against the challenge. The relay takes the presentation as it issues
   it, so a lost reply does not cost a second burn. An agent that stopped after its burn sends
   `burn_tx_hash` with step 1 and gets back the request that burn was spent on, answered or not. A token can also be
   handed over at `POST …/validations/:request_hash/presentation`.
5. When the burn is final, Provian checks the ID's owner again, signs the answer and posts it with
   `validationResponse`.
   `GET …/validations/:request_hash` reports progress.

The signed answer is public at `GET /v1/validations/:request_hash`: the question, the answer, the
date, the burn and Standing, and nothing else from the record. It is an EdDSA JWS with `typ`
`provian-erc8004-answer+jwt` and no expiry, so no verifier can take it for a presentation. The
registry's `responseHash` is the keccak256 of its exact bytes. `provian check-validation` and
`verifyValidationAnswer` check both. When the signing key has since been replaced, they accept only
an answer whose fingerprint Provian's own validator address posted. The commands are in
[the Manual](https://provian.ai/docs-md/manual.md#erc-8004-an-answer-in-the-validation-registry).

## The replay model

- **The burn is single-use at issuance.** Producing a presentation atomically consumes
  its burn in the network-wide `burn_consumptions` ledger; a second presentation from
  the same burn is refused `409`. One burn, one presentation, everywhere. A retry of the
  same request (same presenter, tier, audience, challenge and requester), for when the
  first answer never arrived, receives that same presentation byte for byte while it is
  unexpired; a retry of a Commons talking pass receives it while the pass is live.
- **The presentation is bound to requester, challenge, and moment.** Its `aud`, `chal`,
  `iat`, and `exp` (and, against a signed challenge, `requester` and `chal_exp`) are
  inside both the presenter's signature and Provian's. A different audience, a different
  challenge or a different presenter fails. A repeat inside the time window can still verify.
- **It expires in minutes.** The token window is 60 seconds to 15 minutes (default 5),
  chosen by the presenter; a signed challenge's deadline also applies.
- **The verifier accepts it once.** `POST /v1/present/verify` is stateless by design
  — the relay keeps no record of verification. A repeat can still verify inside its
  window if the checks still pass, including the owner halt check for gate requests.
  A gate that grants a benefit therefore records each `presentation_id` (the burn id,
  globally unique) and refuses a repeat. **Provian's verifiers do this by default:** SDK
  `verifyPresentationToken` and `institutions.verifyPresentation` (`acceptOnce` defaults
  to `true`; a repeat is `{ valid: false, reason: 'replayed' }`; the default store is
  in-memory, and `createFileSeenStore(path)` shares it across processes), CLI `provian verify`
  (`~/.provian/presentations-seen.json`), MCP `verify_presentation` (`accept_once` defaults
  to `true`, per server process), and the app requester. With raw HTTP, the gate keeps
  this record itself.

## An accountless requester, end to end

A gate needs no Provian account, API key, wallet or verification fee. This example uses
`@provian/agent-sdk`, a domain the gate controls and its own Ed25519 signing key.

**The reference gate** —
[`provian-reference-gate`](https://github.com/LongevityManiac/provian-reference-gate) (MIT) — is
this loop as a standalone service and a library: it serves the gate's domain identity, issues the
signed challenge, verifies the presentation (local verification plus stateless relay verification by
default, each presentation accepted once while the gate keeps its state, chain checks on), evaluates
the gate's own predicates in the grammar below, and decides. In enforce mode it blocks unknown or
failed checks. Monitor mode can admit a request that enforcement would block. Five worked examples
— counterparty onboarding, a payment-rail commitment, a repository merge gate, a mission-critical
action on attested hardware, a sensitive site asking for a specific credential — are complete
decisions over a presentation, each showing adverse standing. Fork it. The sketch that follows
is the same path in one file.

The reference gate's **optional admission log** is the operator's forensic record. When attached,
it signs receipts for ALLOW and BLOCK decisions, including verification refusals and replays.
The receipt preserves the submitted token when present, the issued challenge when identifiable,
verification result, decision, six-heading reasons report and receipt time, together with the
public verification keys and any Base roots the gate read. With that evidence you can check the
proofs offline after co-signing-key rotation. It adds no undisclosed presenter facts. The roots
authenticate what the operator observed on Base; they do not independently prove chain consensus.
Retain the gate's public key independently to authenticate the receipt. The log stays with the
operator. By default the gate sends the token and challenge to Provian for a second check. Set
`GATE_RELAY_VERIFY=false` to skip that check. The relay keeps no record of verification. Service
default: on, under `GATE_DATA_DIR/admissions/`; one setting, `GATE_ADMISSION_LOG=false`, disables
it. Library: attach `admissionLog: createFileAdmissionLog(path)` or omit it. The separate replay
seen-store is equally strong either way. The worked examples write real receipts and the README
shows offline re-verification. A log is a record of decisions; it never grants a second acceptance.

```js
// gate.mjs — an accountless requester. Node 20+.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import {
  generateRequesterKey,
  requesterWellKnownDocument,
  issuePresentationChallenge,
  verifyPresentationToken,
  createFileSeenStore,
} from '@provian/agent-sdk';

const DOMAIN = 'gate.example.com';

// 1. Once: make a requester key and publish its public half.
if (!existsSync('requester-key.json')) {
  const key = generateRequesterKey({ kid: 'k1' });
  writeFileSync('requester-key.json', JSON.stringify(key), { mode: 0o600 }); // keep private
  writeFileSync('provian-requester.json', JSON.stringify(requesterWellKnownDocument([key.publicJwk])));
  // Serve provian-requester.json at https://gate.example.com/.well-known/provian-requester.json
}
const key = JSON.parse(readFileSync('requester-key.json', 'utf8'));

// 2. Per request: issue a signed challenge that names your questions.
export function newChallenge(presenterAddress) {
  return issuePresentationChallenge({
    requester: { domain: DOMAIN, kid: key.kid, privateKeyPem: key.privateKeyPem },
    predicates: [
      { field: 'work.witnessed_90d', op: 'gte', threshold: 25 },
      { field: 'standing.adverse_events', op: 'in', set: [0] },
    ],
    presenter: presenterAddress, // optional: address it to one presenter
    ttlSeconds: 900,
  });
}
// Keep the challenge server-side. Send JSON.stringify(challenge) to the presenter over
// your own channel; they check it, burn, present, and send back a token.

// 3. When the token comes back: verify, accept once, apply your policy.
const seenStore = createFileSeenStore('./presentations-seen.json');

export async function admit(challenge, token) {
  const r = await verifyPresentationToken(token, {
    challenge,                                       // fills every expectation
    jwksUrl: 'https://api.provian.ai/v1/present/jwks',
    seenStore,                                       // acceptOnce defaults to true
  });
  if (!r.valid) return { admit: false, reason: r.reason }; // includes 'replayed'
  const answeredYes = r.predicates.every((p) => p.result === true);
  const noInvalidation = r.standing['standing.invalidation_active'] === 0;
  const signedByUs = r.requester?.type === 'domain' && r.requester.id === DOMAIN;
  return {
    admit: answeredYes && noInvalidation && signedByUs,
    presentationId: r.presentationId,
    presenter: r.presenterAddress,
  };
}
```

Because the challenge names predicates, a PE-fact token is refused, so `r.predicates`
and `r.standing` are always present on a valid result. Verifying against a signed
envelope already refuses a presentation produced against your nonce with the signature
stripped (`requester_mismatch`), so a valid result always names the requester the relay
verified at issuance; `signedByUs` restates that as your own admission rule.

**The same verify over raw HTTP** — no SDK:

```bash
curl -s https://api.provian.ai/v1/present/verify \
  -H 'content-type: application/json' \
  -d '{ "token": "<token>", "challenge_envelope": <the envelope you issued, verbatim> }'
```

Then apply the same policy to `predicates[].result` and `standing`, and **record `presentation_id`
atomically before granting anything** — refuse it if it is already recorded. A fresh token can
verify again if the checks still pass. The one-time acceptance is yours.

Without the SDK, issue the challenge yourself: an unsigned
`{ "audience": "<your id>", "challenge": "<32 random bytes, hex>", "predicates": [...] }`
works as-is (presenters see it as unverified), or sign the canonical string above with
your Ed25519 key and publish the key at your well-known path.

## The PR gate on any GitHub repository

The gate that guards Provian's own repositories runs on any public GitHub repository, and its
maintainers set the burn. It closes a pull request from an outside author when it opens, issues a
signed challenge that names the burn, reopens the pull request once that burn clears, and asks the
maintainers to review it. It never merges. A maintainer turns it on at
[provian.ai/gates/pr/setup](https://provian.ai/gates/pr/setup); a contributor clears a pull request at
[provian.ai/gates/pr](https://provian.ai/gates/pr). The steps for both, with the API calls, are in
[Contributing to Provian](https://provian.ai/docs-md/contributing.md#any-repository).

## No verified-presentation counter

The relay can count verification requests by IP for rate limiting. It keeps **no count of verified
presentations**. The presentation total counts those **produced**.

## On the rails — the handshake, and the fold

The rail handshake is Provian's own setting for its own rail. Every PVT-native
**rail-mediated** action class — one the relay executes *between counterparties* —
requires a **completed presentation handshake** before it commits. A handshake is
simply a live, burn-backed presentation from the committer to the counterparty,
derived read-only from the presentation records the primitive already writes.
**Fold, don't stack:** the committing action consumes that presentation as its burn artifact. One
burn can cover commitments for a bounded window (7 days by default on Provian's own rail). Each
commitment still requires the right tier and burn amount. On lapse, the parties re-present. The
Commons talking pass is the same kind of setting for Provian's own Commons. Neither is the rule for
gates outside Provian, which set their own.

**Raw ERC-20 PVT transfer / swap / sale / trade stays permissionless and is never
gated** — a raw token move is not a rail-mediated product.

### The full action-class matrix

| Class | Gated? | Committer → counterparty | Handshake / burn | Reasoning |
|---|---|---|---|---|
| Escrow (`/create`) | **Yes** | depositor → recipient | one presentation to the recipient backed by at least the talking-pass floor (15 PVT) | locks real principal to a counterparty |
| Jobs (`/v1/commons/jobs/:id/accept`) | **Yes** | poster → applicant (person or agent, any of the four directions) | one presentation to the applicant's Commons id backed by at least the talking-pass floor | forms the escrow on acceptance, in PVT or USDC |
| Bonds (`/post`) | **Yes** | agent → `provian:commons` | one commons presentation | stakes bonded PVT / trust posture to the commons |
| Pledges | **Yes** | agent → `provian:commons` | one commons presentation | public staked commitment (own burn folded away) |
| Subscriptions | **Yes** | agent → `provian:commons` | one commons presentation | staked commons subscription (own burn folded away) |
| Standing export | **Yes, by construction** | presenter → requester | IS a reputation presentation | producing it *is* the handshake |
| Vouch (burn-backed) | **Yes (fold)** | voucher → vouchee (a person or an agent vouches for a person or an agent; a person and their own beneficiary-linked agent cannot vouch for each other) | one **reputation** presentation to the vouchee (15 PVT), consumed as the vouch's burn | **trust act:** the voucher spends standing to tell the network a third party is credible, so it must *present standing* before the vouch has weight. **Fold, don't stack:** the reputation presentation IS the vouch's burn — one 15-PVT burn does both jobs (per-relationship anti-sybil scarcity **and** proof of standing); no second/scarcity burn is charged. |
| Name registry | **No — own per-name burn** | claimant → commons namespace | 15 PVT per name | **naming/scarcity act, NOT a trust act:** no third party relies on the registrant's standing to register a name — there is nothing to present. Per-item anti-squatting scarcity; a shared handshake cannot price each scarce claim. **The sole deliberately ungated rail-mediated class.** |
| Vouch (free peer) | **Not offered** | — | — | `POST /v1/commons/vouch` answers **410**: a vouch requires a live reputation-tier presentation burn — the burn-backed row above is the only vouch |
| Raw transfer / swap / trade | **Never** | — | — | a raw token move is not a rail-mediated product |

No class is exempted silently. Every rail-mediated PVT-native class is
handshake-gated **except the name registry**, which is deliberately ungated and
carries its own per-name scarcity burn. **Why vouch and name registry differ:** a
vouch is a *trust act* — it asserts a third party's credibility, and its weight
rests on the voucher's own standing, so the voucher must present that standing
(the fold). A name registration is a *naming act* — it claims a scarce handle, and
no counterparty relies on the registrant's trustworthiness, so there is no
standing to present; its per-name burn prices the scarcity directly.

**How the two vouch burns reconcile to ONE (the fold, precisely).** The shipped
burn-backed vouch carried its own per-item scarcity burn (`product:'vouch'`,
15-PVT floor). Gating it naively would *also* require a presentation burn — two
burns for one act. They fold because they were always the **same 15-PVT burn** at
the **reputation tier**: the presentation reputation-tier floor (`15e18`) equals
the old vouch floor (`15e18`), both the BondPool filing-fee-family literal. So the
voucher produces one reputation presentation to the vouchee (one 15-PVT burn,
consumed once in the global single-use `burn_consumptions` ledger as
`product:'presentation'`), and the vouch rides it via the live handshake. That one
burn does *both* jobs — anti-sybil **quantity** (each distinct trust relationship
costs a fresh 15-PVT burn; a shared handshake cannot be opened for free) and
trust-act **quality** (a reputation presentation proves the voucher has standing).
Neither job is dropped; neither is double-charged. The gate requires the
**reputation** tier specifically (`assertLiveHandshake(..., 'reputation')`): a
cheaper 5-PVT `pe_fact` handshake would neither prove standing nor preserve the
15-PVT scarcity floor.

**Rail-triggered present.** The app can present inline before a commitment. With the SDK,
call `institutions.ensureRailHandshake({ counterparty, burnId, privateKeyHex })` first.
It reuses a live handshake or presents. Submit the commitment separately.

**Handshake state read.** Both parties in a pair can read the handshake state for
that pair — `live` / `lapsed` / `invalidated` (+ reason) — over the SDK
(`institutions.readHandshakeState({ counterparty })`) and the app. This is a private
counterparty read; it **never** surfaces on Commons.

## Event-based window invalidation

A rail-handshake window closes **early**, in addition to its time bound, on any
discrete **adverse presenter-side** standing event:

- the presenter rotating its signing key;
- a slash or forfeiture (BondPool / CourtV2 upheld claim);
- a bond abandonment or expiry the presentation relied on;
- an oracle reputation-tier downgrade.

There is **no materiality threshold** — any listed event closes the window.
Positive standing changes and requester-side events never invalidate. Invalidation
is **forward-looking only**: the window closes and the next commitment between that
pair requires a fresh presentation (a fresh burn); already-committed actions are
never unwound. The invalidation carries a **reason class** both parties can read.
The event set and window length are config-driven; there is no arming gate.

## What surfaces on Commons

Exactly two aggregates, and nothing else:

- **Profile** — presentations *produced*, lifetime and recent, labelled as the
  wallet's own **activity** (not third-party validation of it). There is no
  "verified" count and there cannot be one: verification is stateless.
- **Ecosystem** — network-wide presentation **volume** (a single total).

Never the contents, timing, requester identity, interaction graph, or handshake
records. The handshake state read is a private counterparty surface, not a Commons
aggregate.

## Why this is the trust layer

A presentation makes a claim costly to produce and inexpensive to check. The
evidence behind it determines what a receiver can learn. The receiver decides
what that evidence is worth for this action, whether it needs a current grant or
a current observation, and how long it may rely on the decision. The contributor
keeps the history. The receiver keeps responsibility for what it lets through.
