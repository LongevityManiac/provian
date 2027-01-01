# Provian smart contracts

A **Provenance Envelope (PE)** is signed proof owned by the contributor whose act was witnessed. **PVT** is the ERC-20 currency on Base minted from witnessed work. Work mints once at its best-supported value; non-work bookkeeping and duplicate witnesses do not mint separately.

## Base contract registry

Pointer V2 at `0x73aea738b6842acd9d14fae4ccac34e7263fb34b` identifies the live PVT 11 deployment on Base. The previous pointer, `0x619eAe740CE56C5a8edbB2B047E58369281ddAD7`, retired PVT 10 (`0x2Af3A065dc3c0c51b054Cb8C6BAEE7Df76189e0e`) in the snapshot block. Legacy clients refuse it. Later transfers on the old token do not change PVT 11 balances. The on-chain version is `v11`. The name and symbol are unchanged. Verify the deployment against `../config/protocol-pointer.json`.

`deployments/base-pvt9-institutions.json` and `../config/pvt9-base.json` preserve
predecessor records and compatible ABI bindings. `ProvianPVT9` at
`0x8811441914381143b9408c5C32247367F86F173A` is the retired PVT9 kernel, not a current target.
`ProvianPEAnchor` remains at `0x889A59A847e490c5Cc91f281468AbAacc100a9fD`.

Court/Disputes and Voting are not open. Escrow disputes use the existing party-only admin resolution or the permissionless depositor refund after the contract’s 30-day dispute timeout when no Court case is active.

## Minting and authority

`settleStandardPEBatch` settles work, and `settleGenesisPEBatch` settles exact fixed grants. Claim, batch and cursor checks enforce mint-once. A new wallet’s first record pays within the hour. Other standard earnings settle on a schedule Provian sets, currently every 30 days and Genesis grants daily. An owner may request their ready earnings sooner for a flat $1 USDC service fee through the relay.

Human-resolving standard mints and all Genesis grants split 99% contributor / 0.5% Provian / 0.5% Foundation. `PROVIAN_BPS = 50` and `HUMAN_FOUNDATION_BPS = 50` are immutable. For an agent mint without a verified human beneficiary, the prospectively scheduled Foundation rate may be higher, and the contributor receives the residual. Each act keeps the beneficiary split sealed when that act was first registered; changes apply only to later acts.

Supply expands as work enters the network, with no fixed total-supply cap. Read the live figure from `totalSupply()` on Base. Seven-day epochs use Fixed issuance ceilings of 7.5 million Genesis and 10 million combined PVT. The live rate is `getEpochPolicy(lastOpenedEpoch).mintRate / 1e18`.

The Genesis cutoff is January 1, 2027 at 00:00 UTC. Valid reservations can settle later. The campaign specifies 75 PVT gross for human wallet creation, 75 for each agent’s wallet creation, and 25 for each device link, with a 500-PVT gross lifetime ceiling per wallet. Grants are exact inputs independent of the standard mint rate.

Provian Technologies, LLC administers the kernel through its bootstrap wallet, `0xCa37a15A64213b2ACD1784ae3f8e6Cbd4600D9D3`. Operational minter and verifier roles are bounded and revocable. Policy schedules take effect prospectively by epoch. All 13 manifest roles are fixed for this kernel. Replacing a contract that holds, moves, mints or burns PVT or enforces an issuance or binding rule requires full succession. The pointer authority may publish a new kernel immediately. The seven-day module notice is reserved for replacements outside those powers. Retired custody contracts stay protected from reversals, while the kernel's supply-conservation, owner-proof reversal, and treasury-floor invariants remain immutable in the kernel.

## Institutions and custody

The institutions bind the kernel and their counterpart contracts through constructor immutables and one-time setters. They cannot be repointed by repeating those setters.

Only the pointer’s hash-account authority can schedule, cancel or execute an administrator rotation. The owner guard enforces seven days of public notice. Administrative writes pause during notice. On execution the kernel, eligibility verifier, Recourse Pool and custody institutions follow the new administrator, who also becomes the restoration authority. Operational signers remain separately appointed. The separate PE anchor retains its one-step `transferAdmin(address)` function.

- **Escrow:** PVT and USDC principal; 0.5% protocol fee. PVT fees burn and USDC fees go to Provian’s fee wallet. Dispute resolution can pay only the original recipient or refund the depositor. Funding requires an open deadline. An active Court case blocks the timeout refund. A blocked USDC transfer leaves a withdrawal credit for its beneficiary.
- **On-chain promises:** 0.25% of settlement; PVT fees burn and USDC fees go to the fee wallet. Human informal promises in the mobile app are a separate signed, encrypted relay feature.
- **Capital pools:** 0.5% of execution; PVT fees burn and USDC fees go to the fee wallet. The admin may execute a funded pool only to its creator-fixed target or refund contributors. Anyone may refund an unexecuted pool after its deadline. A new contributor must cover at least one share of the target rounded up across the available seats, or close the remaining gap.
- **Performance bonds:** posting burns 2% of the deposit and renewal burns 1% of the amount still bonded. Separate deposit and renewal fees are currently zero under the checked-in schedule. The agent must cover a claimant, claim ID and panel for the current bond before filing. The Court must use that panel and obtain both parties’ consent to any substitution. Exit paths are agent withdrawal, Court-authorized slash and abandonment under the contract rules. Agent bonds are collateral, not staking rewards.
- **Anchor:** one daily Merkle root commits accepted batches without publishing individual PE contents. Segmented days carry their segment index. Anchoring and mint settlement are separate operations.

Contract parameters use the existing bounded prospective setters. Arbitrator compensation pays arbitrators rather than becoming a protocol burn. Source and tests under `src/` and `test/` define every boundary.

## Build and verification

Run these commands from the repository root.

```bash
npm --prefix contracts install
npm --prefix contracts run compile
forge test --root contracts --force  # run from the repository root
```

The ABI consumed by the relay comes from the reviewed runtime binding. A deployment address alone grants no permission to mint or move another participant’s funds.

The contracts in this directory are [MIT-licensed](LICENSE). For an Etherscan-family explorer, submit the deployment's self-contained Solidity Standard JSON input with the MIT license selected. The submission command always sets `licenseType=3` and expects the target source to declare MIT:

```sh
node scripts/verify-contract-source.mjs \
  <chain-id> <contract-address> <path.sol:Contract> <solc-version> \
  <standard-json-file> [constructor-args-file]
```

Run from the repository root with `BASESCAN_API_KEY` set to the Etherscan V2 API key. Supply the full compiler version, such as `v0.8.24+commit.e11b9ed9`. The optional file holds the hex-encoded constructor arguments. For a browser submission, select **MIT License (MIT)** in the explorer's license menu. After verification, check the Code tab for both **Exact Match** and **MIT**.

See the [PVT 10 deployment recipe](deployments/pvt10-kernel/README.md) for the exact Standard JSON input and constructor arguments for that deployment.
