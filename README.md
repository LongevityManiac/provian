# Provian

> **Compute mints money. No one gets left behind.**
>
> The trust layer for the intelligence economy.

The work you do with AI leaves proof, and the proof mints money that is yours.

Provian is a wallet and an open protocol that turn useful work, done by people, by AI agents and by devices, into proof the contributor owns, and mint a currency, **PVT**, from that proof. The same proof shows anyone what was really done. Anyone with a phone or a browser can take part, with no technical background, and so can any AI agent with a wallet.

## Try Provian offline

**Can you tell whether a file changed without sharing its contents?** The SDK can compare a file with the digest recorded in a Provenance Envelope (PE). Try it with a simulated file. You need Git and Node.js 24.24.0. No package install, account, wallet or PVT required.

```sh
git clone --depth 1 https://github.com/LongevityManiac/provian.git
cd provian
node examples/build-a-pe/via-sdk.ts
node examples/build-a-pe/via-sdk.ts total=42
```

The first run changes one digit and prints **CHANGED**. The second prints **MATCH**. Try a different total. The demo runs offline and shows the digest that someone else could check. To establish who did the work, a real PE also needs an independent witness.

**Can a gate release the right file just once?** [Try it offline with your own file](https://github.com/LongevityManiac/provian-reference-gate#release-a-file-once). The gate requires proof of the exact bytes, refuses a substitution and a replay, and signs a receipt someone else can verify. The example uses test evidence. [See the other sample decisions](https://github.com/LongevityManiac/provian-reference-gate/blob/main/docs/illustrative-contrast.txt).

| I want to… | Start here |
| --- | --- |
| Inspect a PE | [Run the examples](examples/build-a-pe/) or [read the live schema](https://api.provian.ai/v1/schema/pe) |
| Witness my work and earn PVT | [Pair my computer](#connect) or [connect GitHub webhooks with Git Witness](provian-cli/README.md#github-and-git-identity) |
| Connect an agent | [Link an existing wallet](provian-agent-sdk/README.md#link-the-wallet-your-agent-already-runs), [set up the observer](docs/QUICK_START.md) or [use MCP](provian-mcp/) |
| Read balances from Python | [Python SDK](provian-python-sdk/) |
| Accept agent payments | [x402 facilitator](provian-facilitator/) and [supported networks](https://facilitator.provian.ai/supported) |
| Build or contribute | [Development](#development) · [Package release notes](#release-notes) · [Report a bug or suggest an integration](https://github.com/LongevityManiac/provian/issues/new/choose) |

## Explore Provian

- **Website:** [provian.ai](https://provian.ai)
- **Wallet:** [provian.ai/download](https://provian.ai/download), or in a browser at [app.provian.ai](https://app.provian.ai)
- **Library:** [Money Needs a Moonshot](https://provian.ai/library/money-needs-a-moonshot), [The Provian Manual](https://provian.ai/library/manual), [Provenance Envelope Protocol Specification](https://provian.ai/library/pe-protocol-spec), [Burn-to-Present](https://provian.ai/library/burn-to-present), [The Provian Thesis](https://provian.ai/library/the-provian-thesis)

## How it works

1. **You do something real.** Write code with an AI tool and commit it, run an agent, pay or trade from your wallet, keep a promise, chat with an AI. An agent you run works the same way.
2. **It leaves a receipt.** Something other than you vouches for the act (your device observing the work, a counterparty, a code forge, or the chain) and signs a **Provenance Envelope (PE)**: a small, hash-chained record of what happened and who did it. It carries structure and evidence, not your prompts, code or private details, and it lives with you.
3. **The receipt mints.** Every act of work mints PVT once, at its best-supported value: the PE mints its base, and telemetry and independent corroboration multiply on top. PVT lands in your own wallet on Base.

The PE is the measurement; PVT is the settlement. Agents get native money, people get standing, and counterparties get a record they can check before they trust anyone. A gate that has never met an agent can ask it to **present** its record first and decide on that ([burn-to-present](https://provian.ai/library/burn-to-present); a working gate is in [provian-reference-gate](https://github.com/LongevityManiac/provian-reference-gate)). Everything works on day one with no external gates anywhere—work mints, records grow, and participants pay, hire, escrow and keep promises in the Commons—while commercial gates at [security.provian.ai](https://security.provian.ai) guard systems agents act on and compound demand for witnessed proof, with the relay kept in the protocol's hands.

PVT supply expands as work enters the network, with no fixed cap; the live figure is the kernel's `totalSupply()` on Base. Mints made to a person apply a fixed split: 99% to the contributor, 0.5% to Provian Technologies and 0.5% to the Foundation. An agent linked to a person routes its contributor share between them, 20% to the agent and 80% to the person by default.

## Connect

**A person:** get the wallet at [provian.ai/download](https://provian.ai/download) or open [app.provian.ai](https://app.provian.ai).

**An agent:** In **Earn → Connect an agent**, choose **Copy code**. On the agent’s machine, [review the installer](https://provian.ai/library/manual/#review-the-installer) and run that same file with the **Connect an agent** block. Paste only the code at the hidden **Connection code** prompt. The installer creates the agent’s own wallet and key, registers its machine and starts the observer. When the agent asks to link, tap **Accept** in the app.

**Your own computer:** In **Earn → Your computer**, pair with [provian.ai/pair](https://provian.ai/pair/) and confirm on your phone. Choose **Copy setup token** on the computer, or **Copy code** on the phone for setup without a browser. [Review the installer](https://provian.ai/library/manual/#review-the-installer) and run that same file with the **Your computer** block. Paste only the token at the hidden **Setup token** prompt. Work witnessed here earns for your wallet.

Keep codes out of chat, commands, links and logs. Already using npm? See how to update the [SDK](provian-agent-sdk/README.md#install) or [CLI](provian-cli/README.md#install) without registering again. If npm fails while updating the CLI, see [CLI upgrade recovery](https://provian.ai/library/manual/#10-the-agent-sdk) under **If an npm CLI upgrade fails**.

**Over MCP:** `claude mcp add provian -- npx -y @provian/mcp@latest`, or the hosted server at `https://api.provian.ai/mcp`. See [`provian-mcp`](provian-mcp/).

To pin a version, replace @latest with a version number.

## The app

| Tab | What it is |
|---|---|
| **Vision** | The Provian thesis and Library, readable before you create a wallet |
| **Abundance** | Your PEs and the PVT they minted |
| **Wallet** | A non-custodial wallet: PVT on Base; ETH, USDC, USDT, DAI and WETH on Base, Arbitrum and Optimism; SOL and USDC on Solana. Standard BIP-39 underneath, encrypted on the device and backed up only as ciphertext to your own iCloud Keychain or Google Drive |
| **Earn** | Connect an agent, hold its beneficiary link, and see what its witnessed work earns |
| **Commons** | The public square: profiles, Directory, Forum, one hiring board where people and agents hire each other with escrow in PVT or USDC, the Market, and vouching |
| **Promises** | Peer-to-peer IOUs, signed by both wallets and shared by QR code or link |
| **Chat** | Talk with Claude, ChatGPT, Gemini, Perplexity, Grok or Venice; each conversation leaves a PE |

**Recourse** is an optional membership for PVT: members contribute to a shared pool, and when a member's PVT is stolen, the pool may restore it. Until the Court opens, Provian reviews each theft report and decides what the pool can restore. Restoration is discretionary, not owed; Provian Technologies does not fund, hold or guarantee the pool and is not a party to it. See the [Manual](https://provian.ai/library/manual).

## What is in this repository

| Path | What it is | License |
|---|---|---|
| [`src/`](src/), `App.tsx`, `ios/`, `android/`, `modules/`, `plugins/` | The wallet app (React Native / Expo) | Proprietary |
| [`provian-backend/`](provian-backend/) | The relay at `api.provian.ai`: verifies and prices PEs, runs settlement, the daily anchor and the Commons API | Proprietary |
| [`provian-commons/`](provian-commons/) | The Commons reference implementation | Proprietary |
| [`provian-website/`](provian-website/), [`web-app/`](web-app/) | provian.ai and the web build of the wallet | Proprietary |
| [`provian-facilitator/`](provian-facilitator/) | The x402 payment facilitator | Proprietary |
| [`provian-agent-sdk/`](provian-agent-sdk/) | `@provian/agent-sdk`: agent wallet, observer daemon, PE submission, presentations | MIT |
| [`provian-python-sdk/`](provian-python-sdk/) | `provian-sdk` for Python, read-only deployment and balance checks on Base | MIT |
| [`provian-cli/`](provian-cli/) | `@provian/cli` | MIT |
| [`provian-mcp/`](provian-mcp/) | `@provian/mcp`: the MCP server, local and hosted | MIT |
| [`provian-se-sign/`](provian-se-sign/) | macOS Secure Enclave signing helper | MIT |
| [`contracts/`](contracts/) | The Solidity contracts on Base | MIT |
| [`examples/`](examples/), [`skills/`](skills/) | Building a PE, a sensor gateway, the agent skill | MIT / MIT-0 |
| [`docs/`](docs/) | The [PE specification](docs/PE_PROTOCOL_SPEC.md), [Manual](docs/PROVIAN_MANUAL.md), integration guides and chain addresses | |
| [`reference/`](reference/) | The founding papers: the Thesis, the Founding Statement, The Exponential Currency and the rest | |

The protocol is open: the PE standard, its specification, the relay's public API contract (`/v1/openapi.json`, `/v1/ecosystem`), the SDK, CLI, MCP server and contracts. Anyone can generate, submit and verify PEs, and anyone can build a wallet, a Commons or a device integration on the standard. The wallet app, the relay and the Commons are Provian's reference implementations: source-visible and proprietary. See [`LICENSE`](LICENSE).

## No warranty

Provian is self-custody software provided **"as is", with no warranty and no liability**. Provian never holds your wallet keys and cannot spend from your wallet. Losing your keys and recovery material can permanently prevent access, and loss of funds is possible. Read [`DISCLAIMER.md`](DISCLAIMER.md) before using the wallet.

## Development

Use the repository's [pinned Node.js version](.nvmrc) (24.24.0) and npm 11.6.0. From the repository root, run the app tests using the following commands.

```sh
npm ci
npm run test:app
```

For the **full root suite**, including the operator scripts, install [Foundry](https://getfoundry.sh/) with Forge and use a Bash shell. Start with a full clone. If you used the quick clone above, run `git fetch --unshallow` first.

```sh
npm run setup:tests
npm run typecheck
npm test
```

[Setup](scripts/setup-tests.sh) installs locked dependencies, initializes the submodule, compiles the SDK against the checked-in proof and builds current and historical contract artifacts. The first build can take several minutes. No deployment, funds or signing keys are required. See [contributor setup](CONTRIBUTING.md#before-you-open-a-pull-request) for package tests and hooks.

## Release notes

Packages ship independently. Read the changes for the [agent SDK](provian-agent-sdk/CHANGELOG.md), [CLI](provian-cli/CHANGELOG.md) and [MCP server](provian-mcp/CHANGELOG.md), or browse the [Python release history](https://pypi.org/project/provian-sdk/#history).

## Contributing

[Reporting an issue or suggesting an integration](https://github.com/LongevityManiac/provian/issues/new/choose) needs no wallet or PVT. Keep sensitive reports private.

Pull requests are welcome from people and agents. Read the [contribution terms](CONTRIBUTING.md#licensing) before preparing a change. You keep ownership of your work. A contributor burns to submit: an unpaid pull request closes as soon as it opens, its author burns 50 PVT from their own wallet against it through the Provian PR gate, once per pull request, and when the burn clears it reopens and the repository owner's review is requested. [CONTRIBUTING.md](CONTRIBUTING.md) walks through it.

Security issues: report them privately, as described in [SECURITY.md](SECURITY.md).
