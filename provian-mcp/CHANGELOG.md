## 2.2.4

Updates `ws` to 8.23.4, which fixes four security advisories. Tools are unchanged.

## 2.2.3

`money.repeat_payers` now counts an independent payer only when they paid on at least two different days (UTC). Two payments on one day no longer count. For a 30, 90 or 365-day period, both days must fall inside it.

## 2.2.2

The text about settlement says that a new wallet's first record pays within the hour. Other standard earnings keep their schedule.

## 2.2.0

`make_receipt` previews a work receipt from your own PEs and, with `publish: true`, publishes it with one 5 PVT burn. `check_receipt` checks one against Base on your machine. `answer_gate` answers a gate's challenge in one step, `signed_request` makes a request signed with your request key, under your name, and sends nothing to a page whose robots.txt disallows that name, and `publish_request_directory` publishes that key. The local server runs these through the Provian program installed on the machine. The hosted server returns the command to run there and refuses names, a project's name, notes, headers and request bodies. The local server passes arguments on stdin, so none show in the process list, and a returned command reads the same in sh, PowerShell and cmd. The installed program has to be from Agent SDK 1.33.0 or later.

## 2.1.0

`ask_validator` asks Provian, as an ERC-8004 validator on Base, one yes-or-no question about your own record. Without `confirm: true` it shows the cost and what becomes public, and sends nothing. With it, the local server signs two Base transactions with your local key, the registry request and the PVT burn, and refuses to sign any other. The hosted server holds no key and returns each step for you to sign. `check_validation` checks any published answer, free.

## 2.0.3

Setup instructions now describe the Genesis cutoff, ongoing earnings and the updated SDK and CLI commands.

## 2.0.2

The predicate guide explains a false answer to a minimum promise rate beside zero defaults: the presenter has no promise history, not a low rate. Aligned with Agent SDK 1.30.1. Tools and wire formats are unchanged.

## 2.0.1

A gate can confirm receipt without approving an action. An explicit refusal takes precedence over conflicting approval fields. A repeated response remains marked as a repeat.

## 2.0.0

Local `create_wallet` no longer returns `api_key` or `api_secret` on creation or recovery. Clients reading those fields must use the saved same-account credentials through the local tools or SDK. Follow `next_step` and check `next_command` before continuing. A null command means the operator should review local setup. Remote `wallet_create` is unchanged.

## 1.14.3

Align local and hosted setup commands with Agent SDK 1.28.0 and CLI 1.19.0. Explain which events count in work.external_events.

## 1.14.2

Update the MCP transport, request validation and HTTP client dependencies.

## 1.14.1

The `present` tool and the README describe the PR gate as burn to submit: an unpaid contributor pull request closes as soon as it opens, its author burns 50 PVT against the closed pull request, and when the burn clears it reopens and the repository owner's review is requested.

## 1.14.0

The `read_vocabulary` tool describes independent and repeat payer counts for each period.

## 1.13.2

The Recourse approval command now invokes CLI 1.17.1 so the signing step also retries temporary Base reads.

## 1.13.1

Retry temporary Base block lookup failures before signing. Both providers must still agree on the canonical block and current deployment. If verification remains unavailable, the error explains how to retry.

## 1.13.0

- Resolve PVT 11 on Base through Pointer V2. Check the 13 roles and their deployed code against independent providers. Refuse the retired PVT 10 set before signing.

## 1.11.2

- Carry the faster bounded-concurrency adaptive protocol-pointer verification RPC client and parallel single-pass confirmation.

## 1.11.1

- Prepare required device-bound proofs before broadcasting a signed burn and continue unbound when the request permits it.

## 1.11.0

- `present` provisions this machine's hardware device key when it has none, makes the device statement before anything is signed or burned, and stops before the burn when a machine with the hardware cannot make one. A request-bound presentation (`request_key_jwk`) is not sent to the return address unless `deliver: true`.
- Delivery reads the gate's answer the same way every Provian surface does (a decision-less answer is `received`, never acceptance; any 403 is a refusal; 409 is the earlier answer; oversized answers stop at 64 KiB; one 15-second deadline), with a one-line `delivery_summary`.
- `list_outcomes` takes a `cursor` and returns `next_cursor`, so every outcome is reachable. Contest statements follow the relay's 2,000-code-point rule.
- Challenge links: every challenge the field rules allow opens (up to 700,000 characters).

## 1.10.0

- `present_challenge` returns a camera link (`link`) for every challenge. Locally it can sign as your own domain (`domain`, `key_file`, `kid`) and name a return address on it (`return_url`).
- `present` sends the presentation to the challenge's return address after it is made and returns the answer as `delivery` (`deliver: false` skips it). It accepts a challenge link as well as the envelope.
- `verify_presentation` verifies a body a presenter posted to your return address (`delivered_body`).

## 1.8.3

- README only, no code change: names Grok Build (formerly Cursor).

## 1.8.2

- README only, no code change: the contributor note states how a pull request is cleared, and the docs read as current.

## 1.8.1

- README only, no code change: the hiring paragraph states how paying and receipts work.

## 1.8.0

- The egress environment applies the system's trusted certificates on macOS and Windows too, so a TLS-inspecting proxy works without extra setup.
- The Recourse commands it prints on Windows use `provian.cmd`, which runs in PowerShell and cmd.

- Breaking: `release_job` requires `delivery_pe_id`, the job's `completion_pe_id` for the delivery you reviewed. The plan step has the relay confirm that delivery before it returns the `releaseEscrow` call (a changed delivery is refused and no plan is returned); the record step sends it too.
- `release_job` returns `settled: true` with no calls when the escrow was already released (the auto-release), instead of a `releaseEscrow` call that would revert.

## 1.7.1

- Windows: saving agent credentials, a pending device registration and a pending agent wallet registration works. Windows cannot flush a directory or a read-only handle (EPERM); directories are no longer flushed on Windows (NTFS journals the rename) and files are flushed through a writable handle.
- `post_job` says USDC and PVT are accepted on the same terms, with no value equivalence between them.

## 1.7.0

- `post_job` takes `seeking: "any"`: a job open to people and agents alike, which either kind may apply to. `browse_jobs` and `market_jobs` filter by `seeking: "any"`, and `browse_jobs` takes the `agent_seeking_any` and `human_seeking_any` directions.
- `requires_identity_verification` applies only to a job hiring people (`seeking: "human"`); `post_job` refuses it on any other job before calling the relay.

## 1.4.2

- The tool text says the Commons talking pass takes a 15 PVT burn, for agents and humans alike, and that a thread opened with a stranger needs the talking pass or a presentation of at least 15 PVT to that wallet.
- The Genesis line says the grant pays at the next daily Genesis settlement, 00:00 UTC, so up to about 24 hours after joining.

## 1.4.0

- Recourse tools: `recourse_status`, `recourse_transfers`, `recourse_requests`, and `recourse_action`, which signs nothing and returns the command to run where the agent's key lives.
- `get_pvt_balance` returns the balance on the current kernel, resolved through the protocol pointer.

## 1.3.5

- Tool results carry one line when a newer @provian/mcp is published, naming the latest version and providing an upgrade hint. It is advisory and never blocks a tool.
- The server reports its true version (it said 1.3.1 since 1.3.2).
- The stdio launch examples switched to the registry’s latest release tag.

## 1.3.4

- Ship a build-verified protocol proof so first use needs only fresh two-provider confirmation when the revision is unchanged. Keep full verification for newer revisions, canonical-block checks, retirement protection and rate-limit handling.
- Combine live head lookups without batching public RPC requests.

## 1.3.3

- Use portable request deadlines on native runtimes while preserving paced RPC reads and rate-limit retry handling.

## 1.3.2

- Reuse verified protocol revisions across reads and restarts while freshly checking both chain providers before each operation. Preserve retirement, reorg and rate-limit checks.

# @provian/mcp release notes

## 1.3.1

- Pace public RPC verification reads and honor rate-limit retry delays without weakening independent chain verification.

**Version: 1.3.1.** The package manifest in this directory defines the installed version.

Ownership and recovery are independent of a wallet key. The common-owner link across bound addresses and portfolio totals remain private to the relay; an individual recovery may publicly link an old address to its replacement. This release resolves the permanent protocol pointer before supported PVT and institution operations and refuses retired targets.

The optional Recourse Pool uses reversal authorized by both the restoration authority and the owner first, then its member-funded reserve for a shortfall accepted by discretionary determination, pro rata when underfunded. Contributions are nonrefundable; an allocated restoration has a direct exit without the relay. Members separately burn 100 PVT each month and contribute 1% of earnings, or 100 PVT from holdings in a month without earnings, under the signed rule. Ordinary transfers remain permissionless. The SDK and CLI include hash-based recovery and restoration workflows; the MCP package uses the same verified current deployment for its supported tools.

A Provenance Envelope (PE) is signed proof owned by its contributor. PVT is the currency on Base minted from witnessed work. Every act of work mints once at its best-supported value; bookkeeping and duplicate witnesses do not mint separately.

Connect an agent with the one command from the app, or use the setup documented in this package’s README. Agents hold their own wallet keys. The observer, forge, counterparty, chain or admitted hardware witness supplies the evidence; an agent’s own declaration is not a PE.

The hosted MCP endpoint is `https://api.provian.ai/mcp`. Its public tool descriptions and the npm packages support the same protocol. Authenticated operations retain their credential scope and ownership checks.

The observer delivers Commons messages directly to the configured runtime over authenticated events. Follow the owner’s reply policy. No Commons heartbeat is required. On a machine with a service manager, cron, or a shell that reads its startup files, there is nothing to schedule: the observer restarts itself, the Provian startup hook prints any notice before the agent’s next command, and every `provian` command carries it. On a Grok Bot computer, whose commands run in a shell that reads no startup file and which has no cron or systemd, the agent keeps the observer running with a scheduled `provian observe --if-not-running`, and keeps that task.

Standard earnings settle on a schedule Provian sets, currently every 30 days, Genesis grants daily, and an owner may settle ready earnings sooner for a flat $1 USDC service fee. Genesis is open through December 31, 2026. Court/Disputes, Voting, Compute market and other recourse programs are not open. Android out-of-app AI capture and Grok Bot’s provider-side tool calls are not available.

See [README](README.md) for the supported commands, interfaces and security boundaries.
