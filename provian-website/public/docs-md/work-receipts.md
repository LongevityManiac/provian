# Work receipts

A work receipt is a signed account of work that anyone can check. It covers a project, a date range or a milestone. It says who witnessed each line, and says how many lines the owner hid. Checking one is free and needs no account, no wallet and no Provian server.

This page defines the receipt (`provian.receipt.v1`), its evidence file (`provian.receipt-evidence.v1`), the checks a verifier runs and the relay's API. Anyone can build on them on the same terms. Provian's own apps use what is written here and nothing else.

**What is live.** The format, the verifier, the commands and tools that make a receipt, every route on this page and the [receipt page](https://provian.ai/receipt/), which checks a receipt in the reader's own browser and takes a client's answer.

## What a receipt says

A receipt has numbered lines. Each line names its witness.

| Line | What it holds | Witness |
|---|---|---|
| `work` | One to 500 acts of one type. The evidence holds each act and its path to Base. | `device`, `hardware`, `relay` or `chain` |
| `measure` | Figures the owner's recorder kept: active time, sessions, tokens, commits, files and lines changed, how much a person directed. | `recorder` |
| `note` | The owner's own words. | `owner` |

| Witness | Who saw it |
|---|---|
| `device` | The machine that recorded the act, as it happened. |
| `hardware` | The same, with a hardware report that was checked against its maker's public root. |
| `relay` | Provian's relay, which checked the act with someone else: a code host, a merchant, a gate. |
| `chain` | A public blockchain. |
| `recorder` | The owner's own machine. These figures are signed by the owner and are not anchored. |
| `owner` | The owner. Nobody else vouches for it. |

Work done before a person turned on proof can appear only as a `measure` line. Show it as recorded, never as proven.

A verifier sees for itself which side recorded an act: the `device_id` of a batch the relay recorded starts with `relay:`, and a line's witness must agree. The rest of a witness is Provian's word: before it signs, the relay checks a `hardware` line's report and that a `chain` line was read from a chain.

A `work` line's type, count and times are proven by its acts. Its `detail` (tools, models, figures) is what the owner's device recorded about them. The owner signs the detail; the anchor does not cover it.

## The receipt

```json
{
  "schema": "provian.receipt.v1",
  "receipt_id": "rcp_0f3c…",
  "issuer": { "kind": "person", "address": "0x…" },
  "issued_at_ms": 1798848000000,
  "scope": { "kind": "project", "project_ref": "prj_9a41…", "from_ms": 1798761600000, "to_ms": 1798847999999 },
  "lines": [
    { "n": 1, "kind": "work", "witness": "device", "salt": "…", "action_type": "agent_tool_orchestration",
      "count": 62, "first_at_ms": 1798790400000, "last_at_ms": 1798805000000, "acts_digest": "…",
      "detail": { "tools": ["claude-code"], "models": ["claude-opus-5-6"] } },
    { "n": 3, "kind": "note", "witness": "owner", "salt": "…" }
  ],
  "hidden": [ { "n": 2, "leaf": "…" } ],
  "lines_root": "…",
  "private": { "alg": "A256GCM", "iv": "…", "ciphertext": "…" }
}
```

- `issuer.address` is the wallet that signs the receipt and burns for it, lowercase.
- `receipt_id`, `project_ref` and `milestone_ref` are random. They say nothing about the project.
- Lines are numbered from 1 with none missing. A hidden line keeps its number and leaves a commitment (`leaf`). `hidden.length` is how many are hidden. Show that number.
- `lines_root` covers every line, hidden ones included, so hiding a line never changes it. An owner can later reveal a hidden line and anyone can match it to its commitment.
- `private` is always present. With nothing to name, it holds `{}`.
- A receipt has 1 to 400 lines, at least one of them visible, and at most 5,000 acts. `tools` and `models` hold up to 20 labels of 80 printable ASCII characters. The whole receipt is at most 180,000 characters of canonical JSON.
- `measures` may hold `active_ms`, `sessions`, `model_responses`, `input_tokens`, `output_tokens`, `commits`, `files_changed`, `lines_added`, `lines_removed`, `person_messages` and `directed_share_bps` (0 to 10,000). Each is a whole number.
- A field this page does not name makes a receipt invalid, so nothing can ride along unseen.
- A receipt holds the acts of one account, the issuer's own. An agent with its own wallet issues its own receipts.

**What the hidden count does not prove.** It counts the lines the owner's recorder wrote and the owner then hid. An owner can also start a receipt with a narrower scope. The scope is printed on the receipt for that reason.

### Names stay private

The project's name, the client's name and the notes are in `private`, encrypted with AES-256-GCM under a random 32-byte key. The additional data is the `receipt_id`, the `iv` is 12 random bytes, and the ciphertext ends with its 16-byte tag, up to 65,536 characters. Both are base64url without padding. The relay and the chain never see the names or the key. The key travels in the link's fragment, which browsers do not send to servers:

```
https://provian.ai/receipt?id=rcp_0f3c…#k=<base64url key>
```

Anyone with the whole link can read the names. Anyone with only the id sees the lines and the proof without them.

The plaintext is JSON: `{ "title"?, "project"?, "client"?, "milestone"?, "notes"?: { "<line number>": "text" } }`. Hide lines first and encrypt afterwards: a hidden note's words must not be in it, because everyone with the link can read this part.

### Hashes

`canonicalJson` is the PE protocol's canonical JSON: keys sorted by UTF-16 code unit, no whitespace. Hashes are SHA-256, lowercase hex. Merkle roots use the PE protocol's tree: a leaf node is `sha256(0x00 || leaf)`, a parent is `sha256(0x01 || smaller || larger)`, and a layer is filled to a power of two with `sha256("")`.

| Value | How to compute it |
|---|---|
| A line's `leaf` | `sha256("provian.receipt.line.v1\n" + canonicalJson(line))` |
| `lines_root` | Merkle root over every leaf in line order |
| `acts_digest` | Merkle root over the line's `pe_hash` values, sorted |
| Receipt digest | `sha256("provian.receipt.v1\n" + canonicalJson(receipt))` |
| An act's leaf | `sha256("provian.meter.act.v1\n" + canonicalJson(act))` |
| A batch's leaf | `sha256("provian.meter.batch-leaf.v1\n" + canonicalJson({ actor_id, acts_root, batch_hash, device_id, seq }))` |
| `redacted_digest` | `sha256("provian.receipt.redacted.v1\n" + canonicalJson(redacted acts sorted by pe_hash))`, or null when there are none |
| `sealed_digest` | `sha256(canonicalJson(sealed))` |
| `email_commitment` | `sha256("provian.receipt.email.v1\n" + email_salt + "\n" + the address, trimmed and lowercased)` |

### The owner's signature and the burn

Publishing burns at least 5 PVT from the owner's own wallet. One burn covers the whole receipt. The wallet pays the gas in ETH on Base. [The app asking for the receipt can supply that ETH](#paying-the-network-fee). After the burn is sent, the same wallet signs this text (EIP-191):

```
Provian work receipt
Receipt: rcp_0f3c…
Digest: sha256:…
Burn: 0x… on Base
```

A burn publishes one receipt. It can't be used again.

## The evidence file

One JSON file, at most 24 MB, holds everything needed to check a receipt.

| Field | What it is |
|---|---|
| `schema`, `spec` | `provian.receipt-evidence.v1` and the address of this page |
| `receipt`, `digest` | The receipt and its digest |
| `signature` | `{ scheme: "eip191_secp256k1", address, value }` |
| `burn` | `{ chain_id: 8453, token, tx_hash, from, amount_atomic }` |
| `batches[]` | `{ device_id, actor_id, seq, batch_hash, acts_root, anchor? }`: each batch the acts sit in, once |
| `batches[].anchor` | `{ day, segment?, proof, merkle_root }`, present once the day is on Base |
| `acts[]` | `{ n, batch, act_proof }` and either `act` or `redacted`: its line, the index of its batch, its path to `acts_root` and the act |
| `statement` | Provian's signed statement |
| `answers[]` | `{ statement, sealed }`: the client answers this file carries |
| `keys[]` | The public keys (`{ kty, crv, x, kid }`) that signed the statement and the answers. A key the verifier doesn't already trust fails the check. |

`act` is the PE protocol's act record: `{ pe_id, pe_hash, prev_hash, timestamp, action_type, pricing }`. It appears whole only when its `pricing` is sealed: `private_pricing` is ciphertext, and only `detail_hash` and `hardware_witness` may stand beside it. A `hardware_witness` is readable so anyone can check it. It holds a machine's public report and no content. Any other act appears as `redacted`: `{ leaf, pe_hash, action_type, timestamp }`. A commit the relay witnessed is one, because its record names the repository. The leaf proves a redacted act is in its batch, and Provian's statement covers the type and time.

An evidence file never holds a prompt, code, a command, a conversation, a repository name or a client's email address in the clear.

### Provian's statement

A compact JWS (`EdDSA`, `typ` `provian-work-receipt+jwt`). It never expires. The relay signs it after checking that the acts belong to the issuer, that each line's witness is right and that the burn was not used before.

```
{ iss: "https://provian.ai", receipt_id, digest, issuer, burn_tx, burn_token, burn_atomic,
  published_at_ms, actor_id, redacted_digest }
```

The signing key today is `provian-commerce-2026-08a`, published at `https://api.provian.ai/v1/present/jwks`. Pin the key in your verifier. The SDK does.

### From an act to Base

1. The act's leaf and `act_proof` fold to the batch's `acts_root`.
2. The batch's leaf is hashed once more, `keccak256(0x00 || leaf)`, and folds with `anchor.proof` to `anchor.merkle_root`. A parent is `keccak256(0x01 || smaller || larger)`.
3. `getBatch(bytes32)` on Provian's anchor contract `0x889A59A847e490c5Cc91f281468AbAacc100a9fD` on Base returns that root. The id is `keccak256(0xff || "provian:daily-pe-anchor:v1:meter:<day>")`, with `:<segment>` added when the anchor has one. The [PE protocol](https://provian.ai/docs-md/pe-protocol-spec.md) covers each step in full.

## Making a receipt

On the machine that recorded your work, preview the receipt and then publish it:

```bash
provian receipt draft --from 2026-12-01 --to 2026-12-31 --title "December" --client "Northwind"
provian receipt draft <receipt_id> --hide 2,5     # leave lines out; the receipt says how many
provian receipt publish <receipt_id> --yes        # burns 5 PVT once and prints the link
```

These are commands of the CLI, `npx -y @provian/cli@latest`. The program the installer put in `~/.provian` has the same ones, written with a hyphen: `"$HOME/.provian/bin/provian" receipt-draft …`. So does `npx @provian/agent-sdk@latest`.

Choose the work with `--from` and `--to`, with `--project <name or folder>` from the [recorder](https://provian.ai/docs-md/recorder.md), or with `--pe <pe_id>`. Used together, they narrow the choice. `--note "…"` adds a line in your own words. `--figures` adds the recorder's figures for the dates; a project's are always added. When a tool's records don't say what the person directed, the figures leave out person messages and the directed share.

The preview shows every line in plain words, who saw it, and what is left out and why. It burns and publishes nothing. The title, client, milestone, project name and notes are encrypted on your machine with a key that only the link carries. A hidden line's note is not in the encrypted part either.

Publishing needs 5 PVT and a little ETH on Base in the wallet the receipt is for. Everything that can be checked is checked before the burn, including that Provian accepts this wallet and still holds the proof of the work. If anything fails after it, run the same command again: it uses the same receipt and the same burn. When the relay can't confirm who saw an act, the act moves to the right line or is left out, the receipt is signed again for the same burn, and `changed` says what happened.

An agent can do it in one command: the options of `draft` on `provian receipt publish … --yes`. It signs with its own key. A person's wallet key is not kept on their computer, so a person adds `--address <their wallet>` and always sees the preview first. The command then says what to burn and which text to sign, and takes both with `--burn-tx`, `--burn-amount-atomic` and `--signature`. A burn typed wrong can be corrected: pass the right one. If a burn could not be used, the same request burns again only with `--new`.

`provian receipt show <id or link>` reads a published receipt and its answers. `provian receipt evidence <id or link> --out receipt.json` downloads its evidence file and checks it.

From an MCP client, `make_receipt` previews and, with `publish: true`, publishes. `check_receipt` checks a receipt. The hosted MCP server can't reach your PEs, so it returns the command to run on your machine. Don't send it a client's or a project's name.

In code, `draftReceipt`, `hideLines`, `receiptPreview`, `publishReceipt`, `getReceipt` and `downloadEvidence` are exported from `@provian/agent-sdk`.

## Ask a person to publish one

Any app can prepare a receipt and ask the person to publish it. The app opens a link. The person checks every line in their own Provian app, approves the burn and the signature once, and comes back to the app with the receipt. Your app never gets their key. No registration, key or agreement is needed, and every app gets the same terms.

Use `@provian/agent-sdk/receipt-request` in a web page, from version 1.34.0 on. It needs nothing from Node. The package's main entry has the same functions for a server, and can't be bundled for a browser.

```ts
import { receiptRequestLink, readReceiptReturn } from '@provian/agent-sdk/receipt-request';

// In your page: keep `state`, then open the link from a button.
const state = crypto.randomUUID();
localStorage.setItem(`receipt:${state}`, 'waiting');
location.assign(receiptRequestLink({
  v: 1,
  app: 'Example Studio',
  return_url: 'https://studio.example/receipts/done',
  state,
  from_ms: Date.parse('2026-12-21T00:00:00Z'),
  to_ms: Date.parse('2026-12-28T00:00:00Z'),
  client: 'Dana Ltd',
  records: ['acme/site'],
}));

// On https://studio.example/receipts/done:
const back = new URL(location.href).searchParams.get('state') ?? '';
const asked = localStorage.getItem(`receipt:${back}`) !== null; // a request this browser made
const answer = asked ? readReceiptReturn(location.href, back) : null;
if (answer === null) showNothingHappened();
else if (answer.status === 'declined') showDeclined();
else saveReceipt(answer.receipt_id, answer.link_key, answer.records);
```

Keep `state` in `localStorage`, as here, not in `sessionStorage`. The answer can open in another tab, and the phone app returns to the phone's own browser. `sessionStorage` is empty there, and your page would drop a receipt the person already paid for. If the answer may reach another browser or device, keep `state` on your server with the person it belongs to, and look it up there. Remove it once you have saved the receipt.

### The request

The link is `https://app.provian.ai/receipt-request#r=<request>`. The request is JSON in UTF-8, encoded as base64url without padding, at most 32,768 characters. It is in the fragment, so no server gets it.

| Field | | What it holds |
|---|---|---|
| `v` | required | `1`. |
| `app` | required | Your app's name, 1 to 60 characters, with at least one letter or digit. It is shown as what the link says, because nobody checked it. |
| `return_url` | required | Where the person goes back to, up to 2,000 characters: `https`, a lowercase domain name, no port, user name or fragment. Its host is shown to the person. Write a name in another alphabet in its `xn--` form. Provian's own `provian.ai`, `app.provian.ai`, `api.provian.ai` and `feed.provian.ai` are refused. Its query can't already hold `state`, `receipt_id`, `status`, `records` or `error`. |
| `network_fee` | optional | Where Provian asks your app to pay the network fee. Up to 500 characters, `https`, exactly the same lowercase host as `return_url`, no port, user name, password or fragment. |
| `state` | required | 1 to 200 letters, digits, `.`, `_`, `~` or `-`. It names this request and comes back unchanged. Use a new random one for every receipt. |
| `from_ms`, `to_ms` | required | The dates the receipt covers, in milliseconds. It never reaches past the moment it is made. |
| `title`, `project`, `client`, `milestone` | optional | Up to 200 characters each. They go into the receipt's encrypted names, and the person can change them. |
| `records` | optional | Up to 20 code projects as the person's records name them, such as `acme/site`. An exact name counts first, then the same name in other capitals. Without it, or when one is not found, the person is asked which projects count. |
| `figures` | optional | Up to 40 sets of figures your app got from the person's [recorder](https://provian.ai/docs-md/recorder.md): `from_ms` and `to_ms` inside the request's dates, `measures` with the names [listed above](#the-receipt), and optionally `models`. Each becomes a `measure` line. |
| `notes` | optional | Up to 10 notes of up to 2,000 characters. Each becomes a `note` line, in the owner's name. |

Text can't hold characters nobody can see, such as zero-width spaces, direction marks and blank fillers. Joiners inside a word or an emoji are fine.

An unknown field, a wrong type or a value outside these limits refuses the whole request. The person sees that the request can't be used, with the name of the wrong part, and is not sent anywhere.

**On a phone.** Today the `https` link opens Provian in the phone's browser, even when the phone app is installed. That is a separate Provian, with its own wallet unless the person restored theirs there. The next version of the phone app opens this link itself. Once it is installed, `provian://receipt-request#r=<request>` opens the phone app too. An older phone app opens from a `provian://` link and ignores the request, so send people the `https` link.

### Paying the network fee

To offer to pay, include an address such as `"network_fee": "https://studio.example/network-fee"`. The draft keeps that address with the original `state`. Your app decides whom it covers. **Allow only one payment per state.** Check that you issued the state, bind it to the wallet you pay and keep the result. A retry, including one after a lost reply, should return that result or continue the same payment. Anyone can send this request, so check the wallet, the cost and your limits yourself.

When the person taps **Publish**, Provian checks the account, the proof, the evidence and the PVT for the burn. Before asking for approval it sends a JSON `POST` to `network_fee`, even if the wallet already has ETH. It skips this call if a burn is already saved or made.

```json
{ "v": 1, "state": "inv-7", "address": "0x1234567890123456789012345678901234567890", "need_wei": "8000000000000" }
```

`address` is the publishing wallet on Base. `need_wei` is the full ETH estimate for this burn in wei, as a decimal string, before subtracting any balance. Nothing else goes in the body. Your app gets no receipt content, signature or key. Provian sends no cookies and follows no redirects. For the web app, allow the origin `https://app.provian.ai` to send JSON by POST, including the browser's OPTIONS check.

Return JSON within 30 seconds, at most 1,024 bytes, with only these fields.

| Answer | Meaning |
|---|---|
| `{"v":1,"status":"sent"}` | You sent ETH on Base. |
| `{"v":1,"status":"enough"}` | You think the wallet already has enough. |
| `{"v":1,"status":"waiting"}` | Payment is in progress. Provian may repeat the same call. |
| `{"error":"unknown"}` | You don't recognize the state. |
| `{"error":"not_covered"}` | You don't cover this request. |
| `{"error":"no_pvt"}` | You found too little PVT. |
| `{"error":"try_later"}` | You can't pay right now. |

Use a successful HTTP status for the first three answers. They may also include `tx` (a Base transaction hash, `0x` and 64 hex digits) and `wei` (a decimal string). Neither proves payment.

After `sent` or `waiting`, Provian watches the wallet's ETH balance on Base for up to 60 seconds, asking your app again only on `waiting`. It repeats the checks before approval. Only the wallet's own balance reading counts. If your app refuses or doesn't answer, someone with enough ETH can still publish. Otherwise they can try again or add ETH themselves. The burn and the text the wallet signs stay the same.

### What the person sees

- The host of `return_url`, and your app's name on a line of its own, as a name Provian has not checked.
- Every line, with its witness. They can hide any line and remove any note. Lines your app brought are marked with your host. Figures are shown as recorded, not proven.
- The burn. It is the same as for any other receipt.

Someone without a wallet sets one up first, and then the request opens. Publishing needs the PVT it burns and a little ETH on Base. With a fee offer, the draft names the app paying and lets the person tap Publish without ETH. It always requires the PVT for a new burn.

Nothing is burned, published or sent back without the person's tap. A receipt with only figures and notes can be published. It proves none of the work, and the person is told so before they approve.

One `state` makes one receipt. Opening the same link again on the same device opens the same draft, or the receipt already published. Before a draft that was burned for is deleted, the app asks Provian whether it was published, and keeps it when it was or when there is no answer. If a deleted one is published after all, the app finds it before any new burn and offers to return it. On another device, on a new phone or after the browser's storage is cleared, the app can't see the first receipt, and the same link can burn again. So don't send a link again for a receipt you already have. A draft keeps the `return_url` it was made with.

### The way back

After publishing, the person's browser opens `return_url` with these added to its query:

| Parameter | What it holds |
|---|---|
| `state` | Yours, unchanged. |
| `receipt_id` | The published receipt. |
| `status` | `confirming` until Base holds every act, then `confirmed`. Read the receipt later for its current status. |
| `records` | The projects the person chose, each URL-encoded, joined by commas. Left out when they chose everything in the dates, or when the names are too long for an address. |

The link key is in the fragment, `#k=<key>`, so your server gets it only when your page sends it. Whoever holds it can read the names and notes. A browser carries a fragment along when a page redirects, so make sure no address on your return host sends people on to a site that someone else can choose (an open redirect).

A person who declines comes back with `state` and `error=declined`, which is sent only when this device has no receipt for the request. For up to an hour after the person deletes a receipt they had signed, it could still be published, so the app sends nothing. Someone who closes the app does not come back, so don't wait for an answer.

An address is easy to forge. Accept only a `state` you made for this person. Then read the receipt with `GET /v1/receipts/{id}` and check [its evidence](#checking-a-receipt) before you show it as published, and check that its issuer is the wallet you expect.

## Checking a receipt

```bash
npx @provian/agent-sdk@latest receipt-check receipt.json
```

or, in code, `verifyReceiptFile(path)` for a file and `verifyReceipt(evidence)` for evidence already in memory, both from `@provian/agent-sdk`. They read Base through any public RPC and contact no Provian server. Add `--offline` to skip the Base reads.

A verifier runs seven checks:

1. **`receipt`**: the shape, the line numbers, `lines_root` and the digest.
2. **`owner_signature`**: the issuer's wallet signed the digest and the burn.
3. **`provian_statement`**: the statement matches, under a Provian key the verifier already trusts. Never trust a key only because the file contains it.
4. **`acts`**: every act is in its batch, on the right line, with the stated type, count, times and witness, in the account the statement names. Redacted acts match `redacted_digest`.
5. **`answers`**: every client answer in the file is signed for this exact digest, appears once and matches its sealed words.
6. **`burn_on_base`**: the transaction is a burn by the issuer of the stated amount, at least 5 PVT.
7. **`anchors_on_base`**: every batch leads to a root stored in Provian's anchor contract on Base.

| Verdict | Meaning |
|---|---|
| `verified` | Every check passed, the Base reads included. |
| `confirming` | Nothing failed. At least one day of work is not anchored on Base yet. The anchor lands daily. |
| `consistent` | Nothing failed. The Base reads were not run. |
| `failed` | At least one check failed. Do not rely on the receipt. |

A check that can't be run, because no RPC answers or the RPC is behind, gives no verdict. Try another RPC. The command exits 0 for `verified`, 1 for `failed`, 3 for `confirming` and `consistent`, and 4 when the check could not be run.

A file can be older than the latest answer. To see every answer, read `GET /v1/receipts/{id}`.

## A client's answer

The client opens the link and approves the receipt, accepts a milestone or questions a line. They need no account and no wallet. The relay emails a code to the client and the client enters it. That code is the evidence. An app that says "the client approved" is not evidence, and the relay has no route that accepts it.

The client's browser encrypts the words and the address with the link's key, so only people with the link can read them:

- `sealed` is `{ alg: "A256GCM", iv, ciphertext }`, with `receipt_id + "\nanswer"` as the additional data.
- It decrypts to `{ "email", "email_salt", "text"? }`. `email_salt` is 32 random hex characters. The relay can't read any of it, so before showing an address, check that it matches the signed `email_commitment`.

The relay signs a compact JWS (`typ` `provian-receipt-answer+jwt`):

```
{ iss: "https://provian.ai", answer_id, receipt_id, digest, answer, lines?, email_commitment,
  sealed_digest, answered_at_ms }
```

`email_commitment` lets whoever holds the link confirm which address answered. Nobody else learns it, not even its domain. The sealed words are at most 8,000 characters of ciphertext.

The evidence file carries at most 200 answers. Past that it carries the newest, and always the approval that minted.

The first approval or accepted milestone of a receipt mints once to whoever did the work, as `client_approval`, priced as a `human_approval` is. When the relay knows the client and the worker share an owner, the answer is recorded and mints nothing.

## The API

Base URL `https://api.provian.ai`. These routes accept any origin and use no cookies.

| Route | Who | What it does |
|---|---|---|
| `POST /v1/receipts/preflight` | Anyone | `{ issuer, actor_id }`. Returns `{ ok, minimum_burn_atomic }`, or refuses with `issuer_not_found` or `act_of_another_account`. Call it before you burn: `actor_id` is the one in the batches. |
| `POST /v1/receipts` | The issuer's signature and burn. No account. | Start publishing: `{ receipt, signature, burn_tx_hash, burn_atomic? }`. `burn_atomic` is the exact amount burned, 5 PVT when left out (`burn_amount_mismatch`). Returns `{ receipt_id, status, upload_token }`. |
| `POST /v1/receipts/{id}/acts` | `Authorization: Bearer <upload_token>` | Send the acts in parts of at most 200 kB: `{ part, batches, acts }`, with `part` counted from 0, at most 120 parts, each act whole and `batch` an index into that part's `batches`. The same part again replaces it. |
| `POST /v1/receipts/{id}/publish` | `Authorization: Bearer <upload_token>` | `{ parts }`. Checks everything, spends the burn and publishes. |
| `GET /v1/receipts/{id}` | Anyone | `{ receipt_id, status, digest, published_at_ms, receipt, answers, evidence_url }`, where `status` is `confirming` or `confirmed` |
| `GET /v1/receipts/{id}/evidence` | Anyone | The evidence file |
| `POST /v1/receipts/{id}/answers` | Anyone | Start an answer: `{ email, email_salt, answer, lines?, sealed, language? }`. The relay emails a six-digit code. Returns `{ answer_id, code_sent, expires_at_ms }`. |
| `POST /v1/receipts/{id}/answers/{answer_id}/confirm` | The code | `{ code }`. Returns `{ answer_id, statement, sealed, pe_id }`. `pe_id` names the act the approval sealed, or is null. |

### The order a client must follow

A burn can't be undone. Do these in this order, each time you publish or try again, and stop at the first that fails:

1. **Is it published already?** `GET /v1/receipts/{id}`. With this digest, show its link and stop. With another digest, an earlier version went out: if its `lines_root` is yours, follow that receipt instead of your draft. No answer is not a no.
2. **Will Provian take it from this wallet?** `POST /v1/receipts/preflight` with the issuer and the `actor_id` in the batches. Keep `minimum_burn_atomic`.
3. **Does Provian still hold every batch?** Ask `POST /v1/meter/batch-proofs` (`/v1/meter/mobile/batch-proofs` from a phone), as the device that recorded the work, for each batch that has no `anchor` in your draft, and add the anchors it returns. If one is `missing`, draft the receipt again. If a batch gets no answer, ask again later.
4. **Does it pass?** Run the published verifier over the evidence you will send, and check its size.
5. **Is there enough?** Check for at least `minimum_burn_atomic` in PVT. If the request offers a [network fee](#paying-the-network-fee), ask for it now and repeat the checks. Verify that the wallet holds enough ETH for the transaction.
6. **Burn once.** Save the signed transaction and its hash with the draft before you send it. After a crash, send that same transaction again. Sign a second one only when the first can never land.
7. **Sign** the receipt for that burn, then start, upload and publish.

Ask an owner who burns somewhere else to burn only after steps 1 to 4, and tell them the PVT and ETH it takes.

After the burn:

- On `429`, `503` or no answer, send the same request again. On `410 draft_expired`, start again with the same burn.
- On `act_witness_not_confirmed` or `hardware_report_not_confirmed`, correct the lines and sign again for the same burn.
- On any other refusal, `burn_already_used` included, repeat step 1 before you give up on the draft. If Provian can't answer, keep the draft and its burn.
- Repeat step 1 before you change a draft that has a burn, such as what it hides.
- Never burn a second time for the same receipt unless the owner asks for it. A burn that is not spent can publish another receipt of the same wallet.

The burn is spent only when `publish` succeeds. If a check fails first, correct the receipt, sign it again for the same burn and start over. A draft can't be published after 24 hours, and is then deleted with its parts. It answers `410 draft_expired`; start again with the same burn. The evidence file is at most 24 MB, and a new receipt must leave 2 MB of that for answers (`evidence_too_large`). Every request can be repeated safely.

The relay keeps a batch's proof for 30 days after its day is anchored. For older work, put the batch's `anchor` in its entry, from your own copy, and the relay checks it on Base.

Two refusals name acts, in `acts`, by their `pe_hash`. `act_witness_not_confirmed`: the relay recorded the act without checking it with anyone, or a `chain` line holds an act that was not read from a chain. Leave the act out or move it to the right line. Some acts, such as a gate's outcome, say how the relay checked them only in the relay's own record, which it keeps for about a month; an older one is refused the same way. `hardware_report_not_confirmed`: the act's report could not be checked again. Put it on a `device` line. A report that works only once, such as a phone's App Attest assertion, always belongs on a `device` line.

`answer` is `approved`, `milestone_accepted` (the receipt must name a milestone) or `questioned`. Only a question may name `lines`. `lines` is 1 to 100 of the receipt's visible lines. `language` is one of the twelve two-letter codes Provian's apps speak; anything else gets English. A code works for 15 minutes and five tries.

To resend a code, repeat the identical body: the salt and ciphertext are part of what the answer is, so encrypting again starts a new one. A repeat within a minute sends nothing and says `code_sent: false`. The answer's own refusals are `email_invalid`, `answer_malformed`, `answer_too_long`, `line_not_found`, `lines_only_with_a_question`, `receipt_has_no_milestone`, `already_answered`, `code_malformed`, `code_wrong`, `code_expired`, `too_many_attempts` and `answer_not_found`; `burn_not_final_yet` is a `503` in the first minutes after publishing. `429` carries `Retry-After`.

Errors are `{ "error": "<reason>" }` with a 4xx status, and `503` when a check could not be run. On a `503`, send the same request again.
